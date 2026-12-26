import type { Wad } from 'league-tools-web';
import { cacheNotice } from './feedback';
import type { ResourceStore } from './storage';

type Read = (offset: bigint, length: number) => Promise<Uint8Array>;

/** 只绑定已通过配对的 LCU。名单的可用性仍由当前 GAME 和配音决定。 */
export class LcuCache {
  constructor(
    private storage: ResourceStore,
    private identity: string,
  ) {}

  async directory(path: string, signal: AbortSignal, read: Read, open: (read: Read) => Promise<Wad>) {
    const key = this.identity + '/' + path;
    const cached = await this.storage.get('wad', 'LCU', key, signal);
    if (cached) {
      try {
        const wad = await open(async (offset, length) => {
          signal.throwIfAborted();
          return cached.bytes.subarray(Number(offset), Number(offset) + length);
        });
        if (wad.headerSize === BigInt(cached.bytes.length)) {
          cacheNotice(signal, 'LCU', 'persistent');
          return wad;
        }
        wad.close();
      } catch {
        signal.throwIfAborted();
      }
    }

    // 只收集绑定打开目录时连续读取的前缀。必须与解析出的目录长度完全相等。
    const chunks: Uint8Array[] = [];
    let size = 0;
    const wad = await open(async (offset, length) => {
      const bytes = await read(offset, length);
      if (offset === BigInt(size)) {
        chunks.push(bytes);
        size += bytes.length;
      }
      return bytes;
    });
    try {
      if (BigInt(size) === wad.headerSize) await this.storage.putDerived('wad', 'LCU', key, signal, chunks);
      return wad;
    } catch (error) {
      wad.close();
      throw error;
    }
  }

  async metadata<T>(
    locale: string,
    path: string,
    size: number,
    signal: AbortSignal,
    load: () => Promise<Uint8Array>,
  ): Promise<T> {
    const key = [this.identity, locale, path].join('/');
    const modes = path === 'map-assets/map-assets';
    const hero = /^champions\/(\d+)$/.exec(path);
    const eligible = modes || hero || path === 'champion-summary' || path === 'maps' || path === 'skinlines';
    const parse = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));
    if (!eligible) return parse(await load());
    const valid = (data: unknown) => {
      if (!modes && !hero) return Array.isArray(data);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
      // 只缓存与所选条目同号的资料。别名、主款和炫彩仍由 Names 对照当前名单。
      return (
        !hero || ('id' in data && data.id === Number(hero[1]) && 'skins' in data && Array.isArray(data.skins))
      );
    };
    const cached = await this.storage.get('metadata', 'LCU', key, signal);
    if (cached?.bytes.length === size) {
      try {
        const data = parse(cached.bytes);
        if (valid(data)) {
          cacheNotice(signal, 'LCU', 'persistent');
          return data;
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    const bytes = await load();
    const data = parse(bytes);
    if (bytes.length === size && valid(data))
      await this.storage.putDerived('metadata', 'LCU', key, signal, [bytes]);
    return data;
  }
}
