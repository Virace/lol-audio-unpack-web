import { workSlice } from './work-slice';
import {
  createEvents,
  createMedia,
  createWad,
  instantiate,
  type Decompress,
  type WadEntry,
} from 'league-tools-web';
import wasmUrl from 'league-tools-web/all.wasm?url';
import { ZSTDDecoder } from 'zstddec';
import { ReadCache, readSignal } from '../reads';
import type { GameFiles } from './files';
import { WadFile, type WadPool } from './wad-pool';
import { prefetchRanges, readWindows, type WindowRange } from './windows';
import type { LcuCache } from '../cdn/assets';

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

// 只共享编译结果。当前来源和预备来源各自持有实例、线性内存和解析句柄。
const modules = new ReadCache<string, WebAssembly.Module>(1);

export async function createTools(signal: AbortSignal) {
  const module = await modules.get(wasmUrl, signal, async (shared) => {
    const response = await fetch(wasmUrl, { signal: shared });
    if (!response.ok) throw new Error('无法加载 league-tools-web。');
    return WebAssembly.compile(await response.arrayBuffer());
  });
  signal.throwIfAborted();
  const wasm = await instantiate(module);
  return { wad: await createWad(wasm), events: await createEvents(wasm), media: await createMedia(wasm) };
}
export type Tools = Awaited<ReturnType<typeof createTools>>;
export type Origin = { name: string; path: string; entry: WadEntry; file: WadFile };

/** 未找到或来源有歧义。与已命中条目的实际读取故障分开。 */
export class UnverifiedAsset extends Error {}

// 远端按有限并发读取互不依赖的目录和声明。结果仍按原顺序参与来源匹配。
export async function readInOrder<T, U>(remote: boolean, items: T[], load: (item: T) => Promise<U>) {
  const pending = items.entries();
  const results: U[] = [];
  const checkpoint = remote && items.length > 6 ? workSlice() : undefined;
  const run = async () => {
    for (const [index, item] of pending) {
      const pause = checkpoint?.();
      if (pause) await pause;
      results[index] = await load(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(remote ? 6 : 1, items.length) }, run));
  return results;
}

export class Archives {
  private parts = new Map<string, { file: WadFile; release: () => void }>();
  private readonly lifetime = new AbortController();
  private readonly signal: AbortSignal;

  private constructor(
    readonly remote: boolean,
    signal?: AbortSignal,
  ) {
    this.signal = this.untilClosed(signal);
  }

  private untilClosed(signal?: AbortSignal) {
    return signal ? readSignal(this.lifetime.signal, signal) : this.lifetime.signal;
  }

  static async open(
    files: GameFiles,
    paths: string[],
    tools: Tools,
    signal?: AbortSignal,
    { pool, cache }: { pool?: WadPool; cache?: LcuCache } = {},
  ) {
    const archives = new Archives(files.remote, signal);
    try {
      const order = await readInOrder(files.remote, paths, async (path) => {
        archives.signal.throwIfAborted();
        const item = await files.open(path);
        const name = item.path.replace(/^Game\//i, '');
        const open = (request: AbortSignal) =>
          new WadFile(item.file, files.remote).open(tools.wad, { name, decompress }, request, cache);
        const part = pool
          ? await pool.acquire(item.path, archives.signal, open)
          : await open(archives.signal).then((file) => ({ file, release: () => file.close() }));
        // 另一份包先失败时，迟到的目录也要释放。
        if (archives.signal.aborted) {
          part.release();
          archives.signal.throwIfAborted();
        }
        archives.parts.set(item.path, part);
        return item.path;
      });
      archives.parts = new Map(order.map((name) => [name, archives.parts.get(name)!]));
      return archives;
    } catch (error) {
      archives.close();
      throw error;
    }
  }

  asset({ file, entry }: Origin, signal?: AbortSignal) {
    return file.read(entry, signal ?? this.signal);
  }

  async window({ file, entry }: Origin) {
    // 每个媒体窗口单独借用调用方信号。目录解析仍使用原信号，其他窗口不受影响。
    let owner: AbortSignal | undefined;
    const input = await file.window(entry, () => owner ?? this.signal);
    const read = async <T>(signal: AbortSignal, run: () => Promise<T>, concurrent: () => Promise<T>) => {
      if (!this.remote) return run();
      if (owner) return concurrent();
      owner = this.untilClosed(signal);
      try {
        owner.throwIfAborted();
        return await run();
      } finally {
        owner = undefined;
      }
    };
    return { input, read };
  }

  private hint(path: string, mode: 'entries' | 'headers' | 'small'): WindowRange[] {
    let hit: Origin;
    try {
      hit = this.unique(path);
    } catch {
      // 缺失或不唯一的条目交给原查询处理，不提前读取任一候选。
      return [];
    }
    const { offset, compressedSize, size } = hit.entry;
    if (!compressedSize || size > limit || compressedSize > limit || (mode === 'small' && compressedSize > 1024))
      return [];
    // 读取容器目录只需预取首字节所在的分片，避免下载整份 WPK。
    const length = mode === 'headers' ? 1n : BigInt(compressedSize);
    return [{ input: hit.file.input, offset, length, decoded: mode === 'entries' ? size : 0 }];
  }

  windows<T>(items: T[], locate: (item: T) => WindowRange[], rank?: (item: T) => number) {
    return readWindows(items, locate, this.signal, rank);
  }

  // 只并行获取独立的输入。返回后按声明顺序登记位置、警告和事件图。
  async *readPaths<T>(
    paths: string[],
    mode: 'headers' | 'entries',
    parallel: boolean,
    load: (path: string) => Promise<T>,
  ) {
    if (!parallel) {
      for (const path of paths) yield await load(path);
      return;
    }
    if (mode === 'headers') {
      // 后续先取 BNK 样本再核对 WPK。把 BNK 放到最后打开，尽量让样本所在的首片留在清单缓存。
      // 媒体窗口本来就由 Banks 保留到目录关闭。只调整打开顺序，登记和警告仍按 BIN 声明顺序交付。
      const results = new Map<string, T>();
      const rank = (path: string) => Number(/\.bnk$/i.test(path));
      for await (const batch of this.windows(paths, (path) => this.hint(path, mode), rank)) {
        const opened = await readInOrder(true, batch, load);
        batch.forEach((path, i) => results.set(path, opened[i]));
      }
      for (const path of paths) yield results.get(path)!;
      return;
    }
    for await (const batch of this.windows(paths, (path) => this.hint(path, mode))) {
      yield* await readInOrder(true, batch, load);
    }
  }

  async prefetch(paths: string[], mode: 'entries' | 'headers' | 'small' = 'entries') {
    if (!this.remote) return;
    await prefetchRanges(
      paths.flatMap((path) => this.hint(path, mode)),
      this.signal,
    );
  }

  find(path: string): Origin[] {
    const hits: Origin[] = [];
    for (const [name, { file }] of this.parts) {
      const entries = file.wad.findEntries(path);
      if (entries.length > 1) throw new UnverifiedAsset('WAD 内路径不唯一 · ' + path);
      if (entries.length) hits.push({ name, path, entry: entries[0], file });
    }
    return hits;
  }

  unique(path: string) {
    const hits = this.find(path);
    if (hits.length !== 1) throw new UnverifiedAsset((hits.length ? '来源不唯一' : '未找到资源') + ' · ' + path);
    return hits[0];
  }

  close() {
    this.lifetime.abort();
    for (const part of this.parts.values()) part.release();
    this.parts.clear();
  }
}
