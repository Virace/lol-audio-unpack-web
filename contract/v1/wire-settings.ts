import type { Client, Entry, ErrorRecord, LocalSource, RawTrack, TrackScope, Warnings } from './wire-catalog';
import type { ExportFormat, SampleFormat, Task } from './wire-tasks';
import type { Localized, NameLocales, TrackNames } from './wire-catalog';

export type StoragePaths = { root: string; library: string; output: string };
export type RememberedClient = Client & { locale?: string };
/** 仅本机 preselection。文件只给出显示名，读取仍由本次启动的服务按角色授权。 */
export type Preselection = {
  id: string;
  kind: 'game' | 'cdn' | 'locale' | 'output';
  locale?: string;
  output?: string;
  output_error?: ErrorRecord;
  cdn?: string;
  game_manifest?: string;
  lcu_manifest?: string;
  game_file?: string;
  lcu_file?: string;
  bundle_url?: string;
  error?: ErrorRecord;
};
export type SetupRevision = { game: string; storage: string };
export type Boot = {
  moving?: false;
  preselection?: Preselection;
  accepted_preselection?: string;
  settings_revision?: SetupRevision;
  directories: { desktop: boolean; separator: '/' | '\\' };
  clients: RememberedClient[];
  client: RememberedClient | null;
  gamePath: string | null;
  explicitGame: boolean;
  locale: string | null;
  onboarding: boolean;
  configured: boolean;
  paths: StoragePaths;
  default: string;
  custom: string;
  outputError: string;
  output_error: ErrorRecord | null;
  stored: boolean;
  task: Task | null;
};
export type Moving = { moving: true };
export type StoragePreview = { moving: boolean; paths: StoragePaths };
export type StorageChange = {
  moving?: false;
  paths: StoragePaths;
  custom: string;
  settings_revision?: SetupRevision;
};
export type SourceChange = StorageChange & { source: LocalSource };
export type ClientSetup = {
  action: 'client';
  path: string;
  locale?: string;
};
export type Onboard = {
  action: 'onboard';
  path: string;
  locale?: string;
  root: string;
};
export type StorageSetup =
  | { action: 'output' | 'library'; root: string }
  | { action: 'output'; root: string; onboarding: true; previous_root: string };

export type Migration = ErrorRecord & {
  status?: 'running' | 'paused' | 'failed' | 'done';
  message?: string;
  message_code?: string;
  done?: number;
  total?: number;
};
export type LogLevel = 'error' | 'warning' | 'info' | 'debug';
export type Diagnostics = {
  level: LogLevel;
  folder: string;
  issue: string;
  issue_type: string;
  settings_revision?: string;
};
export type PageError = {
  frames: string[];
  name: string;
  kind?: 'error' | 'promise';
  page?: 'find' | 'favorites' | 'batch';
};

/** 缺省值由页面决定。写入只发送更改的键，不能将路径或存储草稿混入。 */
export type Preferences = {
  ui_language: 'auto' | 'zh' | 'en';
  display_names?: 'ui' | 'audio';
  export_names?: 'ui' | 'audio';
  startup_source: 'game' | 'library' | 'last';
  last_source: 'game' | 'library';
  theme: 'clean' | 'hextech';
  color_mode: 'light' | 'dark' | 'auto';
  format: ExportFormat;
  sample_format: SampleFormat;
  adaptive_color: boolean;
  dense: boolean;
  collapsed: boolean;
  ignore_revision: boolean;
  open_browser: boolean;
  open_after_export: boolean;
  hardlink: boolean;
  group_type: boolean;
  group_event: boolean;
  separate: boolean;
  hide_base: boolean;
  /** 仅 skinArt 启用时写入，关闭预览栏时保留上次选择的图片类型。 */
  skin_preview?: boolean;
  skin_preview_art?: 'loading' | 'tile';
  recent: boolean;
  region: boolean;
  save_visible: boolean;
  save_preview: boolean;
  muted: boolean;
  volume: number;
  device: string;
  left: number | null;
  right: number | null;
  mode: 'once' | 'continuous' | 'list' | 'loop' | 'random';
  speed: 0.5 | 0.75 | 1 | 1.5;
};

/** 清单引用仅用于本次入库。服务端返回可离线使用的媒体库位置和收藏键。 */
export type FavoriteScope = TrackScope & { locale: string } & (
    | { client: string; source_ref?: never; source_stamp?: never }
    | { library: string; source_ref?: never; source_stamp?: never }
    | { source_ref: string; source_stamp: string; client?: never; library?: never }
  );
export type Favorite = Pick<RawTrack, 'id' | 'source' | 'asset_id' | 'lobby' | 'origin' | 'title'> & {
  key: string;
  scope: FavoriteScope;
  localized?: TrackNames;
  name_locales?: NameLocales;
  stamp: string;
  bytes?: number;
  type?: RawTrack['type'];
  owner?: string;
  context?: string;
  version?: string;
  object?: string;
  preferred?: string;
  category?: string;
  event?: string;
  tag?: string;
  group?: string;
  detail?: string;
  mode?: string;
};
export type StoredFavorite = Favorite & { scope: FavoriteScope & { library: string } };
export type ProfileRevision = Partial<Record<keyof Preferences, string>>;
export type Profile = {
  settings: Partial<Preferences>;
  settings_revision?: ProfileRevision;
  favorites: Favorite[];
  directory: string;
};
export type ProfileUpdate =
  | { settings: Partial<Preferences>; settings_revision?: ProfileRevision }
  | { favorite: Favorite; active: boolean };

export type LibraryQuery = {
  version?: string;
  locale?: string;
  mode?: '' | 'ordinary' | 'classic' | 'map';
  target?: string;
  group_modes?: boolean;
  search?: string;
  type?: '' | RawTrack['type'];
  tag?: string;
  skins?: number[];
  recent?: boolean;
  directory?: boolean;
  page?: number;
  selection?: boolean;
};
export type LibraryVersion = { id: string; locale: string; patch: string | null; label: string; count: number };
export type LibraryTarget = { id: string; label: string; count: number; entry: Entry };
export type LibraryScope = FavoriteScope & { library: string };
export type LibraryTrack = StoredFavorite & {
  target: string;
  owner: string;
  context: string;
  type: RawTrack['type'];
  version: string;
  object: string;
  bytes: number;
  saved_at: number | null;
  title: string;
  events: { name: string; category: string }[];
};
export type LibraryWarnings = Required<Warnings>;
export type LibraryPage = LibraryWarnings & {
  total: number;
  page: number;
  pages: number;
  tracks: LibraryTrack[];
  versions: LibraryVersion[];
  targets: LibraryTarget[];
  skins: Record<string, string>;
  skin_localized?: Record<string, Localized>;
};
export type LibrarySelection = LibraryWarnings & {
  total: number;
  selection: {
    scope: LibraryScope;
    name_locales?: NameLocales;
    sources: Record<string, [number, string | null][]>;
  }[];
};
export type LibraryUsage = LibraryWarnings & { count: number; bytes: number };
