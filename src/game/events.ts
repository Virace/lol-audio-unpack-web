import { workSlice } from './work-slice';
import type { BankUnit, EventGraph, MediaArchive } from 'league-tools-web';
import type { RawEvent, RawTrack } from '../../contract/v1';

export const eventBank = /^(.+)_events([a-z0-9]*)\.bnk$/i;
export type Locations = Map<number, { path: string; track: RawTrack; archive: MediaArchive }[]>;

// LAU 的独立声明只有在全部 Sound 引用与唯一媒体库一一对应时才能配对。
function splitBanks(
  units: BankUnit[],
  graph: EventGraph,
  archives: Map<string, MediaArchive[]>,
  loaded: Set<string>,
) {
  const solo = units.filter((u) => u.bankPath.length === 1);
  const audio = new Set(solo.filter((u) => !u.events.length).map((u) => u.bankPath[0]));
  const pairs = new Map<string, string | null>();
  for (const {
    bankPath: [path],
    events,
  } of solo) {
    if (!events.length || !loaded.has(path)) continue;
    const candidate = path.replace(eventBank, '$1_audio$2.bnk');
    if (!audio.has(candidate)) continue;
    const matches = archives.get(candidate);
    const bank = matches?.length === 1 ? matches[0] : undefined;
    const objects = graph.objects(path);
    const sounds = new Set(objects.flatMap((o) => (o.kind === 2 && o.sourceId ? [o.sourceId] : [])));
    const valid =
      bank &&
      'hasData' in bank &&
      bank.hasData &&
      sounds.size &&
      !objects.some((o) => o.kind === 11) &&
      sounds.size === bank.files.length &&
      bank.files.every((f) => sounds.has(f.id) && bank.findMedia(f.id).length === 1);
    pairs.set(path, valid ? candidate : null);
  }
  return pairs;
}

// 预加载判定和事件求解共用声明关系，避免为每份事件库重新扫描全部 BIN 单元。
export function linkedBanks(units: BankUnit[]) {
  const linked = new Map<string, Set<string>>();
  for (const { bankPath } of units) {
    for (const bank of bankPath.filter((p) => eventBank.test(p))) {
      const paths = linked.get(bank) ?? new Set();
      for (const path of bankPath) paths.add(path);
      linked.set(bank, paths);
    }
  }
  return linked;
}

export async function relations(
  units: BankUnit[],
  graph: EventGraph,
  loaded: Set<string>,
  archives: Map<string, MediaArchive[]>,
  locations: Locations,
  supplement: boolean,
  linked: ReturnType<typeof linkedBanks>,
  signal: AbortSignal,
  missing?: (id: number, row: RawEvent) => void,
) {
  signal.throwIfAborted();
  const checkpoint = workSlice(signal);
  const pairs = splitBanks(units, graph, archives, loaded);
  const rows: RawEvent[] = [];
  const seen = new Set<string>();
  for (const { category, bankPath, events } of units) {
    const banks = bankPath.filter((p) => eventBank.test(p));
    for (const { name, hash } of events) {
      const pause = checkpoint();
      if (pause) await pause;
      const key = JSON.stringify([category, bankPath, name, hash]);
      if (seen.has(key)) continue;
      seen.add(key);
      const row: RawEvent = { name, hash, category, tag: 'other', targets: [] };
      rows.push(row);
      const bank = banks[0];
      if (banks.length !== 1 || !loaded.has(bank) || pairs.get(bank) === null) {
        row.status = 'failed';
        row.error =
          banks.length > 1
            ? '事件库不唯一'
            : pairs.get(bank) === null
              ? '配套音频库与声明不符'
              : '缺少可用的事件库';
        continue;
      }
      const result = graph.resolvePlayback(hash, { bank });
      const { play, resolution } = result;
      row.bank = bank;
      row.status = resolution.status;
      row.play_status = play.status;
      row.actions = resolution.actions.map((a) => a.actionType);
      row.control_only = result.controlOnly;
      if (pairs.has(bank)) row.paired_audio = pairs.get(bank)!;
      if (play.missingIds.length) row.missing_ids = play.missingIds;
      if (play.emptyIds.length) row.empty_ids = play.emptyIds;
      if (play.unsupportedIds.length) row.unsupported_ids = play.unsupportedIds;
      if (play.missingBanks.length)
        row.missing_banks = play.missingBanks.map((b) => [b.bankId, b.bankType ?? null]);
      if (play.ambiguousBanks.length) row.ambiguous_banks = play.ambiguousBanks;
      if (result.nestedEvents.length) row.nested_events = result.nestedEvents;
      if (result.unresolvedEvents.length) row.unresolved_events = result.unresolvedEvents;
      if (result.controlOnly) continue;
      // HIRC 还包含控制和结构边。仅给播放分支的候选关联同一声明范围内的物理位置。
      const allowed = new Map(play.mediaIds.map((id) => [id, new Set<string>()]));
      for (const { bank: owner, mediaId } of play.mediaSources) {
        const paths = allowed.get(mediaId);
        if (!paths || pairs.get(owner) === null) continue;
        for (const path of owner === bank ? bankPath : (linked.get(owner) ?? [])) paths.add(path);
        const pair = pairs.get(owner);
        if (pair) paths.add(pair);
      }
      const missingMedia = play.mediaIds.filter(
        (id) => locations.has(id) && !locations.get(id)!.some((l) => allowed.get(id)!.has(l.path)),
      );
      if (missingMedia.length && resolution.status === 'complete') {
        const { companions } = graph.resolvePlayback(hash, { bank, missingMedia });
        for (const [path, ids] of companions) {
          for (const id of ids) for (const p of linked.get(path) ?? []) allowed.get(id)?.add(p);
          (row.companions ??= []).push({ bank: path, media_ids: ids });
        }
      }
      for (const [id, paths] of allowed) {
        const visible = locations.get(id) ?? [];
        const found = visible.filter((l) => paths.has(l.path));
        // 英雄 VO 的播放分支也会引用主包 SFX。只补本组声明中唯一且完整的位置。
        if (supplement && paths.size && !play.ambiguousBanks.length && !found.length && visible.length === 1) {
          const { track } = visible[0];
          if (track.bytes && !track.issue && !track.fragment) found.push(visible[0]);
        }
        if (!found.length) {
          (row.missing_media ??= []).push(id);
          // 本组有同号位置但来源未决时，不能借另一款的副本消除歧义。
          if (
            supplement &&
            !visible.length &&
            paths.size &&
            play.status === 'complete' &&
            !play.ambiguousBanks.length &&
            !play.missingBanks.length
          )
            missing?.(id, row);
        } else for (const hit of found) row.targets.push([id, hit.track.source]);
      }
    }
  }
  return rows;
}
