import type {
  DirectPreview,
  Filename,
  Localized,
  Position,
  RawEvent,
  RawTrack,
  Resources,
} from '../../contract/v1';
import { skinIds } from '../game/banks';
import type { Catalog } from '../game/catalog';
import { namingTag } from '../game/semantics';

const invalid = /[<>:"/\\|?*\x00-\x1f\ud800-\udfff]/gu;
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/i;
const reserved = (value: string) => device.test(value.split('.', 1)[0].trimEnd());

async function fingerprint(text: string, length: number) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes, 0, length / 2), (n) => n.toString(16).padStart(2, '0')).join('');
}

async function part(text: string, limit = 64) {
  let value = text.replace(invalid, '_').replace(/^[ .]+|[ .]+$/g, '');
  if (!value || reserved(value)) value = '_' + value;
  const chars = [...value];
  return chars.length <= limit ? value : chars.slice(0, limit - 9).join('') + '-' + (await fingerprint(value, 8));
}

function customName(text: string, resources: Resources, input: DirectPreview) {
  const value = text.replace(/\.(?:wem|ogg|wav)$/i, '');
  if (!value.trim() || /[ .]$/.test(value) || value.match(invalid) || reserved(value) || value.length > 251)
    throw Object.assign(
      new Error(resources.messages.export_filename_invalid?.[input.naming_language] ?? '请填写有效的单个文件名。'),
      { error_code: 'export_filename_invalid' },
    );
  return value;
}

const keyOf = (event: RawEvent) => JSON.stringify([event.name, event.category]);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const order = (a: RawEvent, b: RawEvent) => compare(a.name, b.name) || compare(a.category, b.category);

// 同一声明在不同位置必须进入同一目录。先按整组声明分配文件夹，再按本次所选位置取用。
const folders = new WeakMap<RawEvent[], Map<string, Promise<Map<string, string>>>>();

async function eventFolders(rows: RawEvent[], unlinked: string) {
  const names = new Map<string, string>();
  const used = new Set([unlinked.toLowerCase()]);
  for (const row of [...rows].sort(order)) {
    const key = keyOf(row);
    if (names.has(key)) continue;
    let folder = [...row.name.replace(invalid, '_')]
      .slice(0, 96)
      .join('')
      .replace(/[ .]+$/, '');
    if (!folder || reserved(folder)) folder = '_' + folder;
    if (folder !== row.name || used.has(folder.toLowerCase())) folder += '-' + (await fingerprint(key, 16));
    if (used.has(folder.toLowerCase())) throw new Error('事件目录重名 · ' + row.name);
    names.set(key, folder);
    used.add(folder.toLowerCase());
  }
  return names;
}

async function groups(events: RawEvent[], all: RawEvent[], unlinked: string) {
  if (!events.length) return [unlinked];
  const cache = folders.get(all) ?? new Map<string, Promise<Map<string, string>>>();
  if (!cache.has(unlinked)) cache.set(unlinked, eventFolders(all, unlinked));
  folders.set(all, cache);
  const names = await cache.get(unlinked)!;
  return [...new Set(events.map((row) => names.get(keyOf(row))!))];
}

type Label = (id: string) => string;

function description(track: RawTrack, event: RawEvent | undefined, label: Label) {
  if (track.title) return track.title;
  if (!event)
    return track.source
      .split('/')
      .at(-1)!
      .replace(/(?:_audio)?\.[^.]+$/, '');
  const tag = namingTag(event);
  const detail = event.detail;
  let action = label(tag);
  if (['Q', 'W', 'E', 'R'].includes(tag)) action = tag + ' ' + label('ability');
  else if (tag === 'P') action = label('passive');
  else if (tag === 'other') action = label(track.type === 'other' ? 'sound' : track.type);
  else if (detail && (tag === 'attack' || tag === 'interaction')) action = '';
  return [action, detail && label(detail), event.name].filter(Boolean).join(' · ');
}

async function automaticName(track: RawTrack, event: RawEvent | undefined, label: Label) {
  let stem = (await part(description(track, event, label), 80)) + ' - ' + track.id;
  if (track.multiple) {
    // 本机的同号后缀取自 WAD 文件名和内部路径，不包含浏览器根目录下的安装层级。
    const source = track.source.replace(/^.*\/(?=[^/]+\.wad\.client\/)/i, '');
    stem += '-' + (await fingerprint(source, 16));
  }
  return stem;
}

export async function filenames(
  client: Catalog,
  resources: Resources,
  input: DirectPreview & { prefix_lobby?: boolean },
  item: Position,
  track: RawTrack,
  events: RawEvent[],
  allEvents = events,
): Promise<Filename[]> {
  const { scope, preferred } = item;
  const label: Label = (id) => resources.labels[id]?.[input.naming_language] || id;
  const language = input.name_language ?? 'audio';
  const { locale, entries, name_locales } = client.source;
  let fallback = false;
  const title = (name: string, localized?: Localized) => {
    if (language === 'audio') {
      const source = name_locales?.source;
      if (source && source !== locale && !(source.startsWith('en_') && locale.startsWith('en_'))) fallback = true;
      return name;
    }
    const translation = localized?.[language]?.name;
    if (!translation) fallback = true;
    return translation || name;
  };
  const hero = () => {
    const entry = entries.find((e) => e.id === scope.champion)!;
    if (!entry.special) return title(entry.name, entry.localized);
    // 经典条目的原名带界面后缀，译名不带。两者均按本次通用标签语言补后缀。
    const base = entry.name.replace(/ · [^·]+$/, '');
    return title(base, entry.localized) + ' · ' + label('classic');
  };
  const parent: string[] = [];
  if (input.organized) {
    parent.push(await part(locale));
    if (scope.map !== undefined) {
      const entry = entries.find((e) => e.id === 'map:' + scope.map)!;
      const map = entry.localized ? entry.name : label('map_number') + ' ' + scope.map;
      parent.push(
        await part(label('map')),
        await part(scope.map ? title(map, entry.localized) : label('common_map')),
      );
    } else {
      const skins = track.skins ?? skinIds(scope.skin_ids);
      let skin = label('base_skin');
      if (track.lobby) skin = label('lobby');
      else if (skins.length > 1) skin = label('shared_audio');
      else if (skins[0]) {
        const details = await client.details(client.target(scope));
        const row = details.skins.find((s) => s.skin === skins[0])!;
        skin = title(row.name || label('skin') + ' ' + skins[0], row.localized);
      }
      parent.push(await part(hero()), await part(skin));
    }
    if (input.group_type) parent.push(track.type);
  }
  const rows = [...events].sort(order);
  const event = preferred ? rows.find((e) => e.name === preferred) : rows[0];
  if (preferred && !event) throw new Error('所选事件与媒体位置不符。');
  let stem: string;
  if (input.filename) {
    if (input.items.length !== 1) throw new Error('自定义文件名仅适用于单个位置。');
    stem = customName(input.filename, resources, input);
  } else if (track.lobby) {
    const prefix = !input.organized && input.prefix_lobby ? hero() + ' · ' : '';
    stem = await part(prefix + label(track.lobby));
  } else stem = await automaticName(track, event, label);
  const raw = track.lobby ? '.ogg' : '.wem';
  const suffixes = input.format === 'both' ? [raw, '.wav'] : [input.format === 'wav' ? '.wav' : raw];
  const subfolders =
    input.organized && input.group_event
      ? await groups(rows, allEvents, await part(label('unlinked_events')))
      : [''];
  return subfolders.flatMap((group) => {
    const folder = [...parent, group].filter(Boolean).join('/');
    return suffixes.map((suffix) => ({ folder, stem, suffix, ...(fallback && { name_fallback: true }) }));
  });
}
