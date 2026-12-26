import { createCore, type Analysis, type Candidate, type Scope } from 'lol-audio-event-semantics-web';
import coreUrl from 'lol-audio-event-semantics-web/core.wasm?url';
import type { RawEvent, Subject } from '../../contract/v1';
import type { Catalog, Target } from './catalog';
import { workSlice } from './work-slice';

type Core = Awaited<ReturnType<typeof createCore>>;
let loading: Promise<Core> | undefined;

// V4 文件名只用原始分类。名单核实后升级的对话标签仅用于检索，不改变默认文件名。
const confirmedDialogue = new WeakSet<RawEvent>();
export function namingTag(row: RawEvent) {
  return confirmedDialogue.has(row) ? 'other' : row.tag;
}

// WeakSet 不随目录序列化，恢复时须保留原始命名分类。
export function restoreDialogue(row: RawEvent) {
  if (row.tag !== 'dialogue') throw new Error('对话分类记录不一致。');
  confirmedDialogue.add(row);
}

async function loadCore() {
  const response = await fetch(coreUrl);
  if (!response.ok) throw new Error('无法加载事件语义内核。');
  return createCore(await response.arrayBuffer());
}

// TFT 不在协议 1 的分类范围内。内核加载失败时也保留原有的技能和音乐入口。
function fallback(rows: RawEvent[], alias: string) {
  const hero = [...alias].map((c) => '[' + c.toUpperCase() + c.toLowerCase() + ']').join('');
  const marker = new RegExp(
    '^(?:Play|Stop)_(?:vo|sfx)_(?:' + hero + '(?:Skin[0-9]+)?_)?' + hero + '(Passive|[PQWER])(?=[A-Z0-9_]|$)',
  );
  for (const row of rows) {
    const slot = marker.exec(row.name)?.[1][0];
    if (slot) row.slot = slot;
    row.tag = slot ?? (/^Play_mus_/i.test(row.name) ? 'music' : 'other');
    row.group = slot ? 'ability' : row.tag;
  }
}

async function confirm(catalog: Catalog, candidates: Candidate[], signal?: AbortSignal): Promise<Subject[]> {
  const subjects = await Promise.all(
    candidates.map((candidate) => {
      if (!('alias' in candidate)) return { kind: candidate.kind, name: candidate.key };
      return catalog.subject(
        candidate.alias,
        candidate.kind === 'specific_skin' ? Number(candidate.skin) : undefined,
        signal,
      );
    }),
  );
  return subjects.filter((s): s is Subject => s !== undefined);
}

/** 只标注已去重的声明，按行回填。同名事件可有不同分类、播放位置和诊断。 */
export async function annotate(
  rows: RawEvent[],
  target: Target,
  catalog: Catalog,
  warnings: string[],
  signal?: AbortSignal,
) {
  if (!rows.length) return;
  const alias = target.prime?.alias ?? target.alias;
  const scope: Scope = target.map ? { kind: 'map' } : { kind: 'champion', alias };
  let core: Core;
  const hints: Analysis[] = [];
  const checkpoint = workSlice(signal);
  try {
    core = await (loading ??= loadCore().catch((error) => {
      loading = undefined;
      throw error;
    }));
    for (let i = 0; i < rows.length; i += 512) {
      const pause = checkpoint();
      if (pause) await pause;
      const batch = rows
        .slice(i, i + 512)
        .map(({ name, category }) => ({ raw_event_name: name, category, scope }));
      hints.push(...core.parseMany(batch));
    }
  } catch {
    signal?.throwIfAborted();
    fallback(rows, alias);
    warnings.push('事件语义不可用，已保留原名、基本技能和音乐标记。');
    return;
  }

  const excluded: RawEvent[] = [];
  const pending = new Map<string, RawEvent[]>();
  for (const [i, hint] of hints.entries()) {
    const row = rows[i];
    if (hint.excluded) {
      excluded.push(row);
      continue;
    }
    row.tag = hint.tag;
    row.group = hint.group;
    if (hint.slot) row.slot = hint.slot;
    if (hint.detail) row.detail = hint.detail;
    if (hint.target) {
      const matches = pending.get(hint.target) ?? [];
      matches.push(row);
      pending.set(hint.target, matches);
    }
  }
  if (excluded.length) fallback(excluded, alias);
  if (!pending.size) return;

  const tokens = [...pending.keys()];
  const resolved = core.resolveTargets(tokens, catalog.aliases());
  await Promise.all(
    tokens.map(async (token, i) => {
      const subjects = await confirm(catalog, resolved[i], signal);
      if (!subjects.length) return;
      for (const row of pending.get(token)!) {
        if (row.tag === 'other') {
          if (!subjects.some((s) => s.kind === 'champion')) continue;
          confirmedDialogue.add(row);
          row.tag = 'dialogue';
          row.group = core.groupId(row.tag, !target.map);
        }
        row.subjects = subjects;
      }
    }),
  );
}
