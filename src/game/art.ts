import type { CoverQuery, SkinArt, TrackScope } from '../../contract/v1';
import { UnverifiedAsset, type Archives } from './archives';
import type { Catalog, Target } from './catalog';

const prefix = 'plugins/rcp-be-lol-game-data/global/default/';
const limit = 4 * 1024 ** 2;
const signatures = { jpg: [0xff, 0xd8, 0xff], png: [137, 80, 78, 71, 13, 10, 26, 10] };
const fields = { centered: 'splashPath', loading: 'loadScreenPath', tile: 'tilePath' } as const;
const empty = new Uint8Array();

function validImage(bytes: Uint8Array, format: 'jpg' | 'png') {
  if (!signatures[format].every((b, i) => bytes[i] === b)) return false;
  if (format === 'jpg') return bytes.length > 4 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  // 进入缓存前排除头尾截断和空尺寸。完整图像的解码仍由展示端执行。
  if (bytes.length < 45) return false;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return (
    data.getUint32(8) === 13 &&
    data.getUint32(12) === 0x49484452 &&
    data.getUint32(16) > 0 &&
    data.getUint32(20) > 0 &&
    data.getUint32(bytes.length - 12) === 0 &&
    data.getUint32(bytes.length - 8) === 0x49454e44 &&
    data.getUint32(bytes.length - 4) === 0xae426082
  );
}

function localFailure(): never {
  const error = '无法读取图片来源。';
  throw Object.assign(new Error(error), { error_code: 'unavailable', error, local: true });
}

export function imageFailure(cause?: unknown): never {
  if (cause instanceof Error && (cause.name === 'AbortError' || 'error_code' in cause)) throw cause;
  if (
    cause instanceof DOMException &&
    ['NotAllowedError', 'NotFoundError', 'NotReadableError'].includes(cause.name)
  )
    localFailure();
  const error = '图片内容与声明不符。';
  throw Object.assign(new Error(error), { error_code: 'image_invalid', error });
}

function reference(path?: string) {
  if (typeof path !== 'string') return;
  const match = /^\/?lol-game-data\/assets\/(.+)$/.exec(path);
  if (!match || /[\\?#]|(?:^|\/)\.{1,2}(?:\/|$)/.test(match[1])) return;
  const lower = path.toLowerCase();
  const extension = lower.endsWith('.png') ? 'png' : lower.endsWith('.jpg') ? 'jpg' : undefined;
  if (extension) return { key: prefix + match[1], extension } as const;
}

// 列装备时只查已打开的 LCU 目录。实际取图时仍由 readImage 核对来源和 PNG 文件头。
export function hasPng(group: Archives, path: string) {
  const ref = reference(path);
  if (ref?.extension !== 'png') return false;
  try {
    const { entry } = group.unique(ref.key);
    return entry.size <= limit;
  } catch {
    return false;
  }
}

export async function readImage(
  catalog: Catalog,
  path: string | undefined,
  format: 'png' | 'jpg' | 'either',
  signal?: AbortSignal,
  skinArt = false,
): Promise<Uint8Array | undefined> {
  const ref = reference(path);
  if (!ref || (format !== 'either' && format !== ref.extension)) return;
  const group = await catalog.packages('default', signal);
  const hits = group.find(ref.key);
  if (!skinArt && hits.length > 1) throw new UnverifiedAsset('图片来源不唯一。');
  let image: Uint8Array | undefined;
  for (const hit of hits) {
    const { entry, name } = hit;
    // 超过单图读取上限时沿用无可用图，允许工作台改用另一规格。
    if (entry.size > limit) throw new UnverifiedAsset('图片长度超出读取范围。');
    if (!entry.size) imageFailure();
    try {
      await catalog.verify(name);
    } catch (error) {
      signal?.throwIfAborted();
      if (catalog.remote) throw error;
      localFailure();
    }
    const bytes = await group.asset(hit, signal);
    if (bytes.length !== entry.size || !validImage(bytes, ref.extension)) imageFailure();
    // 同一路径的原画可能收录在多个包内。只有完整内容一致时才使用。
    if (image && (bytes.length !== image.length || image.some((b, i) => b !== bytes[i])))
      throw new UnverifiedAsset('同路径原画内容不同。');
    image = bytes;
  }
  // 远端并发调用可能共享同一次条目读取。返回值仍由各自的调用方独占。
  return catalog.remote ? image?.slice() : image;
}

export async function portrait(
  catalog: Catalog,
  scope: TrackScope & { offline?: boolean; state?: 'default' | 'active' },
  signal: AbortSignal,
) {
  if (scope.offline) return empty;
  let target: Target;
  try {
    target = catalog.target(scope);
  } catch {
    return empty;
  }
  try {
    const { map, id } = target;
    if (!id) return empty;
    const state = scope.state ?? 'default';
    if (map && state !== 'default' && state !== 'active') return empty;
    const path = map
      ? (await catalog.mapAssets(id, signal))?.['game-select-icon-' + state]
      : 'lol-game-data/assets/v1/champion-icons/' + id + '.png';
    return (await readImage(catalog, path, 'png', signal)) ?? empty;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof UnverifiedAsset) return empty;
    imageFailure(error);
  }
}

async function heroArt(catalog: Catalog, target: Target, number: number, signal: AbortSignal, art?: SkinArt) {
  if (!target.id) return;
  const data = await catalog.artProfile(target.id, signal);
  if (!data) return;
  const skin = data.skins.get(number);
  if (!skin) return;
  const { row, parent } = skin;
  if (art === undefined) {
    if (parent !== undefined) return;
    return (
      (await readImage(catalog, row.uncenteredSplashPath, 'jpg', signal)) ??
      readImage(catalog, row.splashPath, 'jpg', signal)
    );
  }
  if (parent === undefined) return readImage(catalog, row[fields[art]], 'either', signal, true);
  if (!reference(row.chromaPath)) return;
  const image = await readImage(catalog, row.chromaPath, 'either', signal, true);
  // 只有经典炫彩明确声明的文件缺失，且英雄和炫彩都核实为同款时，才读普通炫彩。
  const { prime } = target;
  if (image || !prime || data.relatedPrimeItemId !== prime.id || !data.relatedPrimeContentId) return image;
  const ordinary = await catalog.artProfile(prime.id, signal);
  if (
    !ordinary ||
    ordinary.contentId !== data.relatedPrimeContentId ||
    !row.relatedPrimeItemId ||
    !row.relatedPrimeContentId
  )
    return;
  const linked = ordinary.skins.get(row.relatedPrimeItemId % 1000);
  if (
    linked?.parent === undefined ||
    linked.row.id !== row.relatedPrimeItemId ||
    linked.row.contentId !== row.relatedPrimeContentId
  )
    return;
  return readImage(catalog, linked.row.chromaPath, 'either', signal, true);
}

export async function cover(catalog: Catalog, scope: CoverQuery, signal: AbortSignal) {
  let target: Target;
  try {
    target = catalog.target(scope);
  } catch {
    return empty;
  }
  try {
    const { skin_ids: skins, skin_art: art } = scope;
    if (skins !== undefined && (!Array.isArray(skins) || skins.length > 1)) return empty;
    if ('offline' in scope && scope.offline) return empty;
    if (art !== undefined && (typeof art !== 'string' || !Object.hasOwn(fields, art) || skins?.length !== 1))
      return empty;
    if (target.map) {
      if (!target.id || art !== undefined) return empty;
      const assets = await catalog.mapAssets(target.id, signal);
      return (await readImage(catalog, assets?.['parties-background'], 'either', signal)) ?? empty;
    }
    return (await heroArt(catalog, target, skins?.[0] ?? 0, signal, art)) ?? empty;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof UnverifiedAsset) return empty;
    imageFailure(error);
  }
}
