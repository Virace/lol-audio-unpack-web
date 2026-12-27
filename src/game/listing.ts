import type { EventGraph, MediaArchive } from 'league-tools-web';
import type { Directory, Position, RawEvent, RawTrack, TrackScope } from '../../contract/v1';
import type { Catalog, Target } from './catalog';
import { guard, type Check, type Origin } from './archives';
import { matchFragments, type Fragment } from './fragments';
import { mediaPosition, readSavedTrack, type SavedTrack } from './snapshot';
import type { ListingCache } from './listing-store';
import { cacheNotice } from '../cdn/feedback';
import { Banks, claims, inspect, kind, maxBytes, mediaPath, pathsOf, skinIds, sorted, type Group } from './banks';
import { eventBank, linkedBanks, relations, type Locations } from './events';
import { workSlice } from './work-slice';
import { groupAudio, markOrdinary } from './sharing';
import { annotate } from './semantics';
import { ReadCache } from '../reads';
import type { Prefetch } from './event-cache';
import { linkSupplement, mayNeedMedia, supplements, type MissingMedia } from './supplements';

type Clip = { track: RawTrack; verify: () => Promise<void>; read: (signal?: AbortSignal) => Promise<Uint8Array> };
type BrowseScope = TrackScope & { with_events?: boolean };
const key = (id: number, source: string) => JSON.stringify([id, source]);
const eventKey = (category: string, name: string, hash?: number) => JSON.stringify([category, name, hash]);

// 分片读取中断时不可签发残缺目录。原件本身损坏仍按原规则列出可用部分并说明缺口。
function checkRead(check: Check, error: unknown) {
  check();
  if (
    error instanceof Error &&
    'error_code' in error &&
    (error.error_code === 'unavailable' || error.error_code === 'expired')
  )
    throw error;
}

function mergeEvents(groups: { skins: number[]; rows: RawEvent[] }[]) {
  const merged = new Map<string, RawEvent>();
  for (const { skins, rows } of groups) {
    for (const row of rows) {
      const signature = JSON.stringify({ ...row, targets: [...row.targets].sort() });
      const previous = merged.get(signature);
      if (previous) previous.skins = sorted([...previous.skins!, ...skins]);
      else merged.set(signature, { ...row, skins });
    }
  }
  return [...merged.values()];
}

function unavailable(error: unknown): error is Error {
  return error instanceof Error && 'error_code' in error && error.error_code === 'unavailable';
}

// 持久目录没有可独立信任的补位标记或原件摘要。首次读取时用当前 BIN 区分本组和跨组位置。
function restoredReader(catalog: Catalog, target: Target, ids: number[]) {
  const declared = new ReadCache<true, Set<string>>(1);
  const scope = { skin_ids: ids };
  return async (record: SavedTrack, request?: AbortSignal) => {
    const signal = catalog.signal(request ?? new AbortController().signal);
    const paths = await declared.get(true, signal, (shared) =>
      inspect(
        catalog,
        target,
        guard(shared, () => {}),
        async (banks) => pathsOf((await banks.groups(target, ids)).flatMap((group) => group.units)),
      ),
    );
    signal.throwIfAborted();
    if (paths.has(record.path)) return readSavedTrack(catalog, record, signal);
    // 补位件与直存共用重开路径，按当前声明和缺口核实副本，不能从缓存中的路径猜首选。
    const fresh = await Listing.open(
      catalog,
      target,
      scope,
      guard(signal, () => {}),
      { previewId: record.track.id },
    );
    try {
      const { id, source, position } = record.track;
      const clip = fresh.locate({ scope, stamp: fresh.directory.stamp, id, source });
      if (clip.track.position !== position) throw new Error('媒体位置已失效，请重新选择。');
      return await clip.read(signal);
    } finally {
      fresh.close();
    }
  };
}

export class Listing {
  // 只在部分交付重开已签发的目录时使用。普通浏览不能签发残缺的新凭据。
  private failed?: Map<string, Error>;
  private failedSupplements?: Map<number, Error>;
  private clips = new Map<string, Clip>();
  private banks?: Banks;
  private graphs: EventGraph[] = [];
  private link?: (signal: AbortSignal) => Promise<RawEvent[]>;
  private readonly pending = new ReadCache<true, RawEvent[]>(0);
  private reused?: RawEvent[];
  private remember?: (rows: RawEvent[], signal: AbortSignal) => Promise<void>;
  private complete?: (signal: AbortSignal) => Promise<RawEvent[]>;
  private byPosition?: Map<string, RawEvent[]>;
  readonly directory: Directory = { stamp: crypto.randomUUID(), tracks: [], warnings: [] };

  private add(clip: Clip) {
    const { id, source } = clip.track;
    if (this.clips.has(key(id, source))) throw new Error('同一来源内的媒体位置不唯一 · ' + id);
    this.clips.set(key(id, source), clip);
    this.directory.tracks.push(clip.track);
  }

  private addSaved(catalog: Catalog, record: SavedTrack, restored?: ReturnType<typeof restoredReader>) {
    this.add({
      track: record.track,
      verify: () => catalog.verify(record.name),
      read: (signal) => (restored ? restored(record, signal) : readSavedTrack(catalog, record, signal)),
    });
  }

  static async open(
    catalog: Catalog,
    target: Target,
    scope: BrowseScope,
    check: Check,
    mode: 'browse' | 'joint' | 'partial' | { previewId: number } = 'browse',
  ) {
    const listing = new Listing();
    if (mode === 'partial') {
      listing.failed = new Map();
      listing.failedSupplements = new Map();
    }
    try {
      if (scope.lobby) {
        for (const clip of await catalog.lobby(target, listing.directory.warnings!, check.signal))
          listing.add(clip);
        listing.directory.events = [];
      } else {
        const ids = skinIds(scope.skin_ids);
        if (!target.map) {
          const { skins } = await catalog.details(target, check.signal);
          if (!ids.every((n) => skins.some((s) => s.skin === n))) throw new Error('该皮肤不在当前客户端中。');
        }
        check();
        const browsing = mode === 'browse' && catalog.remote;
        const memory = catalog.remote && target.map && !scope.category ? catalog.mapListings : undefined;
        const storage = browsing ? catalog.listings?.forScope(catalog, target, ids, scope.category) : undefined;
        // 重开已签发的位置时只复用本会话完整解析的地图。持久缓存仅用于浏览，原件仍由容器逐项核实。
        const recent = memory?.get(target.alias, !browsing);
        const saved = recent ?? (await storage?.get(check.signal));
        check();
        if (saved && (saved.events || scope.with_events === false)) {
          if (saved.records.length) await catalog.verify(saved.records[0].name);
          check();
          cacheNotice(check.signal, 'GAME', recent ? undefined : 'persistent');
          const checkpoint = workSlice(check.signal);
          const restored = !target.map && !scope.category ? restoredReader(catalog, target, ids) : undefined;
          for (const record of saved.records) {
            const pause = checkpoint();
            if (pause) await pause;
            listing.addSaved(catalog, record, restored);
          }
          listing.reused = saved.events;
          if (!recent && saved.events) memory?.set(target.alias, saved.records, saved.events, 'stored');
          if (!saved.events) listing.complete = (signal) => listing.completeEvents(catalog, target, scope, signal);
        } else {
          listing.banks = new Banks(catalog, await catalog.archives(target, check.signal), check);
          await listing.browse(
            listing.banks,
            target,
            ids,
            scope,
            mode !== 'browse',
            storage,
            typeof mode === 'object' ? mode.previewId : undefined,
          );
        }
      }
      check();
      return listing;
    } catch (error) {
      listing.close();
      throw error;
    }
  }

  static async compare(a: Listing, b: Listing, check: () => void) {
    await groupAudio([...a.clips.values(), ...b.clips.values()], a.directory.warnings!, check);
  }

  private isolate(banks: Banks, groups: Group[], path: string, error: unknown) {
    if (!this.failed || !unavailable(error)) return false;
    banks.check();
    // 事件库决定关联名称。缺失 WPK 还可能使同组 BNK 的预加载片段无法核实。
    // 只阻止依赖失败条目的位置，避免跨声明污染其他类别或英雄。
    const related = pathsOf(groups.flatMap((g) => g.units.filter((u) => u.bankPath.includes(path))));
    for (const entry of related) {
      if (!mediaPath(entry)) continue;
      if (
        entry !== path &&
        !eventBank.test(path) &&
        !(/\.wpk$/i.test(path) && /\.bnk$/i.test(entry) && kind(path) === kind(entry))
      )
        continue;
      for (const hit of banks.files.find(entry)) this.failed.set(hit.name + '/' + entry, error);
    }
    return true;
  }

  private async browse(
    banks: Banks,
    target: Target,
    ids: number[],
    scope: BrowseScope,
    joint: boolean,
    storage?: ListingCache,
    previewId?: number,
  ) {
    const { category } = scope;
    const { catalog, files, check } = banks;
    const groups = await banks.groups(target, ids, category);
    const paths = claims(groups);
    const archives = new Map<string, MediaArchive[]>();
    const positions: Locations = new Map();
    const warnings = this.directory.warnings!;
    const basePaths = new Set<string>(),
      baseEvents = new Set<string>();
    if (!joint && !target.map && !target.prime && ids.some(Boolean)) {
      try {
        const base = ids.includes(0) ? groups[0].units : await banks.units(target, 0);
        for (const { bankPath, category, events } of base) {
          for (const path of bankPath) basePaths.add(path.toLowerCase());
          for (const { name, hash } of events) baseEvents.add(eventKey(category, name, hash));
        }
      } catch (error) {
        checkRead(check, error);
        warnings.push('无法核实原皮共用内容。');
      }
    }

    const cacheKey =
      files.remote && !target.map && !target.prime && ids.length === 1
        ? JSON.stringify([target.alias, ids[0], category, joint && !!ids[0]])
        : '';
    const reusable = catalog.links.has(cacheKey);
    const parallel = !!target.map && files.remote && !this.failed;
    const rememberMap = parallel && !joint && !category;
    const recordsToSave: SavedTrack[] = [];
    if (!parallel) {
      try {
        await files.prefetch(
          [...paths.keys()].filter((path) => mediaPath(path) || (!reusable && eventBank.test(path))),
          'headers',
        );
      } catch (error) {
        check();
        // 预取合并了多份容器。逐条读取时再定位依赖，Worker 不再重取本批已失败的分片。
        if (!this.failed || !unavailable(error)) throw error;
      }
    }
    const packs = new Map<MediaArchive, Origin>();
    const open = async (path: string) => {
      check();
      const hits = [];
      for (const hit of files.find(path)) {
        try {
          hits.push({ hit, part: await banks.open(hit) });
        } catch (error) {
          hits.push({ hit, error });
        }
      }
      return { path, hits };
    };
    const media = [...paths.keys()].filter(mediaPath);
    const checkpoint = workSlice(check.signal);
    for await (const { path, hits } of files.readPaths(media, 'headers', parallel, open)) {
      check();
      if (!hits.length) warnings.push('缺少文件 · ' + path);
      const opened: MediaArchive[] = [];
      archives.set(path, opened);
      for (const result of hits) {
        const { hit } = result;
        const source = hit.name + '/' + path;
        if ('error' in result) {
          const err = result.error;
          if (this.isolate(banks, groups, path, err)) continue;
          checkRead(check, err);
          warnings.push(source + ' · ' + (err as Error).message);
          continue;
        }
        const { archive, records, damaged, read } = result.part;
        if (parallel && /\.wpk$/i.test(path)) packs.set(archive, hit);
        opened.push(archive);
        if (damaged.size) warnings.push('媒体目录恢复不完整 · ' + source);
        for (const record of records) {
          const pause = checkpoint();
          if (pause) await pause;
          const { id, length } = record;
          const track: RawTrack = { id, source, bytes: length, type: kind(path) };
          track.position = mediaPosition(catalog.source.source_stamp, track, record.offset);
          if (ids.length > 1) track.skins = sorted(paths.get(path)!);
          if (basePaths.has(path.toLowerCase())) track.base = true;
          if (damaged.has(record.offset)) track.issue = '该媒体位置恢复不完整。';
          const saved = { track, name: hit.name, path, offset: record.offset };
          const original = () => archive.readWem(record);
          this.add({
            track,
            verify: () => catalog.verify(hit.name),
            // 绑定的单个窗口串行复用解压状态。忙时按已核实的位置另开窗口，共用 WAD 和分片缓存。
            read: (signal) =>
              signal ? read(signal, original, () => readSavedTrack(catalog, saved, signal)) : original(),
          });
          if (rememberMap || storage) recordsToSave.push(saved);
          const places = positions.get(id) ?? [];
          places.push({ track, path, archive });
          positions.set(id, places);
        }
      }
    }

    // 事件图按完全相同的 BIN 声明分组。各图只见本组容器，避免同号事件跨皮肤串音。
    const cached =
      !warnings.length && !this.failed?.size ? catalog.links.get(cacheKey, this.directory.tracks) : undefined;
    const loaded = new Map<string, Uint8Array>();
    const scopes: Awaited<ReturnType<Listing['prepare']>>[] = [];
    if (!cached)
      for (const group of groups) scopes.push(await this.prepare(banks, group, loaded, positions, parallel));
    const prefetch = cached?.prefetch ?? scopes.map((scope) => scope.prefetch);
    // 片段比对只影响该 BNK 的可用性。此时已读齐的声明和容器仍能判定其他编号的缺口。
    const containersReady = !this.failed?.size;
    const fragments: Fragment[] = [];
    for (const clip of this.clips.values()) {
      const pause = checkpoint();
      if (pause) await pause;
      const { id, source, bytes, type, issue } = clip.track;
      const places = positions.get(id)!;
      if (places.length < 2) continue;
      clip.track.multiple = true;
      if (issue || !/\.bnk$/i.test(source) || bytes > maxBytes) continue;
      const sample = places.find((p) => p.track === clip.track)!;
      const candidates = new Map<string, MediaArchive>();
      for (const p of places) {
        if (!/\.wpk$/i.test(p.path) || kind(p.path) !== type) continue;
        if (
          type === 'MUS' ||
          prefetch.some((refs) => refs.get(id)?.some((paths) => paths.has(sample.path) && paths.has(p.path)))
        )
          candidates.set(p.track.source, p.archive);
      }
      if (!candidates.size) continue;
      check();
      if (this.failed?.has(source)) continue;
      if (parallel) {
        fragments.push({ track: clip.track, read: clip.read, candidates });
        continue;
      }
      try {
        const result = await catalog.tools.media.matchWem(id, await clip.read(), candidates);
        if (result.matches.length) clip.track.fragment = true;
      } catch (error) {
        check();
        if (
          !this.failed ||
          !(error instanceof Error) ||
          error.name === 'AbortError' ||
          ('error_code' in error && error.error_code === 'expired')
        )
          throw error;
        this.failed.set(key(id, source), error);
      }
    }
    if (fragments.length) await matchFragments(banks, fragments, packs);
    if (target.prime && !joint) {
      try {
        await markOrdinary(banks, target.prime, paths.keys(), ids, this.directory.tracks);
      } catch {
        check();
        warnings.push('无法核实普通模式共用内容。');
      } finally {
        banks.releaseExcept(new Set([...archives.values()].flat()));
      }
    }
    if (cached) {
      await storage?.put(recordsToSave, cached.rows, check.signal);
      this.reused = cached.rows;
      return;
    }
    const resolve = async (signal: AbortSignal, requests?: MissingMedia) => {
      const results = [];
      for (const { group, graph, ready, visible, linked } of scopes) {
        const rows = await relations(
          group.units,
          graph,
          ready,
          archives,
          visible,
          !target.map && !warnings.length,
          linked,
          signal,
          requests &&
            ((id, row) => {
              const refs = requests.get(id) ?? [];
              refs.push({ row, skins: group.skins });
              requests.set(id, refs);
            }),
        );
        results.push({ skins: group.skins, rows });
      }
      if (requests?.size) {
        try {
          const extra = await supplements(
            banks,
            target,
            groups,
            requests,
            warnings,
            this.failedSupplements,
            previewId,
          );
          check();
          for (const record of extra) {
            const { track, path } = record;
            const { id, source } = track;
            const existing = this.clips.get(key(id, source));
            if (existing) {
              if (existing.track.issue || existing.track.fragment) continue;
              if (existing.track.skins) existing.track.skins = sorted([...existing.track.skins, ...track.skins!]);
            } else {
              if (basePaths.has(path.toLowerCase())) track.base = true;
              this.addSaved(catalog, record);
              if (storage) recordsToSave.push(record);
            }
            linkSupplement(requests.get(id)!, id, source);
          }
        } catch (error) {
          check();
          if (!this.failed || !unavailable(error)) checkRead(check, error);
          warnings.push('无法核实其他皮肤的播放引用 · ' + (error as Error).message);
        } finally {
          banks.releaseExcept(new Set([...archives.values()].flat()));
        }
      }
      const rows = ids.length > 1 ? mergeEvents(results) : results[0].rows;
      for (const row of rows) if (baseEvents.has(eventKey(row.category, row.name, row.hash))) row.base = true;
      return rows;
    };
    if (
      !target.map &&
      !category &&
      !warnings.length &&
      containersReady &&
      (scope.with_events ||
        joint ||
        scopes.some(({ graph, ready, visible }) => mayNeedMedia(graph, ready, visible)))
    ) {
      const rows = await resolve(check.signal, new Map());
      this.releaseGraph();
      this.link = async () => rows;
    } else this.link = resolve;
    this.remember = async (rows, signal) => {
      if (previewId !== undefined || warnings.length || this.failed?.size || this.failedSupplements?.size) return;
      if (storage) await storage.put(recordsToSave, rows, signal);
      if (rememberMap) catalog.mapListings.set(target.alias, recordsToSave, rows, 'parsed');
      else catalog.links.set(cacheKey, this.directory.tracks, prefetch, rows);
    };
    if (storage && !warnings.length && scope.with_events === false)
      await storage.put(recordsToSave, undefined, check.signal);
  }

  private async prepare(
    banks: Banks,
    group: Group,
    loaded: Map<string, Uint8Array>,
    positions: Locations,
    parallel: boolean,
  ) {
    const graph = banks.catalog.tools.events.graph();
    this.graphs.push(graph);
    const ready = new Set<string>();
    const declared = pathsOf(group.units);
    const linked = linkedBanks(group.units);
    const prefetch: Prefetch = new Map();
    const read = async (path: string) => {
      banks.check();
      try {
        let data = loaded.get(path);
        if (!data) {
          const hits = banks.files.find(path);
          if (!hits.length) throw new Error('缺少事件库');
          const parts = await Promise.all(
            hits.map((h) => {
              if (h.entry.size > maxBytes) throw new Error('事件库超出读取范围。');
              return banks.files.asset(h);
            }),
          );
          const [first, ...others] = parts;
          if (others.some((part) => part.length !== first.length || part.some((v, i) => v !== first[i])))
            throw new Error('同路径事件库内容不同');
          data = first;
          if (!parallel) loaded.set(path, data);
        }
        return { path, data };
      } catch (error) {
        return { path, error };
      }
    };
    const paths = [...declared].filter((path) => eventBank.test(path));
    for await (const result of banks.files.readPaths(paths, 'entries', parallel, read)) {
      const { path } = result;
      banks.check();
      try {
        if ('error' in result) throw result.error;
        const { data } = result;
        await graph.addBank(path, data);
        ready.add(path);
        const bankPaths = linked.get(path)!;
        for (const { mediaId } of graph.prefetch(path)) {
          const refs = prefetch.get(mediaId) ?? [];
          refs.push(bankPaths);
          prefetch.set(mediaId, refs);
        }
      } catch (err) {
        if (this.isolate(banks, [group], path, err)) continue;
        checkRead(banks.check, err);
        this.directory.warnings!.push(path + ' · ' + (err as Error).message);
      }
    }
    const visible: Locations = new Map();
    for (const [id, hits] of positions) {
      const matches = hits.filter((hit) => declared.has(hit.path));
      if (matches.length) visible.set(id, matches);
    }
    return { group, graph, ready, visible, prefetch, linked };
  }

  // 仅浏览声音时不提前求解事件。首次切到事件视图再补齐，并核对现有目录。
  private async completeEvents(catalog: Catalog, target: Target, scope: TrackScope, signal: AbortSignal) {
    const full = await Listing.open(
      catalog,
      target,
      { ...scope, with_events: true },
      guard(signal, () => {}),
    );
    try {
      const { tracks } = this.directory;
      if (
        tracks.length !== full.directory.tracks.length ||
        tracks.some((track, i) => track.position !== full.directory.tracks[i].position)
      )
        throw new Error('媒体目录已变化，请刷新。');
      const rows = await full.loadEvents(catalog, target, signal);
      this.directory.warnings!.push(...full.directory.warnings!);
      return rows;
    } finally {
      full.close();
    }
  }

  async loadEvents(catalog: Catalog, target: Target, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.directory.events) return this.directory.events;
    if (this.reused) return (this.directory.events = this.reused);
    return this.pending.get(true, signal, async (shared) => {
      if (this.complete) return (this.directory.events = await this.complete(shared));
      const rows = await this.link!(shared);
      const warnings: string[] = [];
      await annotate(rows, target, catalog, warnings, shared);
      shared.throwIfAborted();
      this.directory.warnings!.push(...warnings);
      await this.remember?.(rows, shared);
      shared.throwIfAborted();
      this.releaseGraph();
      return (this.directory.events = rows);
    });
  }

  private releaseGraph() {
    this.link = undefined;
    this.remember = undefined;
    this.complete = undefined;
    for (const graph of this.graphs) graph.close();
    this.graphs = [];
  }

  events(item: Position): RawEvent[] {
    if (!this.directory.events) return [];
    if (!this.byPosition) {
      this.byPosition = new Map();
      for (const row of this.directory.events) {
        for (const [id, source] of row.targets) {
          const k = key(id, source);
          const entries = this.byPosition.get(k) ?? [];
          entries.push(row);
          this.byPosition.set(k, entries);
        }
      }
    }
    return this.byPosition.get(key(item.id, item.source)) ?? [];
  }

  locate(item: Position) {
    const position = key(item.id, item.source);
    const failure = this.failed?.get(position) ?? this.failed?.get(item.source);
    if (failure) throw failure;
    const clip = this.clips.get(position);
    const failed = !clip && this.failedSupplements?.get(item.id);
    if (failed) throw failed;
    if (
      !clip ||
      clip.track.issue ||
      item.stamp !== this.directory.stamp ||
      (item.preferred && !this.events(item).some((e) => e.name === item.preferred))
    )
      throw new Error('媒体位置已失效，请重新选择。');
    const { track } = clip;
    const filename = track.id + (track.lobby ? '.ogg' : '.wem');
    return {
      track,
      filename,
      verifySource: clip.verify,
      async read(signal?: AbortSignal) {
        if (!track.bytes || track.bytes > maxBytes) throw new Error('原件长度超出读取范围。');
        const data = await clip.read(signal);
        if (data.length !== track.bytes) throw new Error('原件长度与记录不符。');
        if (track.lobby && new TextDecoder().decode(data.subarray(0, 4)) !== 'OggS')
          throw new Error('大厅原件缺少 Ogg 文件头。');
        return new Uint8Array(data);
      },
    };
  }

  close() {
    this.pending.clear();
    this.reused = undefined;
    this.releaseGraph();
    this.banks?.close();
    this.banks = undefined;
    this.byPosition = undefined;
    this.clips.clear();
    this.failed?.clear();
    this.failedSupplements?.clear();
  }
}
