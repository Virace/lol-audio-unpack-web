import type { Directory, Item, ItemDirectory, Localized, RawEvent } from '../../contract/v1';
import { cached, ReadCache, type Shared } from '../reads';
import { hasPng, imageFailure, readImage } from './art';
import { UnverifiedAsset } from './archives';
import type { Catalog } from './catalog';
import { matches, optional, unique } from './names';

type Row = {
  id: number;
  contentId?: string;
  name: string;
  iconPath: string;
  active: boolean;
  displayInItemSets: boolean;
};
type Equipment = Pick<Item, 'id' | 'name' | 'english' | 'active' | 'localized'> & { iconPath: string };

function sameItem(row: Row, other?: Row): other is Row {
  return matches(row, other) && other.iconPath === row.iconPath;
}

// 变体可能借用同名装备的图标。仅接受图标编号相符且名称唯一的装备集条目。
function indexNames(rows: Map<number, Row>, local: Map<number, Row>) {
  const names = new Map<string, number | null>();
  for (const [id, row] of rows) {
    const icon = row.iconPath?.split('/').pop();
    if (!row.displayInItemSets || icon?.split('_')[0] !== String(id)) continue;
    const key = row.name?.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (key) names.set(key, !names.has(key) && sameItem(row, local.get(id)) ? id : null);
  }
  return names;
}

function identify(name: string, names: Map<string, number | null>) {
  const subject = /^(?:play|stop)_(?:sfx|item)_(?:item)?([^_]+)_/.exec(name.toLowerCase())?.[1];
  if (!subject) return;
  if (/^[1-9][0-9]*$/.test(subject)) return { id: Number(subject), hint: false };
  const id = names.get(subject);
  if (id) return { id, hint: false };
  // 旧事件可能沿用本版已分配给另一件装备的编号。只按前缀找到的单列为线索。
  const prefix = /^([1-9][0-9]*)[a-z][a-z0-9]*$/.exec(subject);
  if (prefix) return { id: Number(prefix[1]), hint: true };
}

async function metadata(catalog: Catalog, signal: AbortSignal) {
  const tables = new Map<string, Map<number, Row>>();
  const locale = catalog.source.metadata_locale;
  const zh = catalog.nameLanguage('zh');
  const en = catalog.nameLanguage('en');
  if (locale) {
    await Promise.all(
      [...new Set([locale, 'default', zh, en])].map(async (language) => {
        if (!language) return;
        const rows = await catalog.metadata<Row[]>(language, 'items', signal).then(unique).catch(optional);
        if (rows) tables.set(language, rows);
      }),
    );
  }
  const local = (locale && tables.get(locale)) || new Map<number, Row>();
  const defaults = tables.get('default') ?? new Map<number, Row>();
  const names = indexNames(defaults, local);
  const records = new Map<number, Equipment>();
  for (const [id, row] of local) {
    const localized: Localized = {};
    for (const [lang, language] of [
      ['zh', zh],
      ['en', en],
    ] as const) {
      const other = language ? tables.get(language)?.get(id) : undefined;
      if (sameItem(row, other) && other.name?.trim()) localized[lang] = { name: other.name };
    }
    const original = defaults.get(id);
    records.set(id, {
      id,
      name: row.name,
      active: row.active,
      localized,
      english: sameItem(row, original) ? original.name : '',
      iconPath: row.iconPath,
    });
  }
  return { names, records, icons: new Set<number>(), images: new ReadCache<string, Uint8Array | undefined>(96) };
}

// 工作台在切换装备时重新取得目录凭据。只复用本来源的显示资料，位置与事件每次从当前目录统计。
type Metadata = Awaited<ReturnType<typeof metadata>>;
const cache = new WeakMap<Catalog, Shared<Metadata>>();

function png(catalog: Catalog, data: Metadata, path: string, signal: AbortSignal) {
  return data.images.get(
    path,
    signal,
    (shared) => readImage(catalog, path, 'png', shared),
    (image) => !!image && image.length <= 96 * 1024,
  );
}

export async function items(catalog: Catalog, directory: Directory, signal: AbortSignal): Promise<ItemDirectory> {
  if (!directory.events) throw new Error('请先读取装备事件。');
  const data = await cached(cache, catalog, signal, (shared) => metadata(catalog, shared));
  const { names, records, icons } = data;
  const warnings = [...(directory.warnings ?? [])];
  if (!records.size) warnings.push('未找到装备资料，已保留原始事件。');
  const result: ItemDirectory = {
    stamp: directory.stamp,
    items: [],
    hints: [],
    matched: 0,
    total: 0,
    warnings,
    warning_details: directory.warning_details,
  };
  const confirmed = new Map<number, RawEvent[]>();
  const hints = new Map<number, RawEvent[]>();
  for (const event of directory.events) {
    if (event.category !== 'ITEMS_Global' || !event.targets.length) continue;
    result.total++;
    const match = identify(event.name, names);
    if (!match || !records.has(match.id)) continue;
    const group = match.hint ? hints : confirmed;
    const events = group.get(match.id) ?? [];
    events.push(event);
    group.set(match.id, events);
    if (!match.hint) result.matched++;
  }
  const assets =
    catalog.remote && (confirmed.size || hints.size) ? await catalog.packages('default', signal) : undefined;
  for (const group of [confirmed, hints]) {
    const output = group === confirmed ? result.items : result.hints;
    for (const [id, events] of [...group].sort(([a], [b]) => a - b)) {
      const { iconPath, ...record } = records.get(id)!;
      if (assets) {
        if (hasPng(assets, iconPath)) icons.add(id);
      } else {
        try {
          if (await png(catalog, data, iconPath, signal)) icons.add(id);
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof UnverifiedAsset)) warnings.push('无法读取装备图标 · ' + id);
        }
      }
      const positions = new Set(events.flatMap((e) => e.targets.map((target) => JSON.stringify(target))));
      output.push({
        ...record,
        icon: icons.has(id),
        events: events.map((e) => e.name),
        positions: positions.size,
      });
    }
  }
  return result;
}

export async function itemIcon(catalog: Catalog, id: number, signal: AbortSignal): Promise<Uint8Array> {
  const task = cache.get(catalog);
  const data = task && (await task.readers.wait(signal, task.result));
  let image: Uint8Array | undefined;
  if (data?.icons.has(id)) {
    const path = data.records.get(id)!.iconPath;
    try {
      // 目录图标在列出装备后仍可能被撤权或替换。交给调用方之前重验文件。
      image = catalog.remote
        ? await png(catalog, data, path, signal)
        : await readImage(catalog, path, 'png', signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof UnverifiedAsset)) imageFailure(error);
    }
  }
  if (!image) throw Object.assign(new Error('未找到装备图标。'), { error_code: 'item_icon_missing' });
  return new Uint8Array(image);
}
