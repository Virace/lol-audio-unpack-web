/** 同源 HTTP 与基础接口共用的数据。时间、字节数及身份的有效范围见 operations.md。 */
export type ErrorRecord = {
  error?: string;
  error_code?: string;
  error_params?: object;
  cause?: ErrorRecord;
  request_id?: string;
};
export type Warnings = { warnings?: string[]; warning_details?: ErrorRecord[] };
/** gameNames 只补充本来源已核对的名称。原字段仍表示来源原文。 */
export type NameLocales = { source: string | null; zh?: string; en?: string };
export type Localized<T = { name: string; title?: string }> = Partial<Record<'zh' | 'en', T>>;
export type TrackNames = Localized<{ name: string; owner?: string; event?: string }>;
export type Entry = {
  /** 英雄为游戏内部 alias，地图为 map:N。请求始终传原标识。 */
  id: string;
  group: 'map' | 'champion';
  name: string;
  localized?: Localized;
  /** 游戏里的数字 ID，与内部别名及显示名分开。 */
  number?: number;
  /** Riot CDN 地图自身的基础 WAD 与当前配音 WAD 的文件字节之和。排除 Common，未知时省略。 */
  wad_bytes?: number;
  title?: string;
  /** 双语界面的可选正式名。英雄和地图共用，增加界面语言前改用按语言请求。 */
  name_en?: string;
  /** 英雄称号或地图的默认模式名。与名称相同时可省略，见 operations.md。 */
  title_en?: string;
  special?: string;
  prime_alias?: string;
  prime_id?: number;
};

/** 只读已打开的 CDN 来源。单查使用普通英雄的原始别名。 */
export type ClassicQuery = {
  scope: { source_ref: string; source_stamp: string; locale: string };
} & ({ champion: string; all?: never } | { all: true; champion?: never });
export type ClassicResult = {
  metadata: boolean;
  entries: (Entry & {
    group: 'champion';
    number: number;
    special: string;
    prime_alias: string;
    prime_id: number;
  })[];
  /** 未能核实的候选别名，不能用于选择或交付。 */
  missing: string[];
};

export type Client = {
  path: string;
  version: string;
  edition: string;
  locales: string[];
  builds: Record<string, string>;
};
export type LocalSource = {
  scope: { client: string; locale: string };
  label: string;
  builds: Record<string, string>;
  source_stamp: string;
  entries: Entry[];
  locale: string;
  locales: string[];
  metadata_locale: string | null;
  /** 用户重新选择同源时比较资料变化，不参与媒体定位或批量任务校验。 */
  name_stamp?: string;
  name_locales?: NameLocales;
};

/** 本机目录使用 client + locale，媒体库沿用 library 规则。CDN 和注入来源使用 source_ref + source_stamp + locale。 */
export type TrackScope = {
  source_ref?: string;
  source_stamp?: string;
  client?: string;
  locale?: string;
  library?: string;
  champion?: string;
  map?: number;
  skin_ids?: number[];
  lobby?: boolean;
  category?: string;
};

/** skinArt 扩展。原皮也要显式传入序号 0。 */
export type SkinArt = 'centered' | 'loading' | 'tile';
export type CoverQuery = TrackScope &
  ({ skin_art?: never } | { skin_art: SkinArt; champion: string; skin_ids: [number] });

export type SelectionItem = {
  /** 仅用于确认时说明可用资料，不用作位置凭据。 */
  name_locales?: NameLocales;
  scope: TrackScope;
  stamp?: string;
  id: number;
  source: string;
  preferred?: string | null;
};

export type Skin = { skin: number; id?: number; name: string; parent?: number | null; localized?: Localized };
export type Details = {
  skins: Skin[];
  abilities: Record<string, string>;
  ability_names?: Localized<Record<string, string>>;
};
export type SkinSharing = {
  shared: Partial<Record<number, number>>;
  independent: Partial<Record<number, string[]>>;
  overlap?: Record<number, { parent: number; paths: string[]; events: [string, string, number][] }>;
};
export type FamilySide = { alias: string; skins: Skin[]; sharing: SkinSharing };
export type SkinLink = {
  skin: number;
  prime: number | null;
  same: boolean | null;
  events_same: boolean | null;
  independent: string[] | null;
  unique_positions: number | null;
  same_skin_positions: number | null;
  positions: number | null;
  prime_positions: number | null;
};
export type SkinFamily = { ordinary: FamilySide; classic: FamilySide; links: SkinLink[] };
/** 本机目录要求 client。CDN 和注入来源使用成对的 source_ref 和 source_stamp。 */
export type SourceScope = Pick<TrackScope, 'client' | 'source_ref' | 'source_stamp'> & { locale: string };
export type FamilyQuery = SourceScope & {
  champion: string;
  classic: string;
  champion_skins: number[];
  classic_skins: number[];
};

export type RawTrack = {
  id: number;
  source: string;
  bytes: number;
  type: 'VO' | 'SFX' | 'MUS' | 'other';
  multiple?: boolean;
  position?: string;
  origin?: string;
  audio_group?: number;
  skins?: number[];
  base?: boolean;
  ordinary?: boolean;
  fragment?: boolean;
  lobby?: 'choose' | 'ban' | 'sfx';
  asset_id?: number;
  title?: string;
  issue?: string;
  issue_detail?: ErrorRecord;
};
export type Subject = {
  localized?: Localized<{ name: string; title?: string; hero?: string; series?: string[] }>;
  kind: string;
  name: string;
  number?: number;
  series?: string[];
  title?: string;
  hero?: string;
};
export type RawEvent = ErrorRecord & {
  name: string;
  category: string;
  tag: string;
  group?: string;
  detail?: string;
  slot?: string;
  subject?: Subject;
  subjects?: Subject[];
  targets: [number, string][];
  hash?: number;
  status?: string;
  play_status?: string;
  actions?: number[];
  control_only?: boolean;
  skins?: number[];
  base?: boolean;
  bank?: string | null;
  paired_audio?: string;
  companions?: { bank: string; media_ids: number[] }[];
  missing_media?: number[];
  missing_ids?: number[];
  empty_ids?: number[];
  unsupported_ids?: number[];
  missing_banks?: [number, number | null][];
  ambiguous_banks?: [number, string[]][];
  nested_events?: number[];
  unresolved_events?: number[];
};
export type Directory = Warnings & {
  stamp: string;
  origin?: string;
  tracks: RawTrack[];
  events?: RawEvent[];
};
export type Unchanged = { stamp: string; tracks?: never; events?: never };
export type Relations = Warnings & { stamp: string; events: RawEvent[] };
export type MediaQuery = TrackScope & { with_events?: boolean; known_stamp?: string };

export type Owner = {
  wad: string;
  path: string;
  hash: string;
  owner: number;
  category: string;
  declared_by: number[];
};
export type LocationHit = { source: string; skins: number[] };
export type Item = {
  localized?: Localized;
  id: number;
  name: string;
  english: string;
  active: boolean;
  icon: boolean;
  events: string[];
  positions: number;
};
export type ItemDirectory = Warnings & {
  stamp: string;
  items: Item[];
  hints: Item[];
  matched: number;
  total: number;
};

export type AudioInfo = { duration: number; channels: number; rate: number; format?: string };
export type Retention = { status: 'saved' | 'skipped' } | (ErrorRecord & { status: 'failed' });
export type Probe = (AudioInfo | (ErrorRecord & { error: string; saveError?: boolean })) & {
  /** 仅 retainWem。入库回执独立于取参数的成败。 */
  retention?: Retention;
};
export type ProbeQuery = {
  scope: TrackScope;
  stamp: string;
  items: { id: number; source: string }[];
  save?: boolean;
  retain_wem?: true;
};
export type PcmInfo = {
  format: string;
  ignore_loop: true;
  channels: number;
  rate: number;
  play_samples: number;
  first_frames: number;
  ready_ms: number;
  played: false;
};

export type PreviewQuery = SelectionItem & { stamp: string; save?: boolean; retain_wem?: true };
export type PreviewSave =
  { status: 'waiting' | 'saving' | 'saved' | 'skipped' } | (ErrorRecord & { status: 'failed'; error: string });
export type Waveform = Partial<AudioInfo> & ErrorRecord & { peaks: number[] };

/** GET /preview/{key}。Range 为包含尾字节的单个区间，416 也带 Content-Range。 */
export type PreviewStreamRequest = { key: string; range?: string };
export type PreviewStreamResponse<Binary = Uint8Array> =
  | { status: 200; body: Binary }
  | { status: 206; body: Binary; contentRange: string }
  | { status: 416; contentRange: string }
  | { status: 400 | 403 | 404 | 409 };
