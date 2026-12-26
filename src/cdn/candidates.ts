import type { CallContext, ManifestVersions } from '../../contract/v1';
import { ReadCache } from '../reads';
import { versionTable } from './storage';

type Version = ManifestVersions['pairs'][number];
type Table = { pairs: Version[]; text: string; etag: string | null };
const limit = 256 * 1024;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9A-F]{16}$/.test(id);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 版本表只提供候选。完整版本、清单角色和配音仍由实际检测核实。
function parse(data: unknown): Version[] {
  if (!record(data) || Object.keys(data).length !== 2 || !Array.isArray(data.live))
    throw new Error('版本表结构无效');
  const seen = new Set<string>();
  const result: Version[] = [];
  let previous = [-1, -1];
  function append(row: unknown, channel: Version['channel']) {
    if (!record(row) || Object.keys(row).length !== 3) throw new Error('版本记录结构无效');
    const { patch, gameId, lcuId } = row;
    if (typeof patch !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(patch)) throw new Error('补丁号无效');
    if (!validId(gameId) || !validId(lcuId) || gameId === lcuId) throw new Error('清单 ID 无效');
    const key = gameId + ':' + lcuId;
    if (seen.has(key)) throw new Error('清单组合重复');
    seen.add(key);
    const [major, minor] = patch.split('.').map(Number);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) throw new Error('补丁号超出范围');
    if (channel === 'live') {
      if (major < previous[0] || (major === previous[0] && minor <= previous[1]))
        throw new Error('正式服补丁号未严格递增');
      previous = [major, minor];
    }
    result.push({
      channel,
      game: { version: patch, manifest_id: gameId },
      lcu: { version: patch, manifest_id: lcuId },
    });
  }
  for (const row of data.live) append(row, 'live');
  if (data.pbe !== null) append(data.pbe, 'pbe');
  return result.reverse();
}

function decode(value: unknown): Table {
  if (!record(value) || typeof value.text !== 'string' || value.text.length > limit)
    throw new Error('版本表正文无效');
  const { text, etag } = value;
  if (etag !== null && (typeof etag !== 'string' || !/^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag)))
    throw new Error('版本表 ETag 无效');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('版本表 JSON 无效');
  }
  return { text, etag, pairs: parse(data) };
}

async function refresh(signal: AbortSignal, last?: Table): Promise<Table> {
  const response = await fetch('/audio-data/v1/versions.json', {
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    // 只使用和已校验正文一起保存的 ETag，避免 HTTP 缓存复用未通过校验的响应。
    cache: 'no-store',
    headers: last?.etag ? { 'If-None-Match': last.etag } : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (response.status === 304 && last?.etag) return last;
  if (response.status !== 200 || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error(response.status === 200 ? '版本表正文为空或过大' : '版本表 HTTP ' + response.status);
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.byteLength;
    if (size > limit) throw new Error('版本表超过 256 KiB');
    text += decoder.decode(bytes, { stream: true });
  }
  return decode({ text: text + decoder.decode(), etag: response.headers.get('ETag') });
}

export class VersionList {
  // 同一次展开只共享在途请求。再次展开时始终向服务复核上一张有效表。
  private readonly pending = new ReadCache<string, Version[]>(0);
  private unsaved?: Table;

  private async load(signal: AbortSignal) {
    let last = this.unsaved;
    if (!last) {
      try {
        const saved = await versionTable(signal);
        if (saved !== undefined) last = decode(saved);
      } catch (error) {
        signal.throwIfAborted();
        console.warn('无法读取版本表缓存', error);
      }
    }
    signal.throwIfAborted();
    let next: Table;
    try {
      next = await refresh(signal, last);
    } catch (error) {
      signal.throwIfAborted();
      console.warn('无法更新版本表', error);
      return last?.pairs.filter((pair) => pair.channel === 'live') ?? [];
    }
    signal.throwIfAborted();
    if (next !== last || this.unsaved) {
      try {
        await versionTable(signal, { text: next.text, etag: next.etag });
        signal.throwIfAborted();
        this.unsaved = undefined;
      } catch (error) {
        signal.throwIfAborted();
        console.warn('无法写入版本表缓存', error);
        this.unsaved = next;
      }
    }
    return next.pairs;
  }

  async read({ signal }: CallContext): Promise<ManifestVersions> {
    const pairs = await this.pending.get('versions', signal, (shared) => this.load(shared));
    return { pairs: structuredClone(pairs) };
  }

  close() {
    this.pending.clear();
    this.unsaved = undefined;
  }
}
