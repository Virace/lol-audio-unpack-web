import type { Details, Entry, Language, Localized, NameLocales, Subject } from '../../contract/v1';
import { ReadCache } from '../reads';
import { UnverifiedAsset } from './archives';
import type { GameFiles } from './files';

type RecordId = { id: number; contentId?: string };
export type Hero = RecordId & { alias: string; name: string; description: string };
type MapName = RecordId & { name: string; mapStringId: string };
type Linked = RecordId & { relatedPrimeItemId?: number; relatedPrimeContentId?: string };
export type Skin = Linked & {
  name: string;
  chromas?: Skin[];
  questSkinInfo?: { tiers?: Skin[] } | null;
  skinLines?: { id: number }[];
  splashPath?: string;
  uncenteredSplashPath?: string;
  loadScreenPath?: string;
  tilePath?: string;
  chromaPath?: string;
};
type Spell = { spellKey: string; name: string; abilityIconPath?: string };
type Data = Hero & Linked & { skins: Skin[]; spells: Spell[]; passive?: Spell };
type Read = <T>(language: string, path: string, signal?: AbortSignal) => Promise<T>;
type Text = { name: string; title?: string };
type Indexed = ReturnType<typeof indexDetails>;
type Profile = { details: Details; lines: Map<number, number[]>; skins: Indexed['skins'] };
type Mode = { isDefault: boolean; gameModeName: string; assets?: Record<string, string> };
export type MapModes = Map<number, Pick<Mode, 'gameModeName' | 'assets'>>;
type Table = {
  language: string;
  heroes: Map<number, Hero>;
  classics: Hero[];
  ambiguous: Set<string>;
  maps: Map<number, MapName>;
  modes?: MapModes;
};
// 同一份通过校验的 CDN 清单可以切换配音。这里仅保留字段索引，不引用目录、工具或未完成的加载。
const tables = new WeakMap<GameFiles, Map<string, Table>>();

export function unique<T extends RecordId>(rows: T[]) {
  const result = new Map<number, T>();
  const seen = new Set<number>();
  for (const row of rows) {
    if (!Number.isInteger(row?.id)) continue;
    if (seen.has(row.id)) result.delete(row.id);
    else result.set(row.id, row);
    seen.add(row.id);
  }
  return result;
}

export function matches<T extends RecordId>(a: RecordId, b: T | undefined): b is T {
  return (
    !!b &&
    a.id === b.id &&
    (!a.contentId || !b.contentId || a.contentId.toLowerCase() === b.contentId.toLowerCase())
  );
}

function heroName(hero: Hero, language: string): Text {
  const { name, description } = hero;
  return language === 'zh_CN' && description ? { name: description, title: name } : { name, title: description };
}

function indexDetails(data: Data, hero: Hero) {
  if (!matches(hero, data) || data.alias.toLowerCase() !== hero.alias.toLowerCase())
    throw new UnverifiedAsset('皮肤详情和英雄名单不一致。');
  type Kind = 'main' | 'chroma' | 'tier';
  const skins = new Map<number, { row: Skin; kind: Kind; parent?: number }>();
  function add(row: Skin, kind: Kind, parent?: number) {
    const number = row.id - hero.id * 1000;
    if (!Number.isInteger(row.id) || number < 0 || number > 999 || skins.has(number))
      throw new Error('无法核实皮肤编号 · ' + row.id);
    skins.set(number, { row, kind, parent });
    return number;
  }
  for (const row of data.skins) {
    const parent = add(row, 'main');
    for (const chroma of row.chromas ?? []) add(chroma, 'chroma', parent);
    for (const [index, tier] of (row.questSkinInfo?.tiers ?? []).entries()) {
      // 首阶段可以复用主款编号。保留主款的内容 ID 和关联资料，其他重号仍按冲突处理。
      if (index === 0 && matches(row, tier)) continue;
      add(tier, 'tier', parent);
    }
  }
  if (skins.get(0)?.parent !== undefined || !skins.has(0)) throw new Error('未找到原皮肤 · ' + hero.alias);
  const spells = new Map<string, Spell>();
  const seen = new Set<string>();
  for (const spell of data.spells ?? []) {
    const key = spell?.spellKey?.toUpperCase();
    if (!key) continue;
    if (seen.has(key)) spells.delete(key);
    else if (spell.name) spells.set(key, spell);
    seen.add(key);
  }
  if (data.passive?.name) spells.set('P', data.passive);
  const { alias, contentId, relatedPrimeItemId, relatedPrimeContentId } = data;
  return { skins, spells, alias, contentId, relatedPrimeItemId, relatedPrimeContentId };
}

// 可选资料不存在时保留原文。远端区间读取失败时不能把临时故障缓存成缺少译名。
export function optional(error: unknown) {
  if (error instanceof Error && (error.name === 'AbortError' || 'error_code' in error)) throw error;
  return undefined;
}

export async function mapModes(read: Read, language: string, signal?: AbortSignal) {
  const groups = await read<Record<string, Mode[]>>(language, 'map-assets/map-assets', signal);
  const modes: MapModes = new Map();
  for (const [id, rows] of Object.entries(groups)) {
    if (!Array.isArray(rows) || String(Number(id)) !== id) continue;
    const choices = rows.filter((row) => row?.isDefault === true);
    if (choices.length !== 1) continue;
    const { gameModeName, assets } = choices[0];
    modes.set(Number(id), { gameModeName, assets: language === 'default' ? assets : undefined });
  }
  return modes;
}

async function table(read: Read, language: string, signal?: AbortSignal): Promise<Table> {
  const [rows, maps, modes] = await Promise.all([
    read<Hero[]>(language, 'champion-summary', signal),
    read<MapName[]>(language, 'maps', signal).then(unique).catch(optional),
    mapModes(read, language, signal).catch(optional),
  ]);
  // 保留重号的经典候选供查询报告缺项，不能在去重时把歧义变成无候选。
  const aliases = new Set<string>();
  const ambiguous = new Set<string>();
  const classics: Hero[] = [];
  for (const row of rows) {
    if (!(row?.id > 0) || typeof row.alias !== 'string') continue;
    const alias = row.alias.toLowerCase();
    if (aliases.has(alias)) ambiguous.add(alias);
    aliases.add(alias);
    if (/^jade_[a-z0-9]+$/.test(alias)) classics.push(row);
  }
  return { language, heroes: unique(rows), classics, ambiguous, maps: maps ?? new Map(), modes };
}

const locale = (language: string) => (language === 'default' ? 'en_US' : language);

/** 每次打开来源重建。只用本次安装中核实过的对应记录补译名，原始语言决定对象身份。 */
export class Names {
  private translations = new Map<Language, Table>();
  private profiles = new ReadCache<number, Profile>(16);
  private indexed = new ReadCache<string, Indexed>(48);
  private lines = new ReadCache<string, Map<number, Text>>(3);
  private numbers = new Map<number, number[]>();

  private constructor(
    private read: Read,
    readonly source: Table,
    private remote: boolean,
  ) {}

  static async open(
    read: Read,
    language: string,
    hasSummary: (language: string) => Promise<boolean>,
    files: GameFiles,
    signal?: AbortSignal,
  ) {
    const saved = files.remote ? tables.get(files) : undefined;
    // 独立的语言包同时开目录。缺少主名单时仍可退回文件名，译名不决定目标身份。
    const load = async (name: string) =>
      saved?.get(name) ?? ((await hasSummary(name)) ? table(read, name, signal) : undefined);
    const primary = load(language).then((source) => source && new Names(read, source, files.remote));
    const translate = async (options: string[]) => {
      for (const option of options) {
        const [names, extra] = await Promise.all([
          primary,
          option !== language
            ? load(option).catch(async (error) => {
                if (await primary) return optional(error);
                signal?.throwIfAborted();
              })
            : undefined,
        ]);
        if (!names) return;
        const other = option === language ? names.source : extra;
        if (!other || ![...names.source.heroes.values()].some((h) => h.id > 0 && names.translation(h, other)))
          continue;
        return other;
      }
    };
    const [names, zh, en] = await Promise.all([
      primary,
      translate(['zh_CN']),
      translate(language.startsWith('en_') ? [language] : ['default', 'en_US']),
    ]);
    if (!names) return;
    if (zh) names.translations.set('zh', zh);
    if (en) names.translations.set('en', en);
    return names;
  }

  remember(files: GameFiles) {
    if (!files.remote) return;
    const saved = tables.get(files) ?? new Map<string, Table>();
    for (const entry of [this.source, ...this.translations.values()]) {
      saved.delete(entry.language);
      saved.set(entry.language, entry);
    }
    while (saved.size > 3) saved.delete(saved.keys().next().value!);
    tables.set(files, saved);
  }

  get defaultMaps() {
    if (!this.remote) return;
    const english = this.source.language === 'default' ? this.source : this.translations.get('en');
    if (english?.language === 'default') return english.modes;
  }

  locales() {
    const languages: NameLocales = { source: locale(this.source.language) };
    for (const [lang, table] of this.translations) languages[lang] = locale(table.language);
    return languages;
  }

  language(lang: Language) {
    return this.translations.get(lang)?.language;
  }

  // 同一份 default 详情可同时供英文名称和原画使用。各语言单独核对来源英雄和皮肤编号。
  index(language: string, id: number, signal?: AbortSignal, art = false) {
    const hero = this.source.heroes.get(id);
    if (!hero) throw new Error('无法核实英雄资料。');
    const load = async (shared?: AbortSignal) => {
      const data = await this.read<Data>(language, 'champions/' + id, shared);
      return indexDetails(data, hero);
    };
    if (!this.remote && !art) return load(signal);
    return this.indexed.get(
      language + '/' + id,
      signal,
      load,
      (data) =>
        language !== this.source.language || !this.source.classics.includes(hero) || !!this.matchPrime(hero, data),
    );
  }

  close() {
    this.profiles.clear();
    this.indexed.clear();
    this.lines.clear();
    this.numbers.clear();
    this.translations.clear();
  }

  private matchPrime(hero: Hero, data: Indexed) {
    if (!hero.contentId || hero.contentId !== data.contentId || data.alias !== hero.alias) return;
    if (data.relatedPrimeItemId === undefined) return;
    const prime = this.source.heroes.get(data.relatedPrimeItemId);
    if (!prime?.contentId || prime.contentId !== data.relatedPrimeContentId) return;
    if (this.source.ambiguous.has(prime.alias.toLowerCase())) return;
    return prime;
  }

  async prime(hero: Hero, signal?: AbortSignal) {
    if (this.source.heroes.get(hero.id) !== hero || this.source.ambiguous.has(hero.alias.toLowerCase())) return;
    const data = await this.index(this.source.language, hero.id, signal);
    const prime = this.matchPrime(hero, data);
    if (!prime) return;
    this.numbers.set(hero.id, [...data.skins.keys()]);
    return prime;
  }

  // 跨对象定位只需序号。避免为全名单加载两套译名、技能及皮肤原画资料。
  async skinNumbers(id: number, signal?: AbortSignal) {
    let numbers = this.numbers.get(id);
    if (!numbers) {
      const data = await this.index(this.source.language, id, signal);
      numbers = [...data.skins.keys()];
      this.numbers.set(id, numbers);
    }
    return numbers;
  }

  private translation(hero: Hero, table: Table) {
    const other = table.heroes.get(hero.id);
    if (matches(hero, other) && hero.alias === other.alias) return heroName(other, table.language);
  }

  champion(hero: Hero): Entry {
    const localized: Localized = {};
    for (const [lang, table] of this.translations) {
      const text = this.translation(hero, table);
      if (text?.name) localized[lang] = text;
    }
    return {
      group: 'champion',
      id: hero.alias,
      number: hero.id,
      ...heroName(hero, this.source.language),
      localized,
    };
  }

  map(number: number): Entry {
    const row = this.source.maps.get(number);
    const entry: Entry = {
      group: 'map',
      id: 'map:' + number,
      number,
      name: number ? row?.name || '地图 ' + number : '公共资源',
    };
    if (!number || !row) return entry;
    const title = this.source.modes?.get(number)?.gameModeName;
    if (title && title !== entry.name) entry.title = title;
    entry.localized = {};
    for (const [lang, table] of this.translations) {
      const other = table.maps.get(number);
      if (!matches(row, other) || row.mapStringId !== other.mapStringId || !other.name) continue;
      const mode = table.modes?.get(number)?.gameModeName;
      entry.localized[lang] = { name: other.name, ...(mode && mode !== other.name && { title: mode }) };
    }
    return entry;
  }

  private async profile(hero: Hero, signal: AbortSignal): Promise<Profile> {
    const load = (t: Table) => this.index(t.language, hero.id, signal);
    const primary = load(this.source);
    const translations = [...this.translations].filter(([, table]) => this.translation(hero, table));
    const [main, ...extras] = await Promise.all([
      primary,
      ...translations.map(([, table]) => (table === this.source ? primary : load(table).catch(optional))),
    ] as const);
    const skins: Details['skins'] = [];
    const abilities: Record<string, string> = {};
    const ability_names: Localized<Record<string, string>> = {};
    const lines = new Map<number, number[]>();
    for (const [skin, { row, parent }] of main.skins) {
      skins.push({
        skin,
        id: row.id,
        name: row.name,
        parent: skin ? hero.id * 1000 + (parent ?? 0) : null,
        localized: {},
      });
      if (Array.isArray(row.skinLines))
        lines.set(skin, row.skinLines.map((line) => line?.id).filter(Number.isInteger));
    }
    for (const [key, spell] of main.spells) abilities[key] = spell.name;
    for (const [i, [lang]] of translations.entries()) {
      const data = extras[i];
      if (!data) continue;
      const labels: Record<string, string> = {};
      for (const [key, spell] of data.spells) {
        const base = main.spells.get(key);
        if (base && base.abilityIconPath === spell.abilityIconPath) labels[key] = spell.name;
      }
      ability_names[lang] = labels;
      for (const skin of skins) {
        const original = main.skins.get(skin.skin)!;
        const other = data.skins.get(skin.skin);
        if (
          other &&
          other.kind === original.kind &&
          other.parent === original.parent &&
          matches(original.row, other.row) &&
          other.row.name
        )
          skin.localized![lang] = { name: other.row.name };
      }
    }
    skins.sort((a, b) => a.skin - b.skin);
    this.numbers.set(
      hero.id,
      skins.map((s) => s.skin),
    );
    return { details: { skins, abilities, ability_names }, lines, skins: main.skins };
  }

  details(id: number, signal?: AbortSignal) {
    return this.profiles.get(id, signal, (shared) => this.profile(this.source.heroes.get(id)!, shared));
  }

  private async series(table: Table, ids: number[], signal?: AbortSignal) {
    if (!ids.length) return [];
    const lines = await this.lines.get(table.language, signal, async (shared) => {
      const rows = await this.read<(Text & RecordId)[]>(table.language, 'skinlines', shared).catch(optional);
      return unique(rows ?? []);
    });
    return ids.flatMap((id) => lines.get(id)?.name || []);
  }

  async subject(entry: Entry, number?: number, signal?: AbortSignal): Promise<Subject | undefined> {
    const { name, title, localized } = entry;
    if (number === undefined) return { kind: 'champion', name, title, localized };
    // 事件明确指向主款时，不能用炫彩或阶段代替。
    const profile = await this.details(entry.number!, signal).catch(optional);
    const skin = profile?.details.skins.find(
      (s) => s.skin === number && profile.skins.get(number)?.kind === 'main',
    );
    if (!profile || !skin?.name) return;
    const ids = profile.lines.get(number) ?? [];
    const translations: NonNullable<Subject['localized']> = {};
    for (const [lang, table] of this.translations) {
      const hero = localized?.[lang];
      const translated = skin.localized?.[lang];
      if (translated && hero)
        translations[lang] = {
          name: translated.name,
          hero: hero.name,
          title: hero.title,
          series: await this.series(table, ids, signal),
        };
    }
    return {
      kind: 'specific_skin',
      name: skin.name,
      number,
      hero: name,
      title,
      series: await this.series(this.source, ids, signal),
      localized: translations,
    };
  }
}
