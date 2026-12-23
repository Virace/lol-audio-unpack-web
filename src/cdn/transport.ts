import type { Language, ManifestInput } from '../../contract/v1';

const base = 'https://lol.secure.dyn.riotcdn.net/channels/public/';
const limit = 64 * 1024 ** 2;
const errors = {
  invalid: [
    '请核对 GAME 清单、配音和 Riot Bundle 目录。',
    'Check the GAME manifest, audio locale and Riot bundle directory.',
  ],
  expired: ['清单引用已失效，请重新检测。', 'This manifest has expired. Check it again.'],
  unavailable: [
    '无法读取 Riot CDN 数据，请检查网络后重试。',
    'Could not read Riot CDN data. Check your connection and retry.',
  ],
};
export type Failure = keyof typeof errors;

export function failure(code: Failure, language: Language = 'zh') {
  const error = errors[code][language === 'en' ? 1 : 0];
  return Object.assign(new Error(error), { error_code: code, error });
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

export function validate(input: ManifestInput) {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.keys(input).some((k) => !['manifest_id', 'file', 'bundle_url'].includes(k))
  )
    throw failure('invalid');
  const bundles = bundleDirectory(input.bundle_url);
  if ('file' in input) {
    const file = input.file;
    // 文件可来自工作台 iframe。复制实际视图，避免转移调用方的缓冲或在异步检测期间被改写。
    if (
      'manifest_id' in input ||
      !ArrayBuffer.isView(file) ||
      Object.prototype.toString.call(file) !== '[object Uint8Array]' ||
      !file.byteLength ||
      file.byteLength > limit
    )
      throw failure('invalid');
    return { bundles, file: new Uint8Array(file) };
  }
  const id = typeof input.manifest_id === 'string' && input.manifest_id.trim();
  if (!id || !/^[0-9A-Fa-f]{16}$/.test(id)) throw failure('invalid');
  return { bundles, id: id.toUpperCase() };
}

// 初始地址由本地白名单组装。浏览器无法在跟随跨域重定向前查看目标，直接拒绝。
export const fetchRiot: typeof fetch = (url, init) =>
  fetch(url, { ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });

export async function downloadManifest(id: string, signal: AbortSignal) {
  const response = await fetchRiot(base + 'releases/' + id + '.manifest', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  });
  const size = Number(response.headers.get('Content-Length'));
  if (response.status !== 200 || !response.body || size > limit) {
    void response.body?.cancel().catch(() => {});
    throw failure(response.status === 404 || response.status === 410 || size > limit ? 'invalid' : 'unavailable');
  }
  // 即使 Content-Length 被隐藏或正文经传输解压，也限制实际收到的清单。
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const part of response.body) {
    length += part.byteLength;
    if (length > limit) throw failure('invalid');
    chunks.push(part);
  }
  if (!length) throw failure('invalid');
  const raw = new Uint8Array(length);
  let offset = 0;
  for (const part of chunks) {
    raw.set(part, offset);
    offset += part.byteLength;
  }
  return raw;
}
