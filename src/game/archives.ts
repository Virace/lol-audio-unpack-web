import {
  createEvents,
  createMedia,
  createWad,
  instantiate,
  type Decompress,
  type Wad,
  type WadEntry,
} from 'league-tools-web';
import wasmUrl from 'league-tools-web/all.wasm?url';
import { ZSTDDecoder } from 'zstddec';
import { batchOf, Readers, readSignal } from '../reads';
import type { GameFiles, GameSource } from './files';

// 同步检查与底层区间读取共用同一信号，既能丢弃迟到结果，也能停掉仍在传输的分片。
export function guard(signal: AbortSignal, verify: () => void) {
  return Object.assign(
    () => {
      signal.throwIfAborted();
      verify();
    },
    { signal },
  );
}
export type Check = ReturnType<typeof guard>;

const limit = 256 * 1024 ** 2;
const zstd = new ZSTDDecoder();

const decompress: Decompress = async (codec, bytes, size) => {
  if (size > limit) throw new Error('解压内容超过 256 MiB。');
  if (codec === 'zstd') {
    await zstd.init();
    return zstd.decode(bytes, size);
  }
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
  const result = new Uint8Array(size);
  let used = 0;
  for await (const chunk of stream) {
    result.set(chunk, used);
    used += chunk.length;
  }
  if (used !== size) throw new Error('gzip 条目解压长度与声明不符。');
  return result;
};

export async function createTools(signal: AbortSignal) {
  const response = await fetch(wasmUrl, { signal });
  if (!response.ok) throw new Error('无法加载 league-tools-web。');
  const wasm = await instantiate(await response.arrayBuffer());
  return { wad: await createWad(wasm), events: await createEvents(wasm), media: await createMedia(wasm) };
}
export type Tools = Awaited<ReturnType<typeof createTools>>;
export type Origin = { wad: Wad; name: string; path: string; entry: WadEntry };

// 远端按有限并发读取互不依赖的目录和声明。结果仍按原顺序参与来源匹配。
export async function readInOrder<T, U>(remote: boolean, items: T[], load: (item: T) => Promise<U>) {
  const pending = items.entries();
  const results: U[] = [];
  let deadline = performance.now() + 12;
  let pause: Promise<void> | undefined;
  const run = async () => {
    for (const [index, item] of pending) {
      // 预取命中时，连续解析大量 BIN 可能占用整个主线程。所有读者共用一次让步。
      if (remote && items.length > 6 && performance.now() >= deadline) {
        const resume = () => {
          deadline = performance.now() + 12;
          pause = undefined;
        };
        pause ??= (globalThis.scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0))).then(
          resume,
        );
        await pause;
      }
      results[index] = await load(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(remote ? 6 : 1, items.length) }, run));
  return results;
}

export class Archives {
  private parts = new Map<string, { wad: Wad; input: GameSource }>();
  private readers = new Map<string, Readers>();
  private readonly lifetime = new AbortController();
  private queue = Promise.resolve();
  private signal: AbortSignal;

  private constructor(
    readonly remote: boolean,
    signal?: AbortSignal,
  ) {
    this.signal = this.untilClosed(signal);
  }

  private untilClosed(signal?: AbortSignal) {
    return signal ? readSignal(this.lifetime.signal, signal) : this.lifetime.signal;
  }

  static async open(files: GameFiles, paths: string[], tools: Tools, signal?: AbortSignal) {
    const archives = new Archives(files.remote, signal);
    try {
      const order = await readInOrder(files.remote, paths, async (path) => {
        archives.signal.throwIfAborted();
        const item = await files.open(path);
        const name = item.path.replace(/^Game\//i, '');
        const input = item.file;
        const wad = await tools.wad.open(
          {
            size: input.size,
            readAt(offset, length) {
              if (length > limit) throw new Error('单次读取超过 256 MiB。');
              const readers = archives.readers.get(item.path);
              const signal = readers ? readSignal(archives.signal, readers.signal) : archives.signal;
              return input.readAt(offset, length, signal);
            },
          },
          { name, decompress },
        );
        // 另一份包先失败时，迟到的目录也要释放。
        if (archives.signal.aborted) {
          wad.close();
          archives.signal.throwIfAborted();
        }
        archives.parts.set(item.path, { wad, input });
        return item.path;
      });
      archives.parts = new Map(order.map((name) => [name, archives.parts.get(name)!]));
      return archives;
    } catch (error) {
      archives.close();
      throw error;
    }
  }

  // 资料包的图像、译名和大厅条目可以同时读取。绑定共享同一 WAD 区间源，
  // 按包跟踪仍在使用它的调用，取消一张图不会中断其他正在读取的条目。
  asset({ name, wad, entry }: Origin, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.remote) return wad.readEntry(entry);
    let readers = this.readers.get(name);
    if (!readers || readers.signal.aborted || (!readers.busy && batchOf(readers.signal) !== batchOf(signal))) {
      readers = new Readers(signal);
      this.readers.set(name, readers);
    }
    return readers.wait(signal, wad.readEntry(entry));
  }

  // 绑定把区间源固定到 WAD。目录建好后，试听、参数和交付各用自己的取消信号，
  // 同一组远端窗口按次借用，不能把先前加载列表的信号带到新的读取里。
  read<T>(signal: AbortSignal | undefined, run: () => Promise<T>) {
    if (!this.remote) return run();
    const reading = this.queue.then(() => {
      this.signal = this.untilClosed(signal);
      this.signal.throwIfAborted();
      return run();
    });
    this.queue = reading.then(
      () => {},
      () => {},
    );
    return reading;
  }

  async prefetch(paths: string[], mode: 'entries' | 'headers' | 'small' = 'entries') {
    if (!this.remote) return;
    const groups = new Map<GameSource, { offset: bigint; length: bigint }[]>();
    for (const path of paths) {
      let hit: Origin;
      try {
        hit = this.unique(path);
      } catch {
        // 缺失或不唯一的条目交给原查询处理，不提前读取任一候选。
        continue;
      }
      const { input } = this.parts.get(hit.name)!;
      const { offset, compressedSize, size } = hit.entry;
      if (!compressedSize || size > limit || compressedSize > limit) continue;
      if (mode === 'small' && compressedSize > 1024) continue;
      const ranges = groups.get(input) ?? [];
      // 读取容器目录只需预取首字节所在的分片，避免下载整份 WPK。
      ranges.push({ offset, length: mode === 'headers' ? 1n : BigInt(compressedSize) });
      groups.set(input, ranges);
    }
    await Promise.all(
      [...groups].map(async ([input, ranges]) => {
        if (ranges.length > 1) await input.prefetch?.(ranges, this.signal);
      }),
    );
  }

  find(path: string): Origin[] {
    const hits: Origin[] = [];
    for (const [name, { wad }] of this.parts) {
      const entries = wad.findEntries(path);
      if (entries.length > 1) throw new Error('WAD 内路径不唯一 · ' + path);
      if (entries.length) hits.push({ wad, name, path, entry: entries[0] });
    }
    return hits;
  }

  unique(path: string) {
    const hits = this.find(path);
    if (hits.length !== 1) throw new Error((hits.length ? '来源不唯一' : '未找到资源') + ' · ' + path);
    return hits[0];
  }

  close() {
    this.lifetime.abort();
    this.readers.clear();
    for (const { wad } of this.parts.values()) wad.close();
    this.parts.clear();
  }
}
