import type { RawEvent, RawTrack } from '../../contract/v1';
import { digest, type ResourceStore } from '../cdn/storage';
import { cacheNotice } from '../cdn/feedback';
import { kind, maxBytes, mediaPath } from './banks';
import type { Catalog, Target } from './catalog';
import { champs } from './files';
import { namingTag, restoreDialogue } from './semantics';
import { workSlice } from './work-slice';
import { mediaPosition, type SavedTrack } from './snapshot';
import type { Fact } from './supplement-proof';

// 媒体位置、预加载及事件解析规则变化时只升级目录。单 GAME 的皮肤序号来自 BIN 路径。
const listingRevision = 2;
const skinsRevision = 1;
const supplementPin = 'lau:last-supplement';
const maxExpanded = 48 * 1024 ** 2;
type Stored = {
  tracks: (Omit<RawTrack, 'position'> & { position: number })[];
  events?: RawEvent[];
  dialogue: number[];
};

export type ListingCache = ReturnType<ListingStore['forScope']>;

// 保持原有 JSON 格式。分段编码，避免同时构造第二份完整的轨道数组和整份目录字符串。
async function encode(records: SavedTrack[], events: RawEvent[] | undefined, signal: AbortSignal) {
  const checkpoint = workSlice(signal);
  const parts: string[] = ['{"tracks":['];
  const dialogue: number[] = [];
  for (let start = 0; start < records.length; start += 1024) {
    const pause = checkpoint();
    if (pause) await pause;
    const tracks = records.slice(start, start + 1024).map(({ track, offset }) => ({ ...track, position: offset }));
    if (start) parts.push(',');
    parts.push(JSON.stringify(tracks).slice(1, -1));
  }
  if (events) {
    parts.push('],"events":[');
    for (let start = 0; start < events.length; start += 1024) {
      const pause = checkpoint();
      if (pause) await pause;
      const rows = events.slice(start, start + 1024);
      rows.forEach((row, i) => {
        if (namingTag(row) !== row.tag) dialogue.push(start + i);
      });
      if (start) parts.push(',');
      parts.push(JSON.stringify(rows).slice(1, -1));
    }
  }
  parts.push('],"dialogue":', JSON.stringify(dialogue), '}');
  return new Blob(parts);
}

async function expand(bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'), { signal });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '',
    size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > maxExpanded) throw new Error('目录缓存超出范围。');
    text += decoder.decode(part, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as Stored;
}

async function restore(data: Stored, catalog: Catalog, target: Target, signal: AbortSignal) {
  const checkpoint = workSlice(signal);
  const archives = new Set(catalog.archivePaths(target).map((path) => path.toLowerCase()));
  const ids = new Map<string, Set<number>>();
  const records: SavedTrack[] = [];
  for (const row of data.tracks) {
    const pause = checkpoint();
    if (pause) await pause;
    const { id, source, bytes, position: offset } = row;
    const split = source.toLowerCase().indexOf('.wad.client/');
    if (split < 0) return;
    const end = split + '.wad.client'.length;
    const name = source.slice(0, end);
    const path = source.slice(end + 1);
    const known = ids.get(source) ?? new Set<number>();
    if (
      !archives.has(name.toLowerCase()) ||
      !mediaPath(path) ||
      row.type !== kind(path) ||
      row.issue ||
      row.lobby ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      id > 0xffffffff ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > maxBytes ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      known.has(id)
    )
      return;
    known.add(id);
    ids.set(source, known);
    const track = { ...row, position: mediaPosition(catalog.source.source_stamp, row, offset) };
    records.push({ track, name, path, offset });
  }
  if (!records.length) return;
  const { events } = data;
  if (events !== undefined) {
    if (!Array.isArray(events)) return;
    for (const row of events) {
      const pause = checkpoint();
      if (pause) await pause;
      if (
        typeof row.name !== 'string' ||
        typeof row.category !== 'string' ||
        typeof row.tag !== 'string' ||
        !Array.isArray(row.targets) ||
        row.targets.some(([id, source]) => !ids.get(source)?.has(id))
      )
        return;
    }
    for (const index of data.dialogue) restoreDialogue(events[index]);
  }
  return { records, events };
}

/** 仅由已核实的默认 CDN 清单创建，缓存中不写入来源引用、会话凭据或音频。 */
export class ListingStore {
  constructor(
    private storage: ResourceStore,
    private game: string,
    private lcu: string | undefined,
    private resources: string,
  ) {}

  // 仅默认双清单有完整的两侧内容身份。这里不接受来自目录或上传文件的身份。
  get pair() {
    return this.lcu ? { game: this.game, lcu: this.lcu } : undefined;
  }

  // 单独保留最近一次全查的候选范围。标签页只记独立摘要，持久目录及其自带的摘要均不能代替这次全查。
  async supplementKey(scope: unknown[]) {
    const data = JSON.stringify([listingRevision, this.resources, this.game, this.lcu, ...scope]);
    return 'supplement-v1/' + (await digest(new TextEncoder().encode(data)));
  }

  async candidates(key: string, signal: AbortSignal): Promise<Fact[] | undefined> {
    try {
      const pin = sessionStorage.getItem(supplementPin);
      if (!pin?.startsWith(key + '/')) return;
      const saved = await this.storage.get('metadata', 'GAME', key, signal);
      signal.throwIfAborted();
      if (!saved || saved.bytes.length > 65536 || pin !== key + '/' + (await digest(saved.bytes))) {
        signal.throwIfAborted();
        console.debug('补查记录缺失、过期或与标签页摘要不符，重新核查全部声明。');
        return;
      }
      signal.throwIfAborted();
      return JSON.parse(new TextDecoder().decode(saved.bytes));
    } catch {
      signal.throwIfAborted();
      console.debug('无法读取补查记录，重新核查全部声明。');
    }
  }

  async rememberCandidates(key: string, value: Fact[], signal: AbortSignal) {
    try {
      if (!globalThis.sessionStorage || !this.storage.writable) return;
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      if (bytes.length > 65536) return;
      const pin = key + '/' + (await digest(bytes));
      signal.throwIfAborted();
      if (await this.storage.putDerived('metadata', 'GAME', key, signal, [bytes])) {
        signal.throwIfAborted();
        sessionStorage.setItem(supplementPin, pin);
      }
    } catch {
      // 隐私模式和配额不足时保留在线完整补查。
      signal.throwIfAborted();
    }
  }

  // 单 GAME 模式下，工作台会在请求目录前先查询皮肤。命中时不用重扫英雄 WAD。
  async skins(catalog: Catalog, target: Target, signal: AbortSignal, scan: () => Promise<number[]>) {
    const key = this.key(skinsRevision, catalog, target, [], 'skins');
    const saved = await this.storage.get('metadata', 'GAME', key, signal);
    if (saved && saved.bytes.length <= 2000 && saved.bytes.length % 2 === 0) {
      const ids = Array.from(new Uint16Array(saved.bytes.buffer, saved.bytes.byteOffset, saved.bytes.length / 2));
      if (ids[0] === 0 && ids.every((id, i) => id <= 999 && (!i || id > ids[i - 1]))) {
        await catalog.verify(champs + '/' + target.alias + '.wad.client');
        signal.throwIfAborted();
        cacheNotice(signal, 'GAME', 'persistent');
        return ids;
      }
    }
    const ids = await scan();
    await this.storage.putDerived('metadata', 'GAME', key, signal, [new Uint8Array(Uint16Array.from(ids).buffer)]);
    return ids;
  }

  private key(revision: number, catalog: Catalog, target: Target, ids: number[], category?: string) {
    const { locale, metadata_locale } = catalog.source;
    return JSON.stringify([
      revision,
      this.resources,
      this.game,
      this.lcu,
      locale,
      metadata_locale,
      target.map ? 'map' : 'champion',
      target.alias,
      target.id,
      target.prime?.alias,
      ids,
      category,
    ]);
  }

  forScope(catalog: Catalog, target: Target, ids: number[], category?: string) {
    const key = this.key(listingRevision, catalog, target, ids, category);
    return {
      get: (signal: AbortSignal) => this.get(key, catalog, target, signal),
      put: (records: SavedTrack[], events: RawEvent[] | undefined, signal: AbortSignal) =>
        this.put(key, records, events, signal),
    };
  }

  private async get(key: string, catalog: Catalog, target: Target, signal: AbortSignal) {
    const cached = await this.storage.get('listing', 'GAME', key, signal);
    if (!cached) return;
    try {
      const data = await expand(cached.bytes, signal);
      signal.throwIfAborted();
      const saved = await restore(data, catalog, target, signal);
      if (saved) await this.storage.touchListing(key, signal);
      else console.debug('媒体目录与当前来源不符，重新解析。');
      return saved;
    } catch {
      // 单项损坏或浏览器不支持解压时，仅重建当前查询。
      signal.throwIfAborted();
      console.debug('无法恢复媒体目录，重新解析。');
    }
  }

  private async put(key: string, records: SavedTrack[], events: RawEvent[] | undefined, signal: AbortSignal) {
    if (!this.storage.writable || !records.length || typeof CompressionStream === 'undefined') return;
    try {
      signal.throwIfAborted();
      const blob = await encode(records, events, signal);
      if (blob.size > maxExpanded) return;
      const stream = blob.stream().pipeThrough(new CompressionStream('gzip'), { signal });
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      await this.storage.putDerived('listing', 'GAME', key, signal, [bytes]);
    } catch {
      // 存储失败仍交付本次完整结果，取消则不能继续签发目录。
      signal.throwIfAborted();
    }
  }
}
