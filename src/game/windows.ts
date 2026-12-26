import type { ChunkCost, GameSource, Span } from './files';

export const cacheBytes = 16 * 1024 ** 2;
export const prefetchBudget = cacheBytes / 4;
export type WindowRange = Span & { input: GameSource; decoded?: number };

function byFile(ranges: WindowRange[]) {
  const groups = new Map<GameSource, WindowRange[]>();
  for (const range of ranges) {
    const group = groups.get(range.input) ?? [];
    group.push(range);
    groups.set(range.input, group);
  }
  return groups;
}

const spans = (ranges: WindowRange[]): Span[] => ranges.map(({ offset, length }) => ({ offset, length }));

export async function prefetchRanges(ranges: WindowRange[], signal: AbortSignal, single = false) {
  await Promise.all(
    [...byFile(ranges)].map(async ([input, group]) => {
      if (single || group.length > 1) await input.prefetch?.(spans(group), signal);
    }),
  );
}

// 不同 WAD 共用一份清单缓存。预算按同一批内去重后的分片和请求字节分别计算。
export async function* readWindows<T>(items: T[], locate: (item: T) => WindowRange[], signal: AbortSignal) {
  const ranges = items.map(locate);
  const chunks = new Map<WindowRange, ChunkCost[]>();
  const groups = byFile(ranges.flat().filter((r) => r.length <= prefetchBudget));
  await Promise.all(
    [...groups].map(async ([input, group]) => {
      if (!input.plan) return;
      for (const r of group) chunks.set(r, []);
      const costs = await input.plan(spans(group), signal);
      for (const part of costs) chunks.get(group[part.request])!.push(part);
    }),
  );

  for (let start = 0; start < items.length;) {
    signal.throwIfAborted();
    const seen = new Set<bigint>();
    let expanded = 0,
      requested = 0,
      end = start;
    for (; end < items.length; end++) {
      for (const r of ranges[end]) {
        // 事件库解压后要留到按序加入事件图，不能只限制其压缩长度。
        requested += Math.max(Number(r.length), r.decoded ?? 0);
        for (const { id, size } of chunks.get(r) ?? []) {
          if (seen.has(id)) continue;
          seen.add(id);
          expanded += size;
        }
      }
      if (expanded > prefetchBudget || requested > prefetchBudget) break;
    }
    // 单项已超预算时只走正常读取，不能连带跳过后续项。
    if (end === start) end++;
    else {
      await prefetchRanges(ranges.slice(start, end).flat(), signal, true);
    }
    yield items.slice(start, end);
    start = end;
  }
}
