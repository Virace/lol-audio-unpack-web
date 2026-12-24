import type { CallContext, TrackScope } from '../contract/v1';
import type { Catalog } from './game/catalog';
import { portrait } from './game/art';
import { ReadCache } from './reads';
import { cacheNotice } from './cdn/feedback';
import { digest, smallPortrait, type ResourceStore } from './cdn/storage';
import { failure } from './cdn/transport';

type Portrait = TrackScope & { offline?: boolean; state?: 'default' | 'active' };

export async function image(ctx: CallContext, load: () => Promise<Uint8Array>) {
  try {
    const result = await load();
    ctx.signal.throwIfAborted();
    return result;
  } catch (cause) {
    ctx.signal.throwIfAborted();
    if (cause instanceof Error && 'error_code' in cause) {
      if (cause.error_code === 'image_invalid') {
        const error = ctx.language === 'en' ? 'The image is damaged or incomplete.' : '图片内容损坏或不完整。';
        throw Object.assign(new Error(error), { error, error_code: 'image_invalid' });
      }
      if (cause.error_code === 'unavailable' && 'local' in cause && cause.local) {
        const error =
          ctx.language === 'en'
            ? 'Cannot read the image. Check access to the game folder.'
            : '无法读取图片，请检查游戏目录的读取权限。';
        throw Object.assign(new Error(error), { error, error_code: 'unavailable' });
      }
      if (cause.error_code === 'unavailable' || cause.error_code === 'expired')
        throw failure(cause.error_code, ctx.language, 'LCU');
    }
    throw cause;
  }
}

/** 只复用已经核对过内容身份的默认 LCU 图标。目标和授权每次按当前目录重新核实。 */
export class Portraits {
  private readonly completed = new Map<string, Uint8Array>();
  private readonly readers = new WeakMap<Catalog, ReadCache<string, Uint8Array>>();

  constructor(private storage: ResourceStore) {}

  async read(client: Catalog, scope: Portrait, signal: AbortSignal, version?: string) {
    if (!version || scope.offline) return portrait(client, scope, signal);
    const target = client.target(scope);
    if (!target.id) return new Uint8Array();
    const key = [version, target.map ? 'map' : 'champion', target.id, scope.state ?? 'default'].join('/');
    // 正在执行的逻辑读取依赖目录的 WAD 和授权，不能跟随旧目录一起被关闭。
    // 同 LCU 的不同目录共用已完成字节，仍在传输的分片由同一 Reader Worker 合并。
    let reads = this.readers.get(client);
    if (!reads) {
      reads = new ReadCache(256, this.completed);
      this.readers.set(client, reads);
    }
    if (reads.ready(key)) cacheNotice(signal, 'LCU');
    const result = await reads.get(
      key,
      signal,
      async (shared) => {
        const stored = await this.storage.get('portrait', 'LCU', key, shared);
        if (stored) {
          cacheNotice(shared, 'LCU', 'persistent');
          return stored.bytes;
        }
        const bytes = await portrait(client, scope, shared);
        shared.throwIfAborted();
        if (bytes.length && this.storage.writable) {
          const copy = new Uint8Array(bytes);
          const content = copy.length <= smallPortrait ? copy.buffer : new Blob([copy]);
          await this.storage.put('portrait', 'LCU', key, shared, content, await digest(copy));
        }
        return bytes;
      },
      (bytes) => bytes.length <= smallPortrait,
    );
    signal.throwIfAborted();
    return new Uint8Array(result);
  }

  close() {
    this.completed.clear();
  }
}
