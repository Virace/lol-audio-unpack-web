import type { BankUnit } from 'league-tools-web';
import type { FamilySide, RawTrack, Skin, SkinFamily, SkinLink, SkinSharing, TrackScope } from '../../contract/v1';
import { Banks, claims, depth, inspect, kind, maxBytes, mediaPath, pathsOf, skinIds } from './banks';
import type { Catalog, Target } from './catalog';
import { readInOrder, type Check } from './archives';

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
  private parts = new Map<string, Promise<Audio[]>>();
  private hashes = new Map<Audio, string>();
  constructor(readonly banks: Banks) {}

  bank(path: string) {
    const key = path.toLowerCase();
    let positions = this.parts.get(key);
    if (!positions) {
      positions = this.load(path).catch((error) => {
        this.parts.delete(key);
        throw error;
      });
      this.parts.set(key, positions);
    }
    return positions;
  }

  private async load(path: string): Promise<Audio[]> {
    const { name, archive, records, damaged } = await this.banks.open(this.banks.files.unique(path));
    if (
      damaged.size ||
      records.some((r) => !r.length) ||
      new Set(records.map((r) => r.id)).size !== records.length
    )
      throw new Error('无法核实媒体位置 · ' + path);
    return records.map((r) => ({
      source: name + '/' + path,
      id: r.id,
      bytes: r.length,
      read: () => archive.readWem(r),
    }));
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
  const checks: { path: string; owner: number }[] = [];
  for (const [path, numbers] of claims) {
    if (numbers.includes(0) || /\/Base\/|_Base_/i.test(path)) continue;
    const match = /(?:\/|_)Skin(\d+)(?:\/|_)/i.exec(path);
    let owner = numbers[0];
    if (match) {
      owner = Number(match[1]);
      if (!numbers.includes(owner)) continue;
      // 共享容器有时以阶段编号命名。主款也声明该路径时，不能算作阶段独有。
      const parent = skins.find((skin) => skin.skin === owner)?.parent;
      if (parent != null && numbers.includes(parent % 1000)) owner = parent % 1000;
    } else if (numbers.length > 1) {
      const roots = skins.filter((s) => depth(s) === 1 && numbers.includes(s.skin));
      if (roots.length !== 1) {
        for (const n of numbers) kinds.delete(n);
        continue;
      }
      owner = roots[0].skin;
    }
    checks.push({ path, owner });
  }
  // 小型 VO 音频库常连续存放，先按绑定给出的区间合并。大容器仍只读取核实位置所需的目录。
  await index.banks.files.prefetch(
    checks.map(({ path }) => path),
    'small',
  );
  await readInOrder(index.banks.files.remote, checks, async ({ path, owner }) => {
    try {
      if ((await index.bank(path)).length) kinds.get(owner)?.add(kind(path));
    } catch (error) {
      index.banks.check();
      if (error instanceof Error && 'error_code' in error) throw error;
      kinds.delete(owner);
    }
  });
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
    // 主款与原皮须完全相同，炫彩和阶段还允许只引用主款的部分声明。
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
  const { skins } = await banks.catalog.details(target, banks.check.signal);
  await banks.prefetch(
    target,
    skins.map(({ skin }) => skin),
  );
  const declared = new Map<number, Declaration>();
  const positions = new Map<number, Set<Audio>>();
  const rows = await readInOrder(banks.files.remote, skins, async ({ skin }) => {
    try {
      return declaration(await banks.units(target, skin));
    } catch (error) {
      // 缺失的声明或原件不参与折叠，其他皮肤仍然可以选择。
      banks.check();
      if (error instanceof Error && 'error_code' in error) throw error;
    }
  });
  for (const [i, value] of rows.entries()) {
    if (!value) continue;
    const { skin } = skins[i];
    declared.set(skin, value);
    if (!compare) continue;
    try {
      positions.set(skin, await index.positions(value.paths));
    } catch {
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

export async function skinSharing(banks: Banks, target: Target): Promise<FamilySide> {
  if (target.prime) return (await family(banks, target)).classic;
  return (await side(new AudioIndex(banks), target, false)).data;
}

export async function family(banks: Banks, target: Target): Promise<SkinFamily> {
  if (!target.prime) throw new Error('无法核实经典英雄。');
  const index = new AudioIndex(banks);
  const links: SkinLink[] = [];
  const pairs = await banks.catalog.linkedSkins(target, banks.check.signal);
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

async function classicDifference(index: AudioIndex, prime: Target, selected: number[], current: Set<Audio>) {
  const { banks } = index;
  const skins = (await banks.catalog.details(prime, banks.check.signal)).skins.map((s) => s.skin);
  const reference = new Set<Audio>();
  for (const n of new Set([0, ...selected, ...skins])) {
    if (!skins.includes(n)) continue;
    for (const item of await index.positions(pathsOf(await banks.units(prime, n)))) reference.add(item);
    if ([...current].every((item) => reference.has(item))) break;
  }
  return new Set(await index.difference(current, reference));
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
  const extra = await classicDifference(index, prime, selected, current);
  const common = new Set(
    [...current].filter((item) => !extra.has(item)).map((item) => item.id + '/' + item.source),
  );
  for (const track of tracks) if (common.has(track.id + '/' + track.source)) track.ordinary = true;
}

// 同一位置可由多款共同声明。只要在其中一款相对自身祖先独有，就要保留。
async function ordinaryDifference(index: AudioIndex, target: Target, selected: Map<number, Set<Audio>>) {
  const { banks } = index;
  const { skins } = await banks.catalog.details(target, banks.check.signal);
  const parents = new Map<number, Set<Audio>>();
  const keep = new Set<Audio>(selected.get(0));
  for (const [number, items] of selected) {
    if (!number) continue;
    const inherited = new Set<Audio>();
    const visited = new Set<number>();
    try {
      let skin = skins.find((s) => s.skin === number);
      while (skin?.parent != null) {
        const parent = skin.parent % 1000;
        if (visited.has(parent)) throw new Error('无法核实皮肤继承关系。');
        visited.add(parent);
        if (!parents.has(parent))
          parents.set(parent, await index.positions(pathsOf(await banks.units(target, parent))));
        for (const item of parents.get(parent)!) inherited.add(item);
        skin = skins.find((s) => s.skin === parent);
      }
      if (skin?.skin !== 0) throw new Error('无法核实皮肤主款。');
      for (const item of await index.difference(items, inherited)) keep.add(item);
    } catch {
      banks.check();
      for (const item of items) keep.add(item);
    }
  }
  return keep;
}

async function exclusiveLobby(client: Catalog, target: Target, tracks: RawTrack[], check: Check) {
  const keep = new Set(tracks);
  if (!target.prime) return keep;
  const current = await client.lobby(target, [], check.signal);
  check();
  const ordinary = await client.lobby(target.prime, [], check.signal);
  for (const track of tracks) {
    const a = current.find(({ track: t }) => t.source === track.source && t.id === track.id);
    const b = ordinary.find(({ track: t }) => t.lobby === track.lobby);
    if (!a || !b || a.track.bytes !== track.bytes || b.track.bytes !== track.bytes || track.issue) continue;
    check();
    await b.verify();
    if (a.track.source === b.track.source) {
      keep.delete(track);
      continue;
    }
    if (track.bytes > maxBytes) continue;
    await a.verify();
    check();
    const bytes = await a.read(check.signal);
    check();
    const reference = await b.read(check.signal);
    if (
      bytes.length === track.bytes &&
      reference.length === track.bytes &&
      new TextDecoder().decode(reference.subarray(0, 4)) === 'OggS' &&
      bytes.every((value, i) => value === reference[i])
    )
      keep.delete(track);
  }
  return keep;
}

export async function exclusive(client: Catalog, scope: TrackScope, tracks: RawTrack[], check: Check) {
  check();
  const target = client.target(scope);
  const ids = skinIds(scope.skin_ids);
  if (!tracks.length || target.map || (!target.prime && ids.length === 1 && !ids[0])) return new Set(tracks);
  try {
    if (scope.lobby) return await exclusiveLobby(client, target, tracks, check);
    return await inspect(client, target, check, async (banks) => {
      const index = new AudioIndex(banks);
      const paths = claims(await banks.groups(target, ids));
      // 交付位置已由当前目录核实。跨组播放的原件也要与所选皮肤的祖先比较。
      for (const track of tracks) {
        const path = track.source.split('.wad.client/')[1];
        if (path && track.skins && !paths.has(path)) paths.set(path, new Set());
      }
      const wanted = new Set(tracks.map((track) => track.source));
      const locations = new Map<string, { item: Audio; owners: Set<number> }>();
      for (const [path, owners] of paths) {
        if (!mediaPath(path)) continue;
        try {
          const source = banks.files.unique(path).name + '/' + path;
          if (!wanted.has(source)) continue;
          for (const item of await index.bank(path)) locations.set(item.id + '/' + source, { item, owners });
        } catch {
          // 未核实的容器不能作为剔除依据，其他容器仍然可以逐项比对。
          banks.check();
        }
      }
      const matched = new Map<RawTrack, Audio>();
      const selected = new Map<number, Set<Audio>>();
      for (const track of tracks) {
        const location = locations.get(track.id + '/' + track.source);
        if (!location || location.item.bytes !== track.bytes || track.issue) continue;
        const { item, owners } = location;
        matched.set(track, item);
        if (target.prime) continue;
        for (const number of track.skins ?? owners) {
          if (!ids.includes(number)) continue;
          const group = selected.get(number) ?? new Set<Audio>();
          group.add(item);
          selected.set(number, group);
        }
      }
      if (!matched.size) return new Set(tracks);
      try {
        const keep = target.prime
          ? await classicDifference(index, target.prime, ids, new Set(matched.values()))
          : await ordinaryDifference(index, target, selected);
        return new Set(tracks.filter((track) => !matched.has(track) || keep.has(matched.get(track)!)));
      } catch {
        // 参照款式不完整时保留原选择，来源身份和权限仍由外层校验。
        banks.check();
        return new Set(tracks);
      }
    });
  } finally {
    check();
    client.validate(scope);
  }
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
