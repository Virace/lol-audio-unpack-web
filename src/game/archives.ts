import {
  createEvents,
  createMedia,
  createWad,
  instantiate,
  rangeSource,
  type Decompress,
  type Wad,
  type WadEntry,
} from 'league-tools-web';
import wasmUrl from 'league-tools-web/all.wasm?url';
import { ZSTDDecoder } from 'zstddec';
import type { Files } from './files';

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

export async function createTools() {
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error('无法加载 league-tools-web。');
  const wasm = await instantiate(await response.arrayBuffer());
  return { wad: await createWad(wasm), events: await createEvents(wasm), media: await createMedia(wasm) };
}
export type Tools = Awaited<ReturnType<typeof createTools>>;
export type Origin = { wad: Wad; name: string; path: string; entry: WadEntry };

export class Archives {
  private parts = new Map<string, Wad>();

  static async open(files: Files, paths: string[], tools: Tools) {
    const archives = new Archives();
    try {
      for (const path of paths) {
        const item = await files.open(path);
        const name = item.path.replace(/^Game\//i, '');
        const input = rangeSource(item.file);
        const wad = await tools.wad.open(
          {
            size: input.size,
            readAt(offset, length) {
              if (length > limit) throw new Error('单次读取超过 256 MiB。');
              return input.readAt(offset, length);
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
    for (const wad of this.parts.values()) wad.close();
    this.parts.clear();
  }
}
