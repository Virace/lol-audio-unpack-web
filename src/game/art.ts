import type { CoverQuery, SkinArt, TrackScope } from '../../contract/v1';
import { cached, type Shared } from '../reads';
import type { Archives } from './archives';
import type { Catalog, Target } from './catalog';
import { indexDetails, type Data } from './names';

const prefix = 'plugins/rcp-be-lol-game-data/global/default/';
const limit = 4 * 1024 ** 2;
const signatures = { jpg: [0xff, 0xd8, 0xff], png: [137, 80, 78, 71, 13, 10, 26, 10] };
const fields = { centered: 'splashPath', loading: 'loadScreenPath', tile: 'tilePath' } as const;
const empty = new Uint8Array();
type Mode = { isDefault: boolean; assets?: Record<string, string> };
type Modes = Record<string, Mode[]>;
type Profile = Pick<Data, 'contentId' | 'relatedPrimeItemId' | 'relatedPrimeContentId'> &
  Pick<ReturnType<typeof indexDetails>, 'skins'>;

// 同一来源并行加载主图和预览时只解析一次默认资料。图片正文由工作台按需缓存。
const maps = new WeakMap<Catalog, Shared<Modes>>();
const heroes = new WeakMap<Catalog, Map<number, Shared<Profile>>>();

async function mapAssets(catalog: Catalog, id: number, signal: AbortSignal) {
  const modes = await cached(maps, catalog, signal, (shared) =>
    catalog.metadata<Modes>('default', 'map-assets/map-assets', shared),
  );
  const rows = modes[id]?.filter((row) => row?.isDefault === true);
  return rows?.length === 1 ? rows[0].assets : undefined;
}

function profile(catalog: Catalog, id: number, alias: string, signal: AbortSignal) {
  const cache = heroes.get(catalog) ?? new Map<number, Shared<Profile>>();
  heroes.set(catalog, cache);
  if (!cache.has(id) && cache.size >= 8) cache.delete(cache.keys().next().value!);
  return cached(cache, id, signal, async (shared) => {
    const data = await catalog.metadata<Data>('default', 'champions/' + id, shared);
    const { skins } = indexDetails(data, { ...data, id, alias });
    const { contentId, relatedPrimeItemId, relatedPrimeContentId } = data;
    return { skins, contentId, relatedPrimeItemId, relatedPrimeContentId };
  });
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
    return entry.size >= signatures.png.length && entry.size <= limit;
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
  const group = await catalog.packages('default');
  const hits = group.find(ref.key);
  if (!skinArt && hits.length > 1) throw new Error('图片来源不唯一。');
  let image: Uint8Array | undefined;
  for (const hit of hits) {
    const { entry, name } = hit;
    if (!entry.size || entry.size > limit) throw new Error('图片长度超出读取范围。');
    await catalog.verify(name);
    const bytes = await group.asset(hit, signal);
    if (bytes.length !== entry.size || !signatures[ref.extension].every((b, i) => bytes[i] === b))
      throw new Error('图片内容与声明不符。');
    // 同一路径的原画可能收录在多个包内。只有完整内容一致时才使用。
    if (image && (bytes.length !== image.length || image.some((b, i) => b !== bytes[i])))
      throw new Error('同路径原画内容不同。');
    image = bytes;
  }
  return image;
}

export async function portrait(
  catalog: Catalog,
  scope: TrackScope & { offline?: boolean; state?: 'default' | 'active' },
  signal: AbortSignal,
) {
  try {
    if (scope.offline) return empty;
    const { map, id } = catalog.target(scope);
    if (!id) return empty;
    const state = scope.state ?? 'default';
    if (map && state !== 'default' && state !== 'active') return empty;
    const path = map
      ? (await mapAssets(catalog, id, signal))?.['game-select-icon-' + state]
      : 'lol-game-data/assets/v1/champion-icons/' + id + '.png';
    return (await readImage(catalog, path, 'png', signal)) ?? empty;
  } catch {
    return empty;
  }
}

async function heroArt(catalog: Catalog, target: Target, number: number, signal: AbortSignal, art?: SkinArt) {
  if (!target.id) return;
  const data = await profile(catalog, target.id, target.alias, signal);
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
  const ordinary = await profile(catalog, prime.id, prime.alias, signal);
  if (ordinary.contentId !== data.relatedPrimeContentId || !row.relatedPrimeItemId || !row.relatedPrimeContentId)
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
  try {
    const { skin_ids: skins, skin_art: art } = scope;
    if (skins !== undefined && (!Array.isArray(skins) || skins.length > 1)) return empty;
    if ('offline' in scope && scope.offline) return empty;
    if (art !== undefined && (typeof art !== 'string' || !Object.hasOwn(fields, art) || skins?.length !== 1))
      return empty;
    const target = catalog.target(scope);
    if (target.map) {
      if (!target.id || art !== undefined) return empty;
      const assets = await mapAssets(catalog, target.id, signal);
      return (await readImage(catalog, assets?.['parties-background'], 'either', signal)) ?? empty;
    }
    return (await heroArt(catalog, target, skins?.[0] ?? 0, signal, art)) ?? empty;
  } catch {
    return empty;
  }
}
