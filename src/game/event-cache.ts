import type { RawEvent, RawTrack } from '../../contract/v1';

export type Prefetch = Map<number, Set<string>[]>;
type Linked = { positions: string[]; prefetch: Prefetch[]; rows: RawEvent[] };

// 同一份 CDN 清单和配音内复用已经核实的关联。缓存不持有声音、WASM 句柄或媒体凭据。
export class EventCache {
  private recent = new Map<string, Linked>();

  has(key: string) {
    return this.recent.has(key);
  }

  get(key: string, tracks: RawTrack[]) {
    const value = this.recent.get(key);
    // position 同时包含来源代次、完整路径、ID、偏移和字节数。先重建本次媒体位置，再逐条核对。
    if (
      !value ||
      value.positions.length !== tracks.length ||
      tracks.some((track, index) => !track.position || track.issue || track.position !== value.positions[index])
    )
      return;
    this.recent.delete(key);
    this.recent.set(key, value);
    return value;
  }

  set(key: string, tracks: RawTrack[], prefetch: Prefetch[], rows: RawEvent[]) {
    if (
      !key ||
      tracks.length > 1800 ||
      rows.length > 1200 ||
      tracks.some((track) => !track.position || track.issue) ||
      prefetch.some((refs) => refs.size > 1800 || [...refs.values()].some((sets) => sets.length > 32)) ||
      rows.reduce((n, row) => n + row.targets.length, 0) > 6000
    )
      return;
    this.recent.delete(key);
    this.recent.set(key, { positions: tracks.map((track) => track.position!), prefetch, rows });
    if (this.recent.size > 6) this.recent.delete(this.recent.keys().next().value!);
  }

  clear() {
    this.recent.clear();
  }
}
