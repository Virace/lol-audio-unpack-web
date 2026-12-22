import type { BankUnit } from 'league-tools-web';
import type { FamilySide, RawTrack, Skin, SkinFamily, SkinLink, SkinSharing } from '../../contract/v1';
import { Banks, depth, kind, maxBytes, mediaPath, pathsOf } from './banks';
import type { Target } from './catalog';

type Declaration = { paths: Set<string>; banks: Set<string>; events: Set<string> };
type Audio = { source: string; id: number; bytes: number; read: () => Promise<Uint8Array> };

function declaration(units: BankUnit[]): Declaration {
  const banks = new Set<string>(),
    events = new Set<string>();
  for (const { category, bankPath, events: rows } of units) {
    const paths = [...new Set(bankPath)].sort();
    for (const path of paths) banks.add(JSON.stringify([category, path]));
    for (const { name, hash } of rows) events.add(JSON.stringify([category, paths, name, hash]));
  }
  return { paths: pathsOf(units), banks, events };
}

const subset = (a: Set<string>, b: Set<string>) => [...a].every((key) => b.has(key));
const equal = (a: Set<string>, b: Set<string>) => a.size === b.size && subset(a, b);

async function digest(item: Audio) {
  if (!item.bytes || item.bytes > maxBytes) throw new Error('原件长度超出比对范围。');
  const bytes = await item.read();
  if (bytes.length !== item.bytes) throw new Error('原件长度与记录不符。');
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return String.fromCharCode(...new Uint8Array(hash));
}

// 同一个物理位置直接复用。只有异位且等长的候选才需要读取原件。
class AudioIndex {
  private parts = new Map<string, Audio[]>();
  private hashes = new Map<Audio, string>();
  constructor(readonly banks: Banks) {}

  async bank(path: string) {
    const key = path.toLowerCase();
    let positions = this.parts.get(key);
    if (!positions) {
      const { name, archive, records, damaged } = await this.banks.open(this.banks.files.unique(path));
      if (
        damaged.size ||
        records.some((r) => !r.length) ||
        new Set(records.map((r) => r.id)).size !== records.length
      )
        throw new Error('无法核实媒体位置 · ' + path);
      positions = records.map((r) => ({
        source: name + '/' + path,
        id: r.id,
        bytes: r.length,
        read: () => archive.readWem(r),
      }));
      this.parts.set(key, positions);
    }
    return positions;
  }

  async positions(paths: Iterable<string>) {
    const result = new Set<Audio>();
    for (const path of paths) {
      if (!mediaPath(path)) continue;
      for (const item of await this.bank(path)) result.add(item);
    }
    if (!result.size) throw new Error('未找到可核实的媒体位置。');
    return result;
  }

  private async hash(item: Audio) {
    let value = this.hashes.get(item);
    if (!value) {
      this.banks.check();
      value = await digest(item);
      this.hashes.set(item, value);
    }
    return value;
  }

  async difference(selected: Set<Audio>, reference: Set<Audio>) {
    const extra = [...selected].filter((item) => !reference.has(item));
    if (!extra.length) return [];
    const lengths = new Map<number, Audio[]>();
    for (const item of reference) {
      const group = lengths.get(item.bytes) ?? [];
      group.push(item);
      lengths.set(item.bytes, group);
    }
    const unique: Audio[] = [];
    outer: for (const item of extra) {
      for (const other of lengths.get(item.bytes) ?? []) {
        if ((await this.hash(item)) === (await this.hash(other))) continue outer;
      }
      unique.push(item);
    }
    return unique;
  }
}

async function independent(index: AudioIndex, skins: Skin[], declared: Map<number, Declaration>) {
  const claims = new Map<string, number[]>();
  const kinds = new Map<number, Set<string>>();
  for (const [number, { paths }] of declared) {
    kinds.set(number, new Set());
    for (const path of paths) {
      if (!mediaPath(path)) continue;
      const numbers = claims.get(path) ?? [];
      numbers.push(number);
      claims.set(path, numbers);
    }
  }
  for (const [path, numbers] of claims) {
    if (numbers.includes(0) || /\/Base\/|_Base_/i.test(path)) continue;
    const match = /(?:\/|_)Skin(\d+)(?:\/|_)/i.exec(path);
    let owner = numbers[0];
    if (match) {
      owner = Number(match[1]);
      if (!numbers.includes(owner)) continue;
    } else if (numbers.length > 1) {
      const roots = skins.filter((s) => depth(s) === 1 && numbers.includes(s.skin));
      if (roots.length !== 1) {
        for (const n of numbers) kinds.delete(n);
        continue;
      }
      owner = roots[0].skin;
    }
    try {
      if ((await index.bank(path)).length) kinds.get(owner)?.add(kind(path));
    } catch {
      index.banks.check();
      kinds.delete(owner);
    }
  }
  return Object.fromEntries([...kinds].map(([n, values]) => [n, [...values].sort()]));
}

function sharing(
  skins: Skin[],
  declared: Map<number, Declaration>,
  independent: SkinSharing['independent'],
): SkinSharing {
  const shared: SkinSharing['shared'] = {};
  const overlap: NonNullable<SkinSharing['overlap']> = {};
  for (const { skin, parent: id } of skins) {
    if (id == null) continue;
    const parent = id % 1000;
    const a = declared.get(skin),
      b = declared.get(parent);
    if (!a?.banks.size || !b) continue;
    // 主款与原皮须完全相同，炫彩还允许只引用主款的部分声明。
    const same = parent ? subset : equal;
    if (independent[skin]?.length === 0 && same(a.banks, b.banks) && same(a.events, b.events)) {
      shared[skin] = parent;
    } else if (parent) {
      const paths = new Set<string>();
      for (const key of a.banks) if (b.banks.has(key)) paths.add(JSON.parse(key)[1]);
      if (!paths.size) continue;
      const events: [string, string, number][] = [];
      for (const key of a.events)
        if (b.events.has(key)) {
          const [category, , name, hash] = JSON.parse(key);
          events.push([category, name, hash]);
        }
      events.sort(([a, n, h], [b, m, k]) => (a === b ? (n === m ? h - k : n < m ? -1 : 1) : a < b ? -1 : 1));
      overlap[skin] = { parent, paths: [...paths].sort(), events };
    }
  }
  return { shared, independent, overlap };
}

async function side(index: AudioIndex, target: Target, compare: boolean) {
  const { banks } = index;
  const { skins } = await banks.catalog.details(target);
  const declared = new Map<number, Declaration>();
  const positions = new Map<number, Set<Audio>>();
  for (const { skin } of skins) {
    try {
      const value = declaration(await banks.units(target, skin));
      declared.set(skin, value);
      if (compare) positions.set(skin, await index.positions(value.paths));
    } catch {
      // 缺失的声明或原件不参与折叠，其他皮肤仍然可以选择。
      banks.check();
    }
  }
  const kinds = await independent(index, skins, declared);
  if (compare) for (const n of declared.keys()) if (!positions.has(n)) delete kinds[n];
  const data: FamilySide = {
    alias: target.alias,
    skins,
    sharing: sharing(skins, declared, kinds),
  };
  return { data, declared, positions };
}

export async function skinSharing(banks: Banks, target: Target) {
  if (target.prime) return (await family(banks, target)).classic.sharing;
  return (await side(new AudioIndex(banks), target, false)).data.sharing;
}

export async function family(banks: Banks, target: Target): Promise<SkinFamily> {
  if (!target.prime) throw new Error('无法核实经典英雄。');
  const index = new AudioIndex(banks);
  const links: SkinLink[] = [];
  const pairs = await banks.catalog.linkedSkins(target);
  const ordinary = await side(index, target.prime, true);
  const classic = await side(index, target, true);
  const all = new Set([...ordinary.positions.values()].flatMap((group) => [...group]));
  const complete = ordinary.positions.size === ordinary.data.skins.length;
  const { shared, independent } = classic.data.sharing;
  for (const { skin } of classic.data.skins) {
    const prime = pairs.get(skin);
    const current = classic.positions.get(skin),
      base = prime === undefined ? undefined : ordinary.positions.get(prime);
    const a = classic.declared.get(skin),
      b = prime === undefined ? undefined : ordinary.declared.get(prime);
    const link: SkinLink = {
      skin,
      prime: prime ?? null,
      same: null,
      events_same: a && b ? equal(a.events, b.events) : null,
      positions: current?.size ?? null,
      prime_positions: base?.size ?? null,
      same_skin_positions: null,
      unique_positions: null,
      independent: null,
    };
    try {
      if (current && base) {
        const extra = await index.difference(current, base);
        link.same_skin_positions = current.size - extra.length;
        link.same = !extra.length && !(await index.difference(base, current)).length;
      }
      if (current && complete) {
        const unique = await index.difference(current, all);
        link.unique_positions = unique.length;
        link.independent = [...new Set(unique.map((item) => kind(item.source)))].sort();
      }
    } catch {
      banks.check();
    }
    if (shared[skin] === undefined) {
      if (link.independent) independent[skin] = link.independent;
      else delete independent[skin];
    }
    links.push(link);
  }
  return { ordinary: ordinary.data, classic: classic.data, links };
}

export async function markOrdinary(
  banks: Banks,
  prime: Target,
  paths: Iterable<string>,
  selected: number[],
  tracks: RawTrack[],
) {
  const index = new AudioIndex(banks);
  const current = await index.positions(paths);
  const skins = (await banks.catalog.details(prime)).skins.map((s) => s.skin);
  const reference = new Set<Audio>();
  for (const n of new Set([0, ...selected, ...skins])) {
    if (!skins.includes(n)) continue;
    for (const item of await index.positions(pathsOf(await banks.units(prime, n)))) reference.add(item);
    if ([...current].every((item) => reference.has(item))) break;
  }
  const extra = new Set(await index.difference(current, reference));
  const common = new Set(
    [...current].filter((item) => !extra.has(item)).map((item) => item.id + '/' + item.source),
  );
  for (const track of tracks) if (common.has(track.id + '/' + track.source)) track.ordinary = true;
}

export async function groupAudio(
  rows: { track: RawTrack; read: Audio['read'] }[],
  warnings: string[],
  check: () => void,
) {
  const sizes = new Map<number, Map<string, typeof rows>>();
  for (const row of rows) {
    const { bytes, id, source, issue } = row.track;
    if (!bytes || issue) continue;
    const positions = sizes.get(bytes) ?? new Map<string, typeof rows>();
    const key = id + '/' + source.toLowerCase();
    const matches = positions.get(key) ?? [];
    matches.push(row);
    positions.set(key, matches);
    sizes.set(bytes, positions);
  }
  let group = 0;
  for (const positions of sizes.values()) {
    const hashes = new Map<string, number>();
    for (const matches of positions.values()) {
      if (positions.size === 1 && matches.length === 1) continue;
      check();
      const { track, read } = matches[0];
      try {
        const hash = positions.size === 1 ? '' : await digest({ ...track, read });
        if (!hashes.has(hash)) hashes.set(hash, group++);
        for (const { track } of matches) track.audio_group = hashes.get(hash);
      } catch {
        check();
        warnings.push('无法核实共用音频 · ' + track.source + ' · ' + track.id);
      }
    }
  }
}
