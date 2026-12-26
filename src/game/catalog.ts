import type {
  Cancellation,
  ClassicResult,
  Details,
  Entry,
  Language,
  Opened,
  RawTrack,
  TrackScope,
} from '../../contract/v1';
import { ReadCache, readSignal } from '../reads';
import { stopReading } from '../cdn/feedback';
import type { LcuCache } from '../cdn/assets';
import { Archives, readInOrder, type Tools } from './archives';
import { binPath } from './banks';
import { workSlice } from './work-slice';
import { champs, maps, type GameFiles } from './files';
import { type Hero, mapModes, type MapModes, Names, optional } from './names';
import { WadPool } from './wad-pool';
import { EventCache } from './event-cache';
import { MapCache } from './snapshot';
import type { ListingStore } from './listing-store';
import type { BankUnit } from 'league-tools-web';

const assetsRoot = 'plugins/rcp-be-lol-game-data/global/';
type Classic = ClassicResult['entries'][number];
export type Target = { alias: string; id?: number; map?: boolean; prime?: { alias: string; id: number } };

export class Catalog {
  private assets = new Map<string, Archives>();
  private opening = new ReadCache<string, Archives>(0);
  private mapData = new ReadCache<string, MapModes>(1);
  private readonly wads = new WadPool();
  readonly declarations = new ReadCache<string, BankUnit[]>(256);
  readonly links = new EventCache();
  readonly mapListings = new MapCache();
  private targets = new Map<string, Target>();
  private heroes = new Map<string, Entry>();
  private classics = new Map<string, Classic>();
  private classicLabel = '';
  private names?: Names;
  private closed = false;
  private readonly lifetime = new AbortController();
  private readonly numbered = new ReadCache<string, number[]>(16);
  private readonly classicCandidates = new ReadCache<string, Hero[]>(16);
  source!: Opened;

  constructor(
    readonly tools: Tools,
    private files: GameFiles,
    private cache?: LcuCache,
    readonly listings?: ListingStore,
  ) {}

  get remote() {
    return this.files.remote;
  }

  // 窗口契约中的 Cancellation 是来自工作台窗口的 AbortSignal。
  signal(request: Cancellation, ...others: AbortSignal[]) {
    return readSignal(this.lifetime.signal, request as AbortSignal, ...others);
  }

  async packages(locale: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) throw new DOMException('来源已关闭。', 'AbortError');
    const active = this.assets.get(locale);
    if (active) return active;
    return this.opening.get(locale, signal, async (shared) => {
      const dir = this.files.assets;
      const paths = this.files
        .list(dir)
        .filter((name) => name.toLowerCase().startsWith(locale.toLowerCase() + '-assets'))
        .map((name) => dir + '/' + name);
      const request = this.signal(shared);
      const group = await Archives.open(this.files, paths, this.tools, request, { cache: this.cache });
      if (request.aborted) {
        group.close();
        request.throwIfAborted();
      }
      this.assets.set(locale, group);
      return group;
    });
  }

  async metadata<T>(locale: string, path: string, signal?: AbortSignal): Promise<T> {
    const group = await this.packages(locale, signal);
    const hit = group.unique(assetsRoot + locale + '/v1/' + path + '.json');
    if (hit.entry.size > 16 * 1024 ** 2) throw new Error('资料过大 · ' + path);
    const load = async () => {
      const bytes = await group.asset(hit, signal);
      signal?.throwIfAborted();
      return bytes;
    };
    if (this.cache && signal) return this.cache.metadata(locale, path, hit.entry.size, signal, load);
    return JSON.parse(new TextDecoder().decode(await load()));
  }

  async mapAssets(id: number, signal: AbortSignal) {
    const modes =
      this.names?.defaultMaps ??
      (await this.mapData.get('default', signal, (shared) =>
        mapModes(this.metadata.bind(this), 'default', shared),
      ));
    return modes.get(id)?.assets;
  }

  async connect(
    ref: string,
    preferred: string | undefined,
    classic: string,
    check?: () => void,
    signal?: AbortSignal,
  ) {
    this.classicLabel = classic;
    const builds = await this.files.versions();
    const locales = this.files.locales();
    if (preferred && !locales.includes(preferred)) throw new Error('客户端未安装指定的音频语言。');
    const locale = preferred || (locales.includes('zh_CN') ? 'zh_CN' : locales[0]);
    const playable = (alias: string) =>
      this.files.has(champs + '/' + alias + '.wad.client') &&
      (!this.files.remote || this.files.has(champs + '/' + alias + '.' + locale + '.wad.client'));
    const available = (language: string) => this.files.has(this.files.assets + '/' + language + '-assets.wad');
    const metadata = available(locale) ? locale : 'default';
    if (available(metadata)) {
      const hasSummary = async (name: string) => {
        if (!available(name)) return false;
        const group = await this.packages(name, signal);
        return group.find(assetsRoot + name + '/v1/champion-summary.json').length > 0;
      };
      this.names = await Names.open(this.metadata.bind(this), metadata, hasSummary, this.files, signal);
    }
    const entries: Entry[] = [];
    if (this.names) {
      for (const hero of this.names.source.heroes.values()) {
        const { id, alias } = hero;
        if (id <= 0 || !/^[a-z0-9]+$/i.test(alias) || !playable(alias)) continue;
        if (this.targets.has(alias)) throw new Error('重复的英雄标识 · ' + alias);
        this.targets.set(alias, { id, alias });
        const entry = this.names.champion(hero);
        this.heroes.set(alias, entry);
        entries.push(entry);
      }
      // 名单没有经典英雄的主款关系。CDN 首屏不逐个下载英雄详情，也不从别名猜关联。
      if (!this.files.remote) {
        for (const hero of this.names.source.classics) {
          check?.();
          const entry = await this.classicEntry(hero, signal);
          if (entry) this.addClassic(entries, entry);
        }
      }
    } else {
      // 缺少资料包时只用根包定位英雄，不把文件名当作已核实的互动对象名单。
      for (const file of this.files.list(champs)) {
        const alias = /^([a-z0-9]+)\.wad\.client$/i.exec(file)?.[1];
        if (!alias || !playable(alias)) continue;
        this.targets.set(alias, { alias });
        entries.push({ group: 'champion', id: alias, name: alias });
      }
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    for (const file of this.files.list(maps)) {
      const match = /^(Common|Map(\d+))\.wad\.client$/i.exec(file);
      if (!match) continue;
      const voice = maps + '/' + match[1] + '.' + locale + '.wad.client';
      if (this.files.remote && !this.files.has(voice)) continue;
      const id = Number(match[2] || 0);
      const key = 'map:' + id;
      if (this.targets.has(key)) throw new Error('重复的地图标识 · ' + key);
      this.targets.set(key, { alias: match[1], id, map: true });
      const entry: Entry = this.names?.map(id) ?? {
        group: 'map',
        id: key,
        number: id,
        name: id ? '地图 ' + id : '公共资源',
      };
      const bytes = id > 0 ? this.files.mapWadBytes?.(maps + '/' + file, voice) : undefined;
      if (bytes !== undefined) entry.wad_bytes = bytes;
      entries.push(entry);
    }
    if (!entries.length) throw new Error('未找到可核实的英雄或地图资源包。');
    this.source = {
      source_ref: ref,
      source_stamp: crypto.randomUUID(),
      label: this.files.rootName,
      builds,
      locale,
      locales,
      metadata_locale: this.names ? metadata : null,
      name_locales: this.names?.locales() ?? { source: null },
      entries,
    };
    signal?.throwIfAborted();
    check?.();
    this.names?.remember(this.files);
    return structuredClone(this.source);
  }

  validate(scope: TrackScope) {
    const { source_ref, source_stamp, locale } = this.source;
    if (
      this.closed ||
      scope.source_ref !== source_ref ||
      scope.source_stamp !== source_stamp ||
      scope.locale !== locale ||
      scope.client !== undefined ||
      scope.library !== undefined
    )
      throw new Error('来源已失效，请重新选择。');
  }

  target(scope: TrackScope) {
    this.validate(scope);
    const key = scope.map === undefined ? scope.champion : 'map:' + scope.map;
    const target = key && this.targets.get(key);
    if (
      !target ||
      (target.map && (scope.champion !== undefined || scope.map !== target.id)) ||
      (scope.lobby
        ? target.map || scope.category !== 'Lobby' || scope.skin_ids !== undefined
        : scope.category !== undefined && !(scope.map === 0 && scope.category === 'ITEMS_Global')) ||
      (target.map && scope.skin_ids !== undefined) ||
      (scope.skin_ids !== undefined &&
        (!Array.isArray(scope.skin_ids) || scope.skin_ids.some((n) => !Number.isInteger(n) || n < 0 || n > 999)))
    )
      throw new Error('来源或查询范围无效，请重新选择。');
    return target;
  }

  private async classicEntry(hero: Hero, signal?: AbortSignal): Promise<Classic | undefined> {
    const known = this.classics.get(hero.alias);
    if (known) return known;
    const names = this.names!;
    const prime = await names.prime(hero, signal).catch(optional);
    if (!prime || this.heroes.get(prime.alias)?.number !== prime.id) return;
    const entry = names.champion(hero);
    return {
      ...entry,
      group: 'champion',
      number: hero.id,
      name: entry.name + ' · 经典',
      special: this.classicLabel,
      prime_id: prime.id,
      prime_alias: prime.alias,
    };
  }

  private addClassic(entries: Entry[], entry: Classic) {
    const known = this.targets.get(entry.id);
    if (known) return known;
    const prime = { alias: entry.prime_alias, id: entry.prime_id };
    const target = { alias: entry.id, id: entry.number, prime };
    this.targets.set(entry.id, target);
    this.classics.set(entry.id, entry);
    entries.push(entry);
    return target;
  }

  private async candidates(champion: string, heroes: Hero[], signal: AbortSignal) {
    // 单查只看该普通英雄主包的 BIN 目录。候选可能只有非零款式，不能只查原皮。
    const files = await this.archive(champs + '/' + champion + '.wad.client', signal);
    const checkpoint = workSlice(signal);
    const matches: Hero[] = [];
    try {
      for (const hero of heroes) {
        const pause = checkpoint();
        if (pause) await pause;
        for (let skin = 0; skin < 1000; skin++) {
          if (!files.find(binPath(hero, skin)).length) continue;
          matches.push(hero);
          break;
        }
      }
      return matches;
    } finally {
      files.close();
    }
  }

  async classicChampions(champion: string | undefined, signal: AbortSignal): Promise<ClassicResult> {
    const result: ClassicResult = { metadata: !!this.names, entries: [], missing: [] };
    const heroes = this.names?.source.classics;
    if (!heroes?.length) return result;
    const candidates = champion
      ? await this.classicCandidates.get(champion, signal, (shared) => this.candidates(champion, heroes, shared))
      : heroes;
    const pending = new AbortController();
    const reading = readSignal(signal, pending.signal);
    try {
      const rows = await readInOrder(true, candidates, (hero) => this.classicEntry(hero, reading));
      // 网络错误或切源不能发布部分名单。缺件仅保留候选别名，下次仍可重查。
      reading.throwIfAborted();
      const missing = new Set<string>();
      rows.forEach((entry, index) => {
        if (entry && (!champion || entry.prime_alias === champion)) {
          this.addClassic(this.source.entries, entry);
          result.entries.push(entry);
        } else missing.add(candidates[index].alias);
      });
      result.missing = [...missing];
      return result;
    } finally {
      pending.abort();
    }
  }

  async variant(scope: TrackScope & { classic: string }, signal: AbortSignal) {
    const ordinary = this.target(scope);
    const alias = scope.classic;
    const target = this.targets.get(alias);
    if (target?.prime && target.prime.alias === ordinary.alias && target.prime.id === ordinary.id) return target;
    // CDN 只核对调用方明确指定的两侧。摘要只能定位详情，不能用别名或译名推定归属。
    if (!target && this.remote && this.heroes.has(ordinary.alias)) {
      const hero = this.names?.source.classics.find((h) => h.alias === alias);
      const entry = hero && (await this.classicEntry(hero, signal));
      signal.throwIfAborted();
      this.validate(scope);
      if (entry && entry.prime_alias === ordinary.alias && entry.prime_id === ordinary.id)
        return this.addClassic(this.source.entries, entry);
    }
    throw new Error('无法核实两种模式的英雄关联。');
  }

  private numbers(target: Target, signal?: AbortSignal) {
    return this.numbered.get(target.alias, signal, (shared) => {
      const scan = () => this.scanNumbers(target, shared);
      return this.listings ? this.listings.skins(this, target, shared, scan) : scan();
    });
  }

  private async scanNumbers(target: Target, signal: AbortSignal) {
    // GAME 没有 LCU 名单。只读主包目录中的 BIN 哈希，不加载每款皮肤的声明或猜测完整 ID。
    const files = await Archives.open(
      this.files,
      [champs + '/' + target.alias + '.wad.client'],
      this.tools,
      signal,
      { pool: this.wads },
    );
    try {
      const prefix = 'data/characters/' + target.alias.toLowerCase() + '/skins/skin';
      const ids: number[] = [];
      for (let n = 0; n < 1000; n++) {
        if (files.find(prefix + n + '.bin').length) ids.push(n);
      }
      if (ids[0] !== 0) throw new Error('未找到原皮肤声明。');
      return ids;
    } finally {
      files.close();
    }
  }

  async details(target: Target, signal?: AbortSignal): Promise<Details> {
    if (target.map) return { skins: [], abilities: {} };
    if (this.names && target.id) return (await this.names.details(target.id, signal)).details;
    if (this.files.remote) {
      const ids = await this.numbers(target, signal);
      return { skins: ids.map((skin) => ({ skin, name: skin ? '皮肤 ' + skin : '原皮肤' })), abilities: {} };
    }
    return { skins: [{ skin: 0, name: '原皮肤' }], abilities: {} };
  }

  nameLanguage(lang: Language) {
    return this.names?.language(lang);
  }

  artProfile(id: number, signal: AbortSignal) {
    return this.names?.index('default', id, signal, true);
  }

  async skinNumbers(target: Target, signal?: AbortSignal) {
    if (this.names && target.id) return this.names.skinNumbers(target.id, signal);
    if (this.files.remote) return this.numbers(target, signal);
    throw new Error('缺少完整的皮肤名单。');
  }

  async linkedSkins(target: Target, signal?: AbortSignal) {
    if (!this.names || !target.prime || !target.id) throw new Error('无法核实经典模式。');
    const base = await this.names.details(target.prime.id, signal);
    const variant = await this.names.details(target.id, signal);
    const links = new Map<number, number>();
    for (const [number, { row }] of variant.skins) {
      const id = row.relatedPrimeItemId;
      if (id === undefined || !row.relatedPrimeContentId) continue;
      const skin = base.skins.get(id % 1000)?.row;
      if (skin?.id === id && skin.contentId === row.relatedPrimeContentId) links.set(number, id % 1000);
    }
    return links;
  }

  aliases() {
    return [...this.heroes.keys()];
  }

  subject(alias: string, number?: number, signal?: AbortSignal) {
    const entry = this.heroes.get(alias);
    return entry && this.names?.subject(entry, number, signal);
  }

  archive(name: string, signal: AbortSignal) {
    return Archives.open(this.files, [name], this.tools, signal, { pool: this.wads });
  }

  archivePaths(target: Target) {
    const dir = (target.map ? maps : champs) + '/';
    const language = this.source.locale;
    const alias = target.prime?.alias ?? target.alias;
    const paths = [dir + alias + '.wad.client', dir + alias + '.' + language + '.wad.client'];
    if (!this.files.has(paths[1])) throw new Error('该对象没有 ' + language + ' 语言包，请切换语言。');
    if (target.map && target.id && this.files.has(dir + 'Common.wad.client')) {
      paths.push(dir + 'Common.wad.client');
      const common = dir + 'Common.' + language + '.wad.client';
      if (this.files.has(common)) paths.push(common);
    }
    return paths;
  }

  async archives(target: Target, signal?: AbortSignal) {
    return Archives.open(this.files, this.archivePaths(target), this.tools, signal, {
      pool: this.remote ? this.wads : undefined,
    });
  }

  // 已解压的条目可能命中缓存。交付与试听前重新打开原始 WAD，核对版本和读权限。
  async verify(path: string) {
    await this.files.open(path);
  }

  async lobby(target: Target, warnings: string[], signal?: AbortSignal) {
    const id = target.id;
    if (!id) {
      warnings.push('缺少英雄编号资料，无法核实大厅音频。');
      return [];
    }
    const lang = this.source.locale === 'en_US' ? 'default' : this.source.locale;
    const groups = await Promise.all(
      [...new Set(['default', lang])].map((locale) => this.packages(locale, signal)),
    );
    const parts = [
      ['champion-choose-vo', 'choose'],
      ['champion-ban-vo', 'ban'],
      ['champion-sfx-audios', 'sfx'],
    ] as const;
    return parts.flatMap(([folder, lobby]) => {
      const locale = lobby === 'sfx' ? 'default' : lang;
      const prefix = assetsRoot + locale + '/v1/' + folder + '/';
      for (const asset_id of target.prime ? [id, target.prime.id] : [id]) {
        const path = prefix + asset_id + '.ogg';
        const hits = groups.flatMap((group) => group.find(path).map((hit) => ({ group, hit })));
        if (hits.length > 1) throw new Error('大厅原件有多个来源 · ' + path);
        if (!hits[0]?.hit.entry.size) continue;
        const { group, hit } = hits[0];
        const { name, entry } = hit;
        const track: RawTrack = {
          id,
          asset_id,
          position: JSON.stringify([this.source.source_stamp, name, path]),
          source: name + '/' + path,
          bytes: entry.size,
          type: lobby === 'sfx' ? 'SFX' : 'VO',
          lobby,
        };
        return [
          { track, verify: () => this.verify(name), read: (signal?: AbortSignal) => group.asset(hit, signal) },
        ];
      }
      warnings.push('未找到大厅音频 · ' + prefix + id + '.ogg');
      return [];
    });
  }

  close(reason: 'source' | 'closed' = 'source') {
    if (this.closed) return;
    this.closed = true;
    stopReading(this.lifetime, reason);
    this.opening.clear();
    for (const group of this.assets.values()) group.close();
    this.assets.clear();
    this.names?.close();
    this.numbered.clear();
    this.classicCandidates.clear();
    this.mapData.clear();
    this.declarations.clear();
    this.links.clear();
    this.mapListings.clear();
    this.wads.close();
  }
}
