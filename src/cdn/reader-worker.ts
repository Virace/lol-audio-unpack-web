import { Manifest, ManifestError, type RangeFile, type ReadOptions, type Span } from 'riotmanifest';
import type { ManifestEntry } from '../../contract/v1';
import type { Failure, Role } from './transport';
import { retry, timeoutMs, type Notify } from './retry';
import { BundleFeedback } from './bundle-feedback';
import type { Sample } from './feedback';
import type { ChunkCost } from '../game/files';
import { cacheBytes, prefetchBudget } from '../game/windows';

export type Open = {
  role: Role;
  raw: Uint8Array<ArrayBuffer>;
  expected?: string;
  bundles: string;
  cachedBuild?: string;
};
export type Read = { path: string; offset: bigint; length: number };
export type Prefetch = { path: string; ranges: Span[] };
export type Index = ManifestEntry & {
  builds: Record<string, string>;
  archives: { name: string; size: bigint }[];
};
export type Command = { id: number; observe?: boolean } & (
  | { open: Open }
  | { plan: Prefetch }
  | { read: Read | Prefetch; batch?: number }
  | { cancel: true }
  | { finish: number }
  | { sync: number }
);
export type Reply = { id: number } & (
  | { value: Index | Uint8Array<ArrayBuffer> | ChunkCost[] | undefined }
  | { retry: Parameters<Notify>[0] }
  | { sample: Sample }
  | { sync: number }
  | { error: Failure; detail?: { readCode: string; attempts?: number } }
);

const wad =
  /^(DATA\/FINAL\/(?:Champions\/[a-zA-Z0-9]+|Maps\/Shipping\/(?:Common|Map[1-9]\d*)))(?:\.([a-z]{2}_[A-Z]{2}))?\.wad\.client$/;
// GAME 地区包可能共用配音。沿用 CloudBox 的 18 个语音地区，LCU 资料不受此限制。
const voiceLocales = new Set([
  'zh_CN',
  'en_US',
  'ja_JP',
  'ko_KR',
  'fr_FR',
  'de_DE',
  'ru_RU',
  'ar_AE',
  'cs_CZ',
  'el_GR',
  'hu_HU',
  'it_IT',
  'pl_PL',
  'ro_RO',
  'tr_TR',
  'es_ES',
  'es_MX',
  'pt_BR',
]);
const assets = /^Plugins\/rcp-be-lol-game-data\/(?:default|[a-z]{2}_[A-Z]{2})-assets\d*\.wad$/;
const metadata = 'content-metadata.json';
const executable = 'League of Legends.exe';
const client = 'LeagueClient.exe';
let manifest: Manifest;
let feedback: BundleFeedback;
const bundlePolicy = { timeoutMs, retry };
const pending = new Map<number, AbortController>();
const observers = new Set<number>();
const batches = new Map<number, Map<bigint, ManifestError>>();

// 缓存只提供版本原文。按当前清单实际选中的文件重新核对格式和构建号。
function parseBuild(role: Role, name: string, value: unknown): Pick<Index, 'version' | 'builds'> | undefined {
  if (typeof value !== 'string') return;
  if (name === metadata) {
    if (/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(value))
      return { version: value.split('+')[0], builds: { content: value } };
    return;
  }
  const match = /^(\d+\.\d+\.\d+)\.(\d{1,4})$/.exec(value);
  if (!match) return;
  const version = role === 'LCU' ? value : match[1] + match[2].padStart(4, '0');
  return { version, builds: { code: value } };
}

// 从 PE 尾部按窗口查找四段版本原文。
async function exeVersion(file: RangeFile, options: ReadOptions) {
  const decoder = new TextDecoder('utf-16le');
  const step = 1024n * 1024n;
  let overlap = '';
  for (let end = file.size; end > 0n;) {
    const start = end > step ? end - step : 0n;
    const bytes = await file.readAt(start, end - start, options);
    const text = decoder.decode(bytes.subarray(Number(start % 2n))) + overlap;
    for (const label of ['ProductVersion', 'FileVersion']) {
      for (let i = text.indexOf(label); i >= 0; i = text.indexOf(label, i + label.length)) {
        const match = /\d+\.\d+\.\d+\.\d{1,4}(?!\d)/.exec(text.slice(i, i + 256));
        if (match) return match[0];
      }
    }
    overlap = text.slice(0, 256);
    end = start;
  }
  throw new Error();
}

async function inspectVersion(role: Role, options: ReadOptions, cachedBuild?: string) {
  const info = role === 'LCU' ? manifest.find(client) : (manifest.find(metadata) ?? manifest.find(executable));
  if (!info || info.link || !info.size || !info.chunkCount) throw new Error();
  if (info.name === metadata && info.size > 65536n) throw new Error();
  const cached = parseBuild(role, info.name, cachedBuild);
  if (cached) return cached;
  const file = manifest.openFile(info.name);
  try {
    let value: unknown;
    if (info.name === metadata) {
      const bytes = await file.readAt(0n, file.size, options);
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.version;
    } else value = await exeVersion(file, options);
    const result = parseBuild(role, info.name, value);
    if (!result) throw new Error();
    return result;
  } finally {
    file.close();
  }
}

async function inspect({ raw, expected, bundles, role, cachedBuild }: Open, options: ReadOptions): Promise<Index> {
  feedback = new BundleFeedback(
    role,
    bundles,
    (id, sample) => send({ id, sample }),
    (id) => observers.has(id),
  );
  manifest = await Manifest.open(raw, {
    ...options,
    expectedId: expected ? BigInt('0x' + expected) : undefined,
    // Riot 跨域响应可能隐藏 Content-Range。仍要求 206、可见范围、长度和分片内容全部匹配。
    source: feedback.source,
    cacheBytes,
    // LCU 的小头像分散在许多独立区间。后台最多占 24 路，保留 4 路给详情和原画。
    concurrency: role === 'LCU' ? 28 : 12,
    // 只有绑定执行物理区间重试。不要再设置顶层 attempts 或包裹逻辑文件读取。
    ...bundlePolicy,
    diagnosticLevel: 'debug',
    onDiagnostic(event) {
      if (observers.size) feedback.record(event);
      if (event.event !== 'retry' || !event.attempt) return;
      const id = Number(event.operationId);
      if (!pending.has(id)) return;
      send({
        id,
        retry: {
          resource: 'bundle',
          attempt: event.attempt + 1,
          maxAttempts: retry.attempts,
          error_code: event.code ?? 'unavailable',
        },
      });
    },
  });
  if (role === 'LCU') {
    if (!manifest.find(client) || manifest.find(metadata) || manifest.find(executable)) throw new Error();
  } else if (manifest.find(client) || manifest.find('Contents/LoL/LeagueClient.app/Contents/Info.plist')) {
    throw new Error();
  }
  const archives: Index['archives'] = [];
  const names = new Set<string>();
  const bases: string[] = [];
  for (const { name, size, link, chunkCount } of manifest.files()) {
    if (link || !size || !chunkCount) continue;
    if (role === 'GAME') {
      const match = wad.exec(name);
      if (!match || match[1].endsWith('/TFTChampion')) continue;
      if (match[2]) {
        if (!voiceLocales.has(match[2])) continue;
        bases.push(match[1].toLowerCase() + '.wad.client');
      }
    } else if (!assets.test(name)) continue;
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error();
    names.add(key);
    archives.push({ name, size });
  }
  if (!archives.length || (role === 'GAME' && !bases.some((base) => names.has(base)))) throw new Error();
  const manifest_id = manifest.id.toString(16).toUpperCase().padStart(16, '0');
  return { manifest_id, archives, ...(await inspectVersion(role, options, cachedBuild)) };
}

// 一次规划同一 WAD 的全部候选。只传分片身份和展开成本，主线程按实际消费顺序切批。
function plan({ path, ranges }: Prefetch): ChunkCost[] {
  const file = manifest.openFile(path);
  try {
    return file.plan(ranges).parts.map(({ request, chunk }) => ({
      request,
      id: chunk.id,
      size: Number(chunk.size),
      bundle: chunk.bundleId,
      offset: chunk.offset,
    }));
  } finally {
    file.close();
  }
}

async function read(request: Read | Prefetch, signal: AbortSignal, id: number, batch?: number) {
  const file = manifest.openFile(request.path);
  const options = { signal, operationId: String(id) };
  const ranges =
    'ranges' in request ? request.ranges : [{ offset: request.offset, length: BigInt(request.length) }];
  let plan: ReturnType<RangeFile['plan']> | undefined;
  const transfers = () => (plan ??= file.plan(ranges)).transfers;
  let failures: Map<bigint, ManifestError> | undefined;
  if (batch !== undefined) {
    failures = batches.get(batch);
    if (!failures) batches.set(batch, (failures = new Map()));
  }
  let blocked = false;
  try {
    // 同一输出批次的后续位置可能依赖已耗尽的分片。只隔离实际失败的物理区间，
    // 不把它存入清单缓存，也不阻止新提交重新读取。
    if (failures?.size) {
      for (const { chunks } of transfers())
        for (const chunk of chunks) {
          const failure = failures.get(chunk.id);
          if (failure) {
            blocked = true;
            throw failure;
          }
        }
    }
    if ('ranges' in request) {
      // 只为本次明确要读的小条目合并连续区间，避免一批声明挤掉大部分试听缓存。
      const { ranges } = request;
      const budget = BigInt(prefetchBudget);
      if (ranges.reduce((sum, r) => sum + r.length, 0n) > budget) return;
      let expanded = 0n;
      for (const { chunks } of transfers()) {
        for (const chunk of chunks) expanded += chunk.size;
      }
      if (expanded <= budget) await file.prefetch(ranges, options);
      return;
    }
    return await file.readAt(request.offset, BigInt(request.length), options);
  } catch (error) {
    if (
      failures &&
      !blocked &&
      !signal.aborted &&
      error instanceof ManifestError &&
      error.bundleOffset !== undefined &&
      error.bundleLength !== undefined
    ) {
      const end = error.bundleOffset + error.bundleLength;
      for (const { chunks } of transfers())
        for (const chunk of chunks) {
          if (
            chunk.bundleId === error.bundleId &&
            chunk.offset >= error.bundleOffset &&
            chunk.offset < end &&
            (error.chunkId === undefined || error.chunkId === chunk.id)
          )
            failures.set(chunk.id, error);
        }
    }
    throw error;
  } finally {
    file.close();
  }
}

// 每个 Worker 只持有一个不可变索引。分片合并、并发共享与最后一名读者取消均交给绑定。
const send = (message: Reply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });
self.onmessage = async ({ data }: MessageEvent<Command>) => {
  const { id } = data;
  if ('finish' in data) {
    batches.delete(data.finish);
    return;
  }
  if ('cancel' in data) return pending.get(id)?.abort();
  if ('sync' in data) return send({ id, sync: data.sync });
  const controller = new AbortController();
  pending.set(id, controller);
  if (data.observe) observers.add(id);
  try {
    const value =
      'open' in data
        ? await inspect(data.open, { signal: controller.signal, operationId: String(id) })
        : 'plan' in data
          ? plan(data.plan)
          : await read(data.read, controller.signal, id, data.batch);
    if (data.observe) feedback.finish(id, false);
    send({ id, value }, value instanceof Uint8Array ? [value.buffer] : []);
  } catch (error) {
    if (data.observe)
      feedback?.finish(id, controller.signal.aborted, error instanceof ManifestError ? error : undefined);
    // RMAN 自身损坏与读取元数据分片时的解压失败可能同为 decompress。
    // 只有前者属于输入错误，后者应允许重试。
    const invalid =
      'open' in data &&
      (!(error instanceof ManifestError) ||
        (!manifest && error.code !== 'wasm_unavailable' && error.code !== 'abi_mismatch'));
    const detail = error instanceof ManifestError ? { readCode: error.code, attempts: error.attempt } : undefined;
    send({ id, error: invalid ? 'invalid' : 'unavailable', detail });
  } finally {
    pending.delete(id);
    observers.delete(id);
  }
};
