import type { CallContext, ManifestPair, ManifestVersions } from '../../contract/v1';
import { ReadCache } from '../reads';

// 供旧工作台和首次更新失败时使用。握手不访问版本服务。
const pairs: ManifestPair[] = [
  {
    game: { version: '16.24.8469498', manifest_id: '71598DE0893FA296' },
    lcu: { version: '16.24.848.5056', manifest_id: '02E01938AE89B069' },
  },
  {
    game: { version: '10.11.3233164', manifest_id: '0B0F3C271A92C902' },
    lcu: { version: '10.11.322.2991', manifest_id: 'B7BB62282C6C68D2' },
  },
];

export const candidates = { manifests: pairs.map(({ game }) => game), pairs, versions: true as const };

type Version = ManifestVersions['pairs'][number];
type Table = { pairs: Version[]; etag: string | null };
const limit = 256 * 1024;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9A-F]{16}$/.test(id);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 版本表只提供候选。完整版本、清单角色和配音仍由实际检测核实。
function parse(data: unknown): Version[] {
  if (!record(data) || Object.keys(data).length !== 2 || !Array.isArray(data.live)) throw new Error();
  const seen = new Set<string>();
  const result: Version[] = [];
  let previous = [-1, -1];
  function append(row: unknown, channel: Version['channel']) {
    if (!record(row) || Object.keys(row).length !== 3) throw new Error();
    const { patch, gameId, lcuId } = row;
    if (typeof patch !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(patch)) throw new Error();
    if (!validId(gameId) || !validId(lcuId) || gameId === lcuId) throw new Error();
    const key = gameId + ':' + lcuId;
    if (seen.has(key)) throw new Error();
    seen.add(key);
    const [major, minor] = patch.split('.').map(Number);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) throw new Error();
    if (channel === 'live') {
      if (major < previous[0] || (major === previous[0] && minor <= previous[1])) throw new Error();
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

async function refresh(signal: AbortSignal, last?: Table): Promise<Table> {
  const response = await fetch('/audio-data/v1/versions.json', {
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-cache',
    headers: last?.etag ? { 'If-None-Match': last.etag } : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (response.status === 304 && last?.etag) return last;
  if (response.status !== 200 || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.byteLength;
    if (size > limit) throw new Error();
    text += decoder.decode(bytes, { stream: true });
  }
  return { pairs: parse(JSON.parse(text + decoder.decode())), etag: response.headers.get('ETag') };
}

export class VersionList {
  // 同一次展开只共享在途请求。再次展开时始终向服务复核上一张有效表。
  private readonly pending = new ReadCache<string, Table>(0);
  private last?: Table;

  async read({ signal, language }: CallContext): Promise<ManifestVersions> {
    try {
      const table = await this.pending.get('versions', signal, async (shared) => {
        const next = await refresh(shared, this.last);
        shared.throwIfAborted();
        this.last = next;
        return next;
      });
      return { pairs: structuredClone(table.pairs) };
    } catch {
      signal.throwIfAborted();
      if (this.last) {
        const live = this.last.pairs.filter((pair) => pair.channel === 'live');
        return { pairs: structuredClone(live), stale: true };
      }
      const error = language === 'en' ? 'Could not update the version list.' : '无法更新游戏版本列表。';
      throw Object.assign(new Error(error), { error_code: 'unavailable', error });
    }
  }

  close() {
    this.pending.clear();
    this.last = undefined;
  }
}
