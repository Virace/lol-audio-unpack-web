import type { RawEvent, RawTrack } from '../../contract/v1';
import { digest } from '../cdn/storage';
import { guard } from './archives';
import { Banks } from './banks';
import type { Catalog } from './catalog';

export type SavedTrack = { track: RawTrack; name: string; path: string; offset: number; sha256?: string };
type Origin = 'parsed' | 'stored';
type Snapshot = { records: SavedTrack[]; events: RawEvent[]; size: number; origin: Origin };

export function mediaPosition(stamp: string, track: Pick<RawTrack, 'id' | 'source' | 'bytes'>, offset: number) {
  return JSON.stringify([stamp, track.source, track.id, offset, track.bytes]);
}

// 只在同一份不可变 GAME 清单和配音内使用。快照不保存音频、WASM 句柄或目录凭据。
export class MapCache {
  private recent = new Map<string, Snapshot>();

  get(alias: string, parsedOnly: boolean) {
    const found = this.recent.get(alias);
    if (parsedOnly && found?.origin !== 'parsed') return;
    if (found) {
      this.recent.delete(alias);
      this.recent.set(alias, found);
    }
    return found;
  }

  set(alias: string, records: SavedTrack[], events: RawEvent[], origin: Origin) {
    // 允许常用大地图和另一张地图来回切换，限制累计位置、事件及其关联数。
    const size = records.length + events.reduce((n, row) => n + 1 + row.targets.length, 0);
    const limit = 120_000;
    if (size > limit) return;
    this.recent.delete(alias);
    let total = size;
    for (const previous of this.recent.values()) total += previous.size;
    for (const [key, previous] of this.recent) {
      if (total <= limit && this.recent.size < 2) break;
      this.recent.delete(key);
      total -= previous.size;
    }
    this.recent.set(alias, { records, events, size, origin });
  }

  clear() {
    this.recent.clear();
  }
}

// 回访时直到实际使用才打开选中的 WAD。必须由当前媒体目录再次核实位置和长度。
export async function readSavedTrack(catalog: Catalog, saved: SavedTrack, signal?: AbortSignal) {
  const { name, path, track, offset } = saved;
  const request = catalog.signal(signal ?? new AbortController().signal);
  const files = await catalog.archive(name, request);
  const banks = new Banks(
    catalog,
    files,
    guard(request, () => {}),
  );
  try {
    const { records, archive, damaged } = await banks.open(files.unique(path));
    request.throwIfAborted();
    const record = records.find((r) => r.id === track.id && r.offset === offset && r.length === track.bytes);
    if (
      !record ||
      damaged.has(offset) ||
      (saved.sha256 && archive.files.some((r) => r.id === track.id && r !== record))
    )
      throw new Error('媒体位置已失效，请重新选择。');
    const bytes = await archive.readWem(record);
    request.throwIfAborted();
    if (saved.sha256 && (await digest(new Uint8Array(bytes))) !== saved.sha256)
      throw new Error('媒体原件与已核实的副本不一致，请重新选择。');
    request.throwIfAborted();
    return bytes;
  } finally {
    banks.close();
  }
}
