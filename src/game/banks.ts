import type { BankUnit, MediaArchive, MediaRecord } from 'league-tools-web';
import type { LocationHit, Owner, RawTrack, Skin } from '../../contract/v1';
import type { Archives, Check, Origin } from './archives';
import type { Catalog, Target } from './catalog';
import { eventBank } from './events';

export const maxBytes = 256 * 1024 ** 2;
export const mediaPath = (path: string) => /\.(wpk|bnk)$/i.test(path) && !eventBank.test(path);
export const sorted = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => a - b);
export const skinIds = (ids?: number[]) => (ids?.length ? sorted(ids) : [0]);
export const pathsOf = (units: BankUnit[]) => new Set(units.flatMap((u) => u.bankPath));

export function kind(path: string): RawTrack['type'] {
  if (/\/MUS_|_MUS_AUDIO/i.test(path)) return 'MUS';
  if (/\/VO\/|_VO_AUDIO/i.test(path)) return 'VO';
  if (/\/SFX\/|_SFX_AUDIO/i.test(path)) return 'SFX';
  return 'other';
}

type Part = Awaited<ReturnType<Archives['window']>> & {
  name: string;
  archive: MediaArchive;
  records: readonly MediaRecord[];
  damaged: Set<number>;
};
export type Group = { skins: number[]; units: BankUnit[] };

export function binPath(target: Target, skin: number) {
  const alias = target.alias.toLowerCase();
  return target.map
    ? 'data/maps/shipping/' + alias + '/' + alias + '.bin'
    : 'data/characters/' + alias + '/skins/skin' + skin + '.bin';
}

// 一个查询持有一组物理包。经典和普通模式可共用 WAD，但各自读取本名对应的 BIN。
export class Banks {
  private opened = new Map<string, Part>();
  private opening = new Map<string, Promise<Part>>();
  private voicePaths = new Map<string, string>();
  private closed = false;
  constructor(
    readonly catalog: Catalog,
    readonly files: Archives,
    readonly check: Check,
  ) {}

  // 部分历史 GAME 的 BIN 写 en_US，语言 WAD 却以实际配音地区作为 VO 目录。
  // 只查所选地区。两种布局并存或命中其他包时，不替调用方选择来源。
  private voicePath(path: string) {
    const known = this.voicePaths.get(path);
    if (known) return known;
    const { locale } = this.catalog.source;
    const localized = path.replace(/^(ASSETS\/Sounds\/Wwise2016\/VO\/)en_US\//i, '$1' + locale + '/');
    if (localized === path) return path;
    const hits = [...this.files.find(path), ...this.files.find(localized)];
    if (hits.length > 1 || (hits.length && !hits[0].name.endsWith('.' + locale + '.wad.client')))
      throw new Error('配音资源来源不唯一 · ' + path);
    const resolved = hits[0]?.path ?? path;
    this.voicePaths.set(path, resolved);
    return resolved;
  }

  async units(target: Target, skin: number) {
    this.check();
    const path = binPath(target, skin);
    const hit = this.files.unique(path);
    if (hit.entry.size > maxBytes) throw new Error('BIN 超出读取范围。');
    const read = async (signal: AbortSignal) => {
      const bytes = await this.files.asset(hit, signal);
      signal.throwIfAborted();
      const bin = this.catalog.tools.events.parseBin(bytes);
      const units = bin.groups.flatMap((g) => g.bankUnits);
      if (!bin.complete || !units.length) throw new Error('未读到完整音频声明 · ' + path);
      return units;
    };
    // 只保留同一清单内的英雄声明。分类、历史 VO 路径和可用位置仍在每次查询的 WAD 中核对。
    const units =
      this.files.remote && !target.map
        ? await this.catalog.declarations.get(
            path,
            this.check.signal,
            read,
            (rows) =>
              rows.length <= 100 &&
              rows.reduce((count, row) => count + row.events.length + row.bankPath.length, 0) <= 1200,
          )
        : await read(this.check.signal);
    this.check();
    if (this.catalog.source.locale === 'en_US') return units;
    return units.map((unit) => ({ ...unit, bankPath: unit.bankPath.map((path) => this.voicePath(path)) }));
  }

  prefetch(target: Target, ids: number[]) {
    const paths = ids.map((skin) => binPath(target, skin)).filter((path) => !this.catalog.declarations.has(path));
    return this.files.prefetch(paths);
  }

  private async group(target: Target, skin: number, category?: string): Promise<Group> {
    let units = await this.units(target, skin);
    if (category) units = units.filter((u) => u.category === category);
    if (!units.length) throw new Error('未找到此音频类别 · ' + category);
    return { skins: target.map ? [] : [skin], units };
  }

  async groups(target: Target, ids: number[], category?: string) {
    const groups = new Map<string, Group>();
    if (ids.length > 1) await this.prefetch(target, ids);
    for (const skin of ids) {
      const value = await this.group(target, skin, category);
      const key = ids.length > 1 ? JSON.stringify(value.units) : '';
      const group = groups.get(key);
      if (group) group.skins.push(skin);
      else groups.set(key, value);
    }
    return [...groups.values()];
  }

  async allClaims(target: Target, category?: string) {
    const ids = target.map ? [0] : await this.catalog.skinNumbers(target, this.check.signal);
    const paths = new Map<string, Set<number>>();
    for (const skin of ids) addClaims(paths, await this.group(target, skin, category));
    return paths;
  }

  async open(hit: Origin) {
    this.check();
    const key = hit.name + '/' + hit.entry.pathHash;
    const found = this.opened.get(key);
    if (found) return found;
    // 大小写不同的声明可能命中同一个 WAD 条目，不能并行创建两份媒体窗口。
    const pending = this.opening.get(key);
    if (pending) return pending;
    const loading = this.openPart(hit, key);
    this.opening.set(key, loading);
    try {
      return await loading;
    } finally {
      this.opening.delete(key);
    }
  }

  private async openPart(hit: Origin, key: string) {
    const { input, read } = await this.files.window(hit);
    const { media } = this.catalog.tools;
    let archive: MediaArchive | undefined;
    try {
      this.check();
      const opened = await (/\.wpk$/i.test(hit.path) ? media.openWpk(input) : media.openBnk(input));
      archive = opened;
      this.check();
      // 并行读取中另一条失败时，本次查询可能先于窗口关闭。共享 WAD 不负责保管这些窗口。
      if (this.closed) throw new DOMException('查询已关闭。', 'AbortError');
      const part: Part = { name: hit.name, archive, input, read, records: archive.files, damaged: new Set() };
      if ('hasData' in opened) {
        if (!opened.hasData && opened.files.length) throw new Error('媒体库缺少 DATA · ' + hit.path);
        for (const issue of opened.recoveryIssues) part.damaged.add(issue.offset);
      } else {
        if (!opened.complete) throw new Error('媒体目录不完整 · ' + hit.path);
        part.records = archive.files.filter((r) => r.filename?.toLowerCase() === r.id + '.wem');
      }
      this.opened.set(key, part);
      return part;
    } catch (error) {
      archive?.close();
      input.close();
      throw error;
    }
  }

  // 经典专页比对时可能用到所有普通款，完成后只保留选中位置的容器。
  releaseExcept(keep: Set<MediaArchive>) {
    for (const [key, part] of this.opened) {
      if (keep.has(part.archive)) continue;
      part.archive.close();
      part.input.close();
      this.opened.delete(key);
    }
  }

  close() {
    this.closed = true;
    this.releaseExcept(new Set());
    this.files.close();
  }
}

export async function inspect<T>(
  catalog: Catalog,
  target: Target,
  check: Check,
  read: (banks: Banks) => Promise<T>,
) {
  const banks = new Banks(catalog, await catalog.archives(target, check.signal), check);
  try {
    check();
    const result = await read(banks);
    check();
    return result;
  } finally {
    banks.close();
  }
}

function addClaims(paths: Map<string, Set<number>>, { skins, units }: Group) {
  for (const path of pathsOf(units)) {
    const owners = paths.get(path) ?? new Set<number>();
    for (const skin of skins) owners.add(skin);
    paths.set(path, owners);
  }
}

export function claims(groups: Group[]) {
  const paths = new Map<string, Set<number>>();
  for (const group of groups) addClaims(paths, group);
  return paths;
}

export function depth(skin: Skin) {
  return skin.skin === 0 ? 0 : skin.parent && skin.parent % 1000 ? 2 : 1;
}

export async function ownership(
  banks: Banks,
  target: Target,
  selected: number[],
  tracks: RawTrack[] = [],
): Promise<Owner[]> {
  const { skins } = await banks.catalog.details(target, banks.check.signal);
  if (!target.id || !selected.every((n) => skins.some((s) => s.skin === n))) throw new Error('无法核实皮肤归属。');
  const paths = new Set<string>();
  // 当前目录可能还含其他皮肤声明的容器。播放引用只扩展待查路径，不改变声明方。
  const visible = new Set(tracks.map((track) => track.source.split('.wad.client/')[1]));
  const references = new Map<string, { level: number; id: number; category: string }[]>();
  for (const skin of skins) {
    const units = await banks.units(target, skin.skin);
    for (const unit of units)
      for (const path of unit.bankPath) {
        const key = path.toLowerCase();
        const rows = references.get(key) ?? [];
        rows.push({ level: depth(skin), id: skin.id!, category: unit.category });
        references.set(key, rows);
        if (selected.includes(skin.skin) || visible.has(path)) paths.add(path);
      }
  }
  const owners: Owner[] = [];
  for (const path of [...paths].sort()) {
    const rows = references.get(path.toLowerCase())!;
    // 按原皮、主款、炫彩的顺序判归属，仍保留所有实际声明方。
    rows.sort((a, b) => a.level - b.level || a.id - b.id || a.category.localeCompare(b.category));
    for (const { name, entry } of banks.files.find(path)) {
      owners.push({
        wad: name,
        path,
        hash: entry.pathHash.toString(16).padStart(16, '0'),
        owner: rows[0].id,
        category: rows[0].category,
        declared_by: sorted(rows.map((r) => r.id)),
      });
    }
  }
  return owners;
}

export async function locateMedia(
  banks: Banks,
  target: Target,
  id: number,
  category?: string,
): Promise<LocationHit[]> {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new Error('媒体编号超出范围。');
  const paths = await banks.allClaims(target, category);
  const hits: LocationHit[] = [];
  for (const [path, numbers] of paths) {
    if (!mediaPath(path)) continue;
    const candidates = banks.files.find(path);
    if (!candidates.length) throw new Error('目标来源不完整 · ' + path);
    for (const hit of candidates) {
      const { records } = await banks.open(hit);
      const found = records.filter((record) => record.id === id);
      if (found.length > 1) throw new Error('同一来源内的媒体位置不唯一 · ' + id);
      if (found.length) hits.push({ source: hit.name + '/' + path, skins: sorted(numbers) });
    }
  }
  return hits;
}
