import type { EventGraph, MediaArchive, MediaRecord } from 'league-tools-web';
import type { RawEvent } from '../../contract/v1';
import { digest } from '../cdn/storage';
import { binPath, kind, maxBytes, mediaPath, pathsOf, sorted, type Banks, type Group } from './banks';
import type { Catalog, Target } from './catalog';
import type { Locations } from './events';
import { mediaPosition, type SavedTrack } from './snapshot';
import { localProof, signature, type Copy, type Fact } from './supplement-proof';

export type MissingMedia = Map<number, { row: RawEvent; skins: number[] }[]>;

// 关系接口只能回传事件。签发媒体目录前先看本组是否可能缺位置，正常路径仍按需求解事件。
export function mayNeedMedia(graph: EventGraph, ready: Set<string>, visible: Locations) {
  for (const bank of ready) {
    for (const object of graph.objects(bank)) {
      if (object.kind === 2 && object.sourceId && !visible.has(object.sourceId)) return true;
      if (object.kind === 11 && object.fileIds.some((id) => !visible.has(id))) return true;
    }
  }
  return false;
}

type Candidate = { archive: MediaArchive; record: MediaRecord; name: string; path: string };

const recent = new WeakMap<Catalog, { key: string; facts: Fact[] }>();

async function reuseKey(banks: Banks, target: Target, ids: number[], group: Group, requests: MissingMedia) {
  const { catalog, files } = banks;
  const { locale, metadata_locale } = catalog.source;
  const declarations = ids.map((id) => signature(files.unique(binPath(target, id))));
  // 允许同一声明的不同皮肤共用核查范围，签发时仍从本次事件取皮肤。合选时声明优先级可能改变。
  return catalog.listings!.supplementKey([
    target.alias,
    target.id,
    locale,
    metadata_locale,
    ids,
    declarations,
    group.units,
    sorted(requests.keys()),
    import.meta.env.MODE === 'supplement' ? group.skins : null,
  ]);
}

// 同号不是同一份音频。短段、损坏或内容不同都不能用于跨声明补位。
async function sameAudio(banks: Banks, copies: Candidate[]) {
  let first: Uint8Array | undefined;
  for (const { archive, record } of copies) {
    banks.check();
    if (!record.length || record.length > maxBytes || (first && record.length !== first.length)) return false;
    const bytes = await archive.readWem(record);
    banks.check();
    if (bytes.length !== record.length || banks.catalog.tools.media.inspectWem(bytes).status !== 'complete')
      return false;
    if (!first) first = bytes;
    else for (let i = 0; i < bytes.length; i++) if (bytes[i] !== first[i]) return false;
  }
  return first;
}

async function candidates(banks: Banks, paths: string[], requests: MissingMedia) {
  const { check, files } = banks;
  const matches = new Map<number, Candidate[]>();
  const invalid = new Set<number>();
  const open = async (path: string) => ({ path, part: await banks.open(files.unique(path)) });
  for await (const { path, part } of files.readPaths(paths, 'headers', files.remote, open)) {
    check();
    const { archive, name, damaged } = part;
    const seen = new Set<number>();
    for (const record of archive.files) {
      const { id } = record;
      if (!requests.has(id)) continue;
      if (seen.has(id) || damaged.has(record.offset) || !part.records.includes(record)) {
        invalid.add(id);
        continue;
      }
      seen.add(id);
      const copies = matches.get(id) ?? [];
      copies.push({ name, path, archive, record });
      matches.set(id, copies);
    }
  }
  return { matches, invalid };
}

function describe(banks: Banks, copies: Candidate[]): Copy[] {
  return copies.map(({ name, path, record }) => ({
    name,
    path,
    entry: signature(banks.files.unique(path)),
    offset: record.offset,
    length: record.length,
  }));
}

function issue(
  banks: Banks,
  requests: MissingMedia,
  id: number,
  { name, path, record }: Candidate,
  sha256?: string,
): SavedTrack {
  const { length, offset } = record;
  const source = name + '/' + path;
  const skins = sorted(requests.get(id)!.flatMap((ref) => ref.skins));
  const track = { id, source, type: kind(path), bytes: length, skins };
  const position = mediaPosition(banks.catalog.source.source_stamp, track, offset);
  return { name, path, offset, sha256, track: { ...track, position } };
}

// 不从上次目录恢复事件、凭据或首选皮肤。所有候选都须在当前容器中唯一命中。
async function verify(banks: Banks, requests: MissingMedia, facts: Fact[], sameSession: boolean) {
  if (facts.length !== requests.size) return;
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const paths = [...new Set(facts.flatMap((fact) => fact.copies.map((copy) => copy.path)))];
  const { matches, invalid } = await candidates(banks, paths, requests);
  if (invalid.size) return;
  const result: SavedTrack[] = [];
  for (const id of requests.keys()) {
    const copies = matches.get(id);
    const fact = byId.get(id);
    if (!copies?.length || !fact || !/^[a-f0-9]{64}$/.test(fact.sha256)) return;
    const current = describe(banks, copies);
    if (JSON.stringify(current) !== JSON.stringify(fact.copies)) return;
    // 只有同一不可变清单会话已经逐件比较过，才省去重复比较。刷新后必须再读所有副本。
    if (!sameSession) {
      const bytes = await sameAudio(banks, copies);
      if (!bytes || (await digest(new Uint8Array(bytes))) !== fact.sha256) return;
    }
    result.push(issue(banks, requests, id, copies[0], fact.sha256));
  }
  banks.check();
  return result;
}

// 仅为已确认的播放缺口枚举同一英雄的其他声明。只打开媒体目录，不载入其他皮肤的事件图。
export async function supplements(
  banks: Banks,
  target: Target,
  groups: Group[],
  requests: MissingMedia,
  warnings: string[],
  partial: boolean,
) {
  const { catalog, check } = banks;
  const selected = new Set(groups.flatMap((group) => group.skins));
  const ids = await catalog.skinNumbers(target, check.signal);
  const store = catalog.listings;
  let key: string | undefined;
  if (
    store?.pair &&
    catalog.remote &&
    target.id &&
    !target.prime &&
    !target.map &&
    selected.size === 1 &&
    requests.size <= 64
  ) {
    key = await reuseKey(banks, target, ids, groups[0], requests);
    check();
    const memory = recent.get(catalog);
    const sameSession = memory?.key === key;
    try {
      const facts: Fact[] | undefined = sameSession
        ? memory.facts
        : import.meta.env.MODE === 'supplement'
          ? await localProof(banks, target, groups[0], ids, requests)
          : await store.candidates(key, check.signal);
      check();
      if (facts) {
        // 允许部分成功的批量交付先核实全部副本，避免后段原件在长批次中被逐片挤出缓存。
        const result = await verify(banks, requests, facts, sameSession && !partial);
        check();
        if (result) {
          recent.set(catalog, { key, facts });
          return result;
        }
      }
    } catch (error) {
      check();
      if (error instanceof Error && 'error_code' in error) throw error;
    }
    recent.delete(catalog);
  }

  const others = await banks.groups(target, sorted(ids.filter((id) => !selected.has(id))));
  const paths = new Map<string, string>();
  // 内容一致时优先复用已列出的位置，其次按皮肤序号选择。保留原始路径及大小写。
  for (const group of [...groups, ...others]) {
    for (const path of pathsOf(group.units)) {
      if (mediaPath(path) && !paths.has(path.toLowerCase())) paths.set(path.toLowerCase(), path);
    }
  }
  const { matches, invalid } = await candidates(banks, [...paths.values()], requests);
  const result: SavedTrack[] = [];
  const facts: Fact[] = [];
  for (const id of requests.keys()) {
    const copies = matches.get(id);
    const bytes = copies && !invalid.has(id) && (await sameAudio(banks, copies));
    if (invalid.has(id) || (copies && !bytes)) {
      warnings.push('其他皮肤的同号媒体不完整或不唯一 · ' + id);
      continue;
    }
    if (!copies || !bytes) continue;
    const sha256 = key ? await digest(new Uint8Array(bytes)) : undefined;
    if (sha256) facts.push({ id, sha256, copies: describe(banks, copies) });
    result.push(issue(banks, requests, id, copies[0], sha256));
  }
  check();
  if (key && store && !warnings.length && facts.length === requests.size) {
    if (import.meta.env.MODE !== 'supplement') await store.rememberCandidates(key, facts, check.signal);
    check();
    recent.set(catalog, { key, facts });
  }
  return result;
}

export function linkSupplement(refs: { row: RawEvent }[], id: number, source: string) {
  for (const { row } of refs) {
    row.targets.push([id, source]);
    row.missing_media = row.missing_media!.filter((missing) => missing !== id);
    if (!row.missing_media.length) delete row.missing_media;
  }
}
