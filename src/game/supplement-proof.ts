import { digest } from '../cdn/storage';
import type { Origin } from './archives';
import type { Banks, Group } from './banks';
import type { Target } from './catalog';
import type { MissingMedia } from './supplements';

export type Copy = { name: string; path: string; entry: string; offset: number; length: number };
export type Fact = { id: number; sha256: string; copies: Copy[] };

// 指纹来自本次打开的 WAD 表。清单版本、资源修订、配音和请求集合在外层分别限定。
export function signature({ name, entry: e }: Origin) {
  return JSON.stringify([
    name,
    String(e.pathHash),
    String(e.checksum),
    String(e.offset),
    e.type,
    e.compressedSize,
    e.size,
  ]);
}

type Manifest = { id: string; sha256: string };
type Container = {
  wad: string;
  path: string;
  pathHash: string;
  entryHash: string;
  wadOffset: string;
  bytes: string;
  declaredBy: number[];
};
type Candidate = { source: string; offset: string; bytes: number; sha256: string };
type Proof = {
  format: string;
  scope: {
    game: Manifest;
    lcu: Manifest;
    kind: string;
    championId: number;
    alias: string;
    locale: string;
    skin: number;
  };
  coverage: { skins: number[] };
  containers: Record<string, Container>;
  media: { id: number; candidates: Candidate[] }[];
};

const identity = ({ id, sha256 }: Manifest) => id + '.' + sha256;
const hex = (value: bigint) => value.toString(16).toUpperCase().padStart(16, '0');

// 仅试验构建在回环站点读取。摘要由装配方独立给出，禁止从响应或相邻文件取信。
async function load(signal: AbortSignal): Promise<Proof | undefined> {
  const pin = import.meta.env.LAU_SUPPLEMENT_SHA256;
  if (!pin || !/^[a-f0-9]{64}$/.test(pin) || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
    return;
  const response = await fetch(new URL('/lau-supplement.json', location.origin), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  signal.throwIfAborted();
  const length = Number(response.headers.get('content-length'));
  if (response.status !== 200 || !(length > 0 && length <= 65536)) {
    await response.body?.cancel();
    console.debug('本地补查文件不可用或长度无效，重新核查全部声明。');
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  if (bytes.length !== length || (await digest(bytes)) !== pin) {
    signal.throwIfAborted();
    console.debug('本地补查文件长度或摘要不符，重新核查全部声明。');
    return;
  }
  signal.throwIfAborted();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

// 原始 RMAN 摘要同时绑定文件 ID、分片表和校验算法。仍按本次 WAD、BNK 目录和原件逐份复核。
export async function localProof(
  banks: Banks,
  target: Target,
  group: Group,
  ids: number[],
  requests: MissingMedia,
): Promise<Fact[] | undefined> {
  const proof = await load(banks.check.signal);
  banks.check();
  if (!proof) return;
  const facts = selectCandidates(proof, banks, target, group, ids, requests);
  if (!facts) console.debug('本地补查证据与来源、声明范围或媒体身份不符，重新核查全部声明。');
  return facts;
}

export function selectCandidates(
  proof: Proof,
  banks: Banks,
  target: Target,
  group: Group,
  ids: number[],
  requests: MissingMedia,
): Fact[] | undefined {
  if (proof.format !== 'supplement-v1') return;
  const { scope, coverage, containers, media } = proof;
  const { source, listings } = banks.catalog;
  const pair = listings?.pair;
  if (
    !pair ||
    pair.game !== identity(scope.game) ||
    pair.lcu !== identity(scope.lcu) ||
    scope.kind !== 'ordinary' ||
    target.prime ||
    target.map ||
    scope.alias !== target.alias ||
    scope.championId !== target.id ||
    source.locale !== scope.locale ||
    source.metadata_locale !== scope.locale ||
    group.skins.length !== 1 ||
    group.skins[0] !== scope.skin ||
    JSON.stringify(coverage.skins) !== JSON.stringify([...ids].sort((a, b) => a - b)) ||
    media.length !== requests.size ||
    media.some((item) => !requests.has(item.id))
  )
    return;

  const facts: Fact[] = [];
  for (const { id, candidates } of media) {
    if (!candidates.length || candidates.some((c) => c.sha256 !== candidates[0].sha256)) return;
    const copies: { order: number; value: Copy }[] = [];
    for (const c of candidates) {
      const info = containers[c.source];
      const { wad, path, declaredBy } = info;
      // 仅处理本组之外的直接声明。无法按声明顺序唯一排序时让全查决定。
      if (!declaredBy.length || declaredBy.includes(scope.skin) || c.source !== wad + '/' + path) return;
      const hit = banks.files.unique(path);
      const e = hit.entry;
      if (
        hit.name !== 'Game/DATA/FINAL/Champions/' + wad ||
        e.type !== 0 ||
        e.compressedSize !== e.size ||
        hex(e.pathHash) !== info.pathHash ||
        e.checksum === undefined ||
        hex(e.checksum) !== info.entryHash ||
        String(e.offset) !== info.wadOffset ||
        String(e.size) !== info.bytes
      )
        return;
      const offset = Number(c.offset);
      if (!Number.isSafeInteger(offset) || offset < 0) return;
      copies.push({
        order: Math.min(...declaredBy),
        value: { name: hit.name, path, entry: signature(hit), offset, length: c.bytes },
      });
    }
    copies.sort((a, b) => a.order - b.order);
    if (copies.some((x, i) => i > 0 && copies[i - 1].order === x.order)) return;
    facts.push({ id, sha256: candidates[0].sha256, copies: copies.map((c) => c.value) });
  }
  return facts;
}
