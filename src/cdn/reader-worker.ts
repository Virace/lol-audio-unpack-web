import { Manifest, ManifestError, fetchBundles, type RangeFile } from 'riotmanifest';
import type { ManifestEntry } from '../../contract/v1';
import { fetchRiot, type Failure } from './transport';

export type Open = { raw: Uint8Array<ArrayBuffer>; expected?: string; bundles: string };
export type Read = { path: string; offset: bigint; length: number };
export type Index = ManifestEntry & {
  builds: Record<string, string>;
  archives: { name: string; size: bigint }[];
};
export type Command = { id: number } & ({ open: Open } | { read: Read } | { cancel: true });
export type Reply = { id: number } & ({ value: Index | Uint8Array<ArrayBuffer> } | { error: Failure });

const wad =
  /^(DATA\/FINAL\/(?:Champions\/[a-zA-Z0-9]+|Maps\/Shipping\/(?:Common|Map[1-9]\d*)))(?:\.([a-z]{2}_[A-Z]{2}))?\.wad\.client$/;
const metadata = 'content-metadata.json';
const executable = 'League of Legends.exe';
let manifest: Manifest;
const pending = new Map<number, AbortController>();

// 与本机读取器一致，仅在清单没有 content-metadata.json 时从 PE 尾部按窗口查找版本。
async function exeVersion(file: RangeFile) {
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
        if (match) return { version: match[1] + match[2].padStart(4, '0'), builds: { code: match[0] } };
      }
    }
    overlap = text.slice(0, 256);
    end = start;
  }
  throw new Error();
}

async function gameVersion(): Promise<Pick<Index, 'version' | 'builds'>> {
  const info = manifest.find(metadata) ?? manifest.find(executable);
  if (!info || info.link || !info.size || !info.chunkCount) throw new Error();
  const file = manifest.openFile(info.name);
  try {
    if (info.name === executable) return await exeVersion(file);
    if (file.size > 65536n) throw new Error();
    const bytes = await file.readAt(0n, file.size);
    const content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.version;
    if (typeof content !== 'string' || !/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(content)) throw new Error();
    return { version: content.split('+')[0], builds: { content } };
  } finally {
    file.close();
  }
}

async function inspect({ raw, expected, bundles }: Open): Promise<Index> {
  manifest = await Manifest.open(raw, {
    expectedId: expected ? BigInt('0x' + expected) : undefined,
    // Riot 跨域响应可能隐藏 Content-Range。仍要求 206、可见范围、长度和分片内容全部匹配。
    source: fetchBundles(bundles, { rangeCheck: 'content', fetch: fetchRiot }),
    cacheBytes: 16 * 1024 ** 2,
  });
  if (manifest.find('LeagueClient.exe') || manifest.find('Contents/LoL/LeagueClient.app/Contents/Info.plist'))
    throw new Error();
  const archives: Index['archives'] = [];
  const names = new Set<string>();
  const bases: string[] = [];
  for (const { name, size, link, chunkCount } of manifest.files()) {
    const match = wad.exec(name);
    if (!match || link || !size || !chunkCount || match[1].endsWith('/TFTChampion')) continue;
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error();
    names.add(key);
    if (match[2]) bases.push(match[1].toLowerCase() + '.wad.client');
    archives.push({ name, size });
  }
  if (!bases.some((base) => names.has(base))) throw new Error();
  const manifest_id = manifest.id.toString(16).toUpperCase().padStart(16, '0');
  return { manifest_id, archives, ...(await gameVersion()) };
}

async function read({ path, offset, length }: Read, signal: AbortSignal) {
  const file = manifest.openFile(path);
  try {
    return await file.readAt(offset, BigInt(length), { signal });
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
      send({ id, value }, [value.buffer]);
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
