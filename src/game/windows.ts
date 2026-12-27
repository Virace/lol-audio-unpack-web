import type { ChunkCost, GameSource, Span } from './files';
import { readSignal } from '../reads';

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
  signal.throwIfAborted();
  await Promise.all(
    [...byFile(ranges)].map(async ([input, group]) => {
      signal.throwIfAborted();
      if (single || group.length > 1) await input.prefetch?.(spans(group), signal);
    }),
  );
}

// 不同 WAD 共用一份清单缓存。预算按同一批内去重后的分片和请求字节分别计算。
export async function* readWindows<T>(
  items: T[],
  locate: (item: T) => WindowRange[],
  signal: AbortSignal,
  rank?: (item: T) => number,
) {
  signal.throwIfAborted();
  const ranges = items.map(locate);
  const chunks = new Map<WindowRange, ChunkCost[]>();
  const groups = byFile(ranges.flat().filter((r) => r.length <= prefetchBudget));
  await Promise.all(
    [...groups].map(async ([input, group]) => {
      signal.throwIfAborted();
      if (!input.plan) return;
      for (const r of group) chunks.set(r, []);
      const costs = await input.plan(spans(group), signal);
      signal.throwIfAborted();
      for (const part of costs) chunks.get(group[part.request])!.push(part);
    }),
  );

  signal.throwIfAborted();
  // 只有互相独立的读才能重排。让相邻的物理分片落在同一次 prefetch 中，由绑定去重、合并及校验。
  const order = items.map((_, i) => i);
  if (rank) {
    const ranks = items.map(rank);
    const first = ranges.map((group) => chunks.get(group[0])?.[0]);
    order.sort((a, b) => {
      const x = first[a],
        y = first[b];
      if (ranks[a] !== ranks[b]) return ranks[a] - ranks[b];
      if (!x || !y) return Number(!!y) - Number(!!x);
      return x.bundle === y.bundle ? Number(x.offset - y.offset) : x.bundle < y.bundle ? -1 : 1;
    });
  }
  const batches: { indices: number[]; prefetch: boolean }[] = [];
  for (let start = 0; start < items.length;) {
    signal.throwIfAborted();
    const seen = new Set<bigint>();
    let expanded = 0,
      requested = 0,
      end = start;
    for (; end < items.length; end++) {
      for (const r of ranges[order[end]]) {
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
    const prefetch = end !== start;
    if (!prefetch) end++;
    batches.push({ indices: order.slice(start, end), prefetch });
    start = end;
  }

  // 同时最多两批，共用不超过一半的分片缓存。遇到超预算单项先消费完再继续。
  const ahead = new AbortController();
  const reading = readSignal(signal, ahead.signal);
  function startRead(batch: (typeof batches)[number]) {
    reading.throwIfAborted();
    const ready = batch.prefetch
      ? prefetchRanges(
          batch.indices.flatMap((i) => ranges[i]),
          reading,
          true,
        )
      : undefined;
    // 后批可能先失败。仍按原顺序交付错误，消费者提前退出也不留下未处理的拒绝。
    ready?.catch(() => {});
    return { batch, ready, deferred: false };
  }
  let pending: ReturnType<typeof startRead> | undefined;
  try {
    for (const [i, batch] of batches.entries()) {
      signal.throwIfAborted();
      let current = pending ?? startRead(batch);
      const next = batches[i + 1];
      pending = current.batch.prefetch && next?.prefetch ? startRead(next) : undefined;
      // 仅独立的容器头和片段允许先消费已完成的后批。慢批最多让一次，避免其分片长期等待被逐出。
      if (rank && !current.deferred && current.ready && pending?.ready && batches[i + 2]?.prefetch) {
        const nextReady = await Promise.race([
          current.ready.then(() => false),
          pending.ready.then(
            () => true,
            () => false,
          ),
        ]);
        if (nextReady) {
          current.deferred = true;
          [current, pending] = [pending, current];
        }
      }
      await current.ready;
      signal.throwIfAborted();
      yield current.batch.indices.map((index) => items[index]);
    }
  } finally {
    ahead.abort();
  }
}
