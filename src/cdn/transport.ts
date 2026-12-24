import type { Language, ManifestInput, ManifestPart } from '../../contract/v1';
import { fetchManifest, Interrupted, temporary } from './retry';
import { listener } from './feedback';
import { Transfer } from './transfer';

export const base = 'https://lol.secure.dyn.riotcdn.net/channels/public/';
const limit = 64 * 1024 ** 2;
const errors = {
  invalid: [
    '请核对清单、配音和 Riot Bundle 目录。',
    'Check the manifest, audio locale and Riot bundle directory.',
  ],
  expired: ['清单引用已失效，请重新检测。', 'This manifest has expired. Check it again.'],
  unavailable: [
    '无法读取 Riot CDN 数据，请检查网络后重试。',
    'Could not read Riot CDN data. Check your connection and retry.',
  ],
};
export type Failure = keyof typeof errors;
export type Role = 'GAME' | 'LCU';

export function failure(code: Failure, language: Language = 'zh', role?: Role) {
  const error = (role ? role + ' · ' : '') + errors[code][language === 'en' ? 1 : 0];
  return Object.assign(new Error(error), { error_code: code, error, role });
}

function bundleDirectory(value: string | undefined) {
  if (value === undefined) return base + 'bundles/';
  if (typeof value === 'string') {
    const match = /^https:\/\/(lol(?:\.secure)?\.dyn\.riotcdn\.net)(?::443)?(\/.*)$/i.exec(value);
    if (match && /^\/channels\/public\/bundles\/?$/.test(match[2]))
      return 'https://' + match[1].toLowerCase() + '/channels/public/bundles/';
  }
  throw failure('invalid');
}

function part(input: ManifestPart, role: Role) {
  const invalid = () => failure('invalid', 'zh', role);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1)
    throw invalid();
  if ('file' in input && Object.hasOwn(input, 'file')) {
    const file = input.file;
    // 文件可来自工作台 iframe。复制实际视图，避免转移调用方的缓冲或在异步检测期间被改写。
    if (
      'manifest_id' in input ||
      !ArrayBuffer.isView(file) ||
      Object.prototype.toString.call(file) !== '[object Uint8Array]' ||
      !file.byteLength ||
      file.byteLength > limit
    )
      throw invalid();
    return { file: new Uint8Array(file) };
  }
  if (!('manifest_id' in input) || !Object.hasOwn(input, 'manifest_id') || 'file' in input) throw invalid();
  const id = typeof input.manifest_id === 'string' && input.manifest_id.trim();
  if (!id || !/^[0-9A-Fa-f]{16}$/.test(id)) throw invalid();
  return { id: id.toUpperCase() };
}
export type Part = ReturnType<typeof part>;

export function validate(input: ManifestInput) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure('invalid');
  const { bundle_url, ...value } = input;
  const bundles = bundleDirectory(bundle_url);
  if (!('game' in value)) {
    if ('lcu' in value) throw failure('invalid', 'zh', 'GAME');
    return { bundles, game: part(value, 'GAME') };
  }
  if (Object.keys(value).some((key) => key !== 'game' && key !== 'lcu')) throw failure('invalid');
  const game = part(value.game, 'GAME');
  const lcu = part(value.lcu, 'LCU');
  if (game.id && game.id === lcu.id) throw failure('invalid', 'zh', 'LCU');
  return { bundles, game, lcu };
}

// 初始地址由本地白名单组装。浏览器无法在跟随跨域重定向前查看目标，直接拒绝。
export const fetchRiot: typeof fetch = (url, init) =>
  fetch(url, { ...init, credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer' });

export function downloadManifest(id: string, role: Role, signal: AbortSignal) {
  const notify = listener(signal)?.notify;
  return fetchManifest(
    (attempt, transfer) => requestManifest(id, attempt, transfer),
    signal,
    notify && ((attempt) => new Transfer(role, attempt, notify)),
  );
}

async function requestManifest(id: string, signal: AbortSignal, transfer?: Transfer) {
  const response = await fetchRiot(base + 'releases/' + id + '.manifest', { signal });
  transfer?.headers(response);
  const size = Number(response.headers.get('Content-Length'));
  if (response.status !== 200 || size > limit) {
    void response.body?.cancel().catch(() => {});
    if (temporary(response.status)) throw new Interrupted('http_status', response.headers.get('Retry-After'));
    throw failure(response.status === 404 || response.status === 410 || size > limit ? 'invalid' : 'unavailable');
  }
  if (!response.body) throw new Interrupted('short_read');
  // 即使 Content-Length 被隐藏或正文经传输解压，也限制实际收到的清单。
  // 长度吻合时直接填充可转移缓冲，避免 GAME 清单在主线程上保留两份完整副本。
  let buffer = Number.isSafeInteger(size) && size > 0 ? new Uint8Array(size) : undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const part of response.body) {
    transfer?.receive(part.byteLength);
    if (length + part.byteLength > limit) throw failure('invalid');
    if (buffer && length + part.byteLength > buffer.length) {
      chunks.push(buffer.subarray(0, length));
      buffer = undefined;
    }
    if (buffer) buffer.set(part, length);
    else chunks.push(part);
    length += part.byteLength;
  }
  if (!length || (length < size && !response.headers.has('Content-Encoding'))) throw new Interrupted('short_read');
  if (buffer) return buffer.length === length ? buffer : buffer.slice(0, length);
  const raw = new Uint8Array(length);
  let offset = 0;
  for (const part of chunks) {
    raw.set(part, offset);
    offset += part.byteLength;
  }
  return raw;
}
