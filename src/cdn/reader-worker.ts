import { Manifest, ManifestError, fetchBundles, type RangeFile, type Span } from 'riotmanifest';
import type { ManifestEntry } from '../../contract/v1';
import { fetchRiot, requestTimeout, type Failure, type Role } from './transport';

export type Open = { role: Role; raw: Uint8Array<ArrayBuffer>; expected?: string; bundles: string };
export type Read = { path: string; offset: bigint; length: number };
export type Prefetch = { path: string; ranges: Span[] };
export type Index = ManifestEntry & {
  builds: Record<string, string>;
  archives: { name: string; size: bigint }[];
};
export type Command = { id: number } & ({ open: Open } | { read: Read | Prefetch } | { cancel: true });
export type Reply = { id: number } & ({ value: Index | Uint8Array<ArrayBuffer> | undefined } | { error: Failure });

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
const pending = new Map<number, AbortController>();
const cacheBytes = 16 * 1024 ** 2;

// 从 PE 尾部按窗口查找版本。LCU 保留四段原文，只有 GAME 回退时合并构建号。
async function exeVersion(file: RangeFile, role: Role) {
  const decoder = new TextDecoder('utf-16le');
  const step = 1024n * 1024n;
  let overlap = '';
  for (let end = file.size; end > 0n;) {
    const start = end > step ? end - step : 0n;
    const bytes = await file.readAt(start, end - start);
    const text = decoder.decode(bytes.subarray(Number(start % 2n))) + overlap;
    for (const label of ['ProductVersion', 'FileVersion']) {
      for (let i = text.indexOf(label); i >= 0; i = text.indexOf(label, i + label.length)) {
        const match = /(\d+\.\d+\.\d+)\.(\d{1,4})(?!\d)/.exec(text.slice(i, i + 256));
        if (match) {
          const version = role === 'LCU' ? match[0] : match[1] + match[2].padStart(4, '0');
          return { version, builds: { code: match[0] } };
        }
      }
    }
    overlap = text.slice(0, 256);
    end = start;
  }
  throw new Error();
}

async function inspectVersion(role: Role): Promise<Pick<Index, 'version' | 'builds'>> {
  const info = role === 'LCU' ? manifest.find(client) : (manifest.find(metadata) ?? manifest.find(executable));
  if (!info || info.link || !info.size || !info.chunkCount) throw new Error();
  const file = manifest.openFile(info.name);
  try {
    if (info.name !== metadata) return await exeVersion(file, role);
    if (file.size > 65536n) throw new Error();
    const bytes = await file.readAt(0n, file.size);
    const content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.version;
    if (typeof content !== 'string' || !/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(content)) throw new Error();
    return { version: content.split('+')[0], builds: { content } };
  } finally {
    file.close();
  }
}

async function inspect({ raw, expected, bundles, role }: Open): Promise<Index> {
  manifest = await Manifest.open(raw, {
    expectedId: expected ? BigInt('0x' + expected) : undefined,
    // Riot 跨域响应可能隐藏 Content-Range。仍要求 206、可见范围、长度和分片内容全部匹配。
    source: fetchBundles(bundles, { rangeCheck: 'content', fetch: fetchRiot }),
    cacheBytes,
    // GAME 的皮肤声明多为分散的小分片。限制在途请求，解压后的缓存预算仍按索引独立计算。
    concurrency: role === 'GAME' ? 12 : 6,
    // 客户端版本分片可能在收到 206 后仍需十几秒才读完。保留调用方的即时取消。
    timeoutMs: requestTimeout,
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
  return { manifest_id, archives, ...(await inspectVersion(role)) };
}

async function read(request: Read | Prefetch, signal: AbortSignal) {
  const file = manifest.openFile(request.path);
  try {
    if ('ranges' in request) {
      // 只为本次明确要读的小条目合并连续区间，避免一批声明挤掉大部分试听缓存。
      const { ranges } = request;
      const budget = BigInt(cacheBytes / 4);
      if (ranges.reduce((sum, r) => sum + r.length, 0n) > budget) return;
      let expanded = 0n;
      for (const { chunks } of file.plan(ranges).transfers) {
        for (const chunk of chunks) expanded += chunk.size;
      }
      if (expanded <= budget) await file.prefetch(ranges, { signal });
      return;
    }
    return await file.readAt(request.offset, BigInt(request.length), { signal });
  } finally {
    file.close();
  }
}

// 每个 Worker 只持有一个不可变索引。分片合并、并发共享与最后一名读者取消均交给绑定。
const send = (message: Reply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });
self.onmessage = async ({ data }: MessageEvent<Command>) => {
  const { id } = data;
  if ('cancel' in data) return pending.get(id)?.abort();
  const controller = new AbortController();
  pending.set(id, controller);
  try {
    if ('open' in data) send({ id, value: await inspect(data.open) });
    else {
      const value = await read(data.read, controller.signal);
      send({ id, value }, value ? [value.buffer] : []);
    }
  } catch (error) {
    // RMAN 自身损坏与读取元数据分片时的解压失败可能同为 decompress。
    // 只有前者属于输入错误，后者应允许重试。
    const invalid =
      'open' in data &&
      (!(error instanceof ManifestError) ||
        (!manifest && error.code !== 'wasm_unavailable' && error.code !== 'abi_mismatch'));
    send({ id, error: invalid ? 'invalid' : 'unavailable' });
  } finally {
    pending.delete(id);
  }
};
