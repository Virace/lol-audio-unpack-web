import type { EventGraph, MediaArchive, MediaRecord } from 'league-tools-web';
import type { RawEvent } from '../../contract/v1';
import { kind, maxBytes, mediaPath, pathsOf, sorted, type Banks, type Group } from './banks';
import type { Target } from './catalog';
import type { Locations } from './events';
import { mediaPosition, type SavedTrack } from './snapshot';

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

// 同号不是同一份音频。短段、损坏或内容不同都不能用于跨声明补位。
async function sameAudio(banks: Banks, copies: Candidate[]) {
  let first: Uint8Array | undefined;
  for (const { archive, record } of copies) {
    banks.check();
    if (!record.length || record.length > maxBytes || (first && record.length !== first.length)) return false;
    const bytes = await archive.readWem(record);
    if (bytes.length !== record.length || banks.catalog.tools.media.inspectWem(bytes).status !== 'complete')
      return false;
    if (!first) first = bytes;
    else for (let i = 0; i < bytes.length; i++) if (bytes[i] !== first[i]) return false;
  }
  return true;
}

// 仅为已确认的播放缺口枚举同一英雄的其他声明。只打开媒体目录，不载入其他皮肤的事件图。
export async function supplements(
  banks: Banks,
  target: Target,
  groups: Group[],
  requests: MissingMedia,
  warnings: string[],
) {
  const { catalog, check, files } = banks;
  const selected = new Set(groups.flatMap((group) => group.skins));
  const ids = await catalog.skinNumbers(target, check.signal);
  const others = await banks.groups(target, sorted(ids.filter((id) => !selected.has(id))));
  const paths = new Map<string, string>();
  // 内容一致时优先复用已列出的位置，其次按皮肤序号选择。保留原始路径及大小写。
  for (const group of [...groups, ...others]) {
    for (const path of pathsOf(group.units)) {
      if (mediaPath(path) && !paths.has(path.toLowerCase())) paths.set(path.toLowerCase(), path);
    }
  }
  const matches = new Map<number, Candidate[]>();
  const invalid = new Set<number>();
  const open = async (path: string) => ({ path, part: await banks.open(files.unique(path)) });
  for await (const { path, part } of files.readPaths([...paths.values()], 'headers', files.remote, open)) {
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
  const result: SavedTrack[] = [];
  for (const [id, refs] of requests) {
    const copies = matches.get(id);
    if (invalid.has(id) || (copies && !(await sameAudio(banks, copies)))) {
      warnings.push('其他皮肤的同号媒体不完整或不唯一 · ' + id);
      continue;
    }
    if (!copies) continue;
    const { name, path, record } = copies[0];
    const source = name + '/' + path;
    const skins = sorted(refs.flatMap((ref) => ref.skins));
    const track = { id, source, type: kind(path), bytes: record.length, skins };
    const position = mediaPosition(catalog.source.source_stamp, track, record.offset);
    result.push({ name, path, offset: record.offset, track: { ...track, position } });
  }
  check();
  return result;
}

export function linkSupplement(refs: { row: RawEvent }[], id: number, source: string) {
  for (const { row } of refs) {
    row.targets.push([id, source]);
    row.missing_media = row.missing_media!.filter((missing) => missing !== id);
    if (!row.missing_media.length) delete row.missing_media;
  }
}
