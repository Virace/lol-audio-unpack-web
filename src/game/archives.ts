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
import type { GameFiles } from './files';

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

export class Archives {
  private parts = new Map<string, Wad>();
  private readonly lifetime = new AbortController();
  private queue = Promise.resolve();
  private signal: AbortSignal;

  private constructor(
    private remote: boolean,
    signal?: AbortSignal,
  ) {
    this.signal = this.untilClosed(signal);
  }

  private untilClosed(signal?: AbortSignal) {
    return signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal;
  }

  static async open(files: GameFiles, paths: string[], tools: Tools, signal?: AbortSignal) {
    const archives = new Archives(files.remote, signal);
    try {
      for (const path of paths) {
        signal?.throwIfAborted();
        const item = await files.open(path);
        const name = item.path.replace(/^Game\//i, '');
        const input = item.file;
        const wad = await tools.wad.open(
          {
            size: input.size,
            readAt(offset, length) {
              if (length > limit) throw new Error('单次读取超过 256 MiB。');
              return input.readAt(offset, length, archives.signal);
            },
          },
          { name, decompress },
        );
        archives.parts.set(item.path, wad);
      }
      return archives;
    } catch (error) {
      archives.close();
      throw error;
    }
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

  find(path: string): Origin[] {
    const hits: Origin[] = [];
    for (const [name, wad] of this.parts) {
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
    for (const wad of this.parts.values()) wad.close();
    this.parts.clear();
  }
}
