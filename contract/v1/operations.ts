/** LAU 本机适配的原始 POST 名及传输数据。其他后端按能力实现公开的业务接口。 */
import type {
  LocalSource,
  Client,
  TrackScope,
  CoverQuery,
  Details,
  MediaQuery,
  Directory,
  Unchanged,
  Relations,
  SkinSharing,
  SkinFamily,
  ClassicQuery,
  ClassicResult,
  FamilyQuery,
  ItemDirectory,
  Owner,
  LocationHit,
  ProbeQuery,
  Probe,
  PreviewQuery,
  PcmInfo,
  Waveform,
  PreviewSave,
} from './wire-catalog';
import type {
  Boot,
  Moving,
  Profile,
  ProfileRevision,
  ProfileUpdate,
  StoredFavorite,
  ClientSetup,
  Onboard,
  StorageSetup,
  SetupRevision,
  StorageChange,
  SourceChange,
  StoragePreview,
  Migration,
  Diagnostics,
  LogLevel,
  PageError,
  LibraryQuery,
  LibraryPage,
  LibrarySelection,
  LibraryUsage,
} from './wire-settings';
import type {
  BatchSource,
  MusicResult,
  ExportPreview,
  Filename,
  StartQuery,
  SaveSingleQuery,
  SingleResult,
  Task,
  TaskId,
  RepeatQuery,
  LogEntry,
  ReportQuery,
  ReportHeader,
  ReportRow,
  ReportPage,
  TaskSummary,
  TaskRecordQuery,
  TaskRecord,
} from './wire-tasks';
import type { LauUpdateOperations } from './wire-update';

export type * from './wire-update';
export type * from './wire-catalog';
export type * from './wire-settings';
export type * from './wire-tasks';
export type Operation<Input, Output> = { input: Input; output: Output };
export type Empty = Record<string, never>;
export type Key = { key: string };

export interface Operations<Binary = Uint8Array> extends LauUpdateOperations {
  init: Operation<{ discover?: boolean; accepted_preselection?: string }, Boot | Moving>;
  profile: Operation<Empty, Profile>;
  'profile-update': Operation<
    ProfileUpdate,
    { ok: true; favorite?: StoredFavorite | null; settings_revision?: ProfileRevision }
  >;
  'archive-favorite': Operation<Key, StoredFavorite | null>;
  'inspect-client': Operation<{ path: string }, Client>;
  open: Operation<{ path: string; locale?: string | null }, LocalSource>;
  setup: Operation<
    ((ClientSetup | Onboard | StorageSetup) & { settings_revision?: SetupRevision }) | Empty,
    StorageChange | SourceChange | Moving
  >;
  'storage-preview': Operation<{ root: string }, StoragePreview>;
  migration: Operation<Empty, Migration>;
  pick: Operation<{ kind: 'client' | 'directory' }, string>;
  folder: Operation<{ path: string; file?: string }, true>;
  diagnostics: Operation<{ prepare?: boolean; level?: LogLevel; settings_revision?: string }, Diagnostics>;
  'page-error': Operation<PageError, { request_id: string }>;

  details: Operation<TrackScope, Details>;
  media: Operation<MediaQuery, Directory | Unchanged>;
  relations: Operation<TrackScope, Relations>;
  /** 英雄返回共享关系。旧地图调用没有皮肤，服务返回空对象。 */
  'skin-sharing': Operation<TrackScope, SkinSharing | Empty>;
  'skin-family': Operation<TrackScope & { classic: string }, SkinFamily>;
  'classic-champions': Operation<ClassicQuery, ClassicResult>;
  'family-media': Operation<FamilyQuery, [Directory & Relations, Directory & Relations]>;
  items: Operation<TrackScope, ItemDirectory>;
  ownership: Operation<TrackScope, Owner[]>;
  locate: Operation<{ scope: TrackScope; id: number }, LocationHit[]>;
  portrait: Operation<TrackScope & { offline?: boolean; state?: 'default' | 'active' }, Binary>;
  cover: Operation<CoverQuery, Binary>;
  'item-icon': Operation<TrackScope & { id: number }, Binary>;
  parameters: Operation<ProbeQuery, Probe[]>;
  pcm: Operation<Omit<PreviewQuery, 'save' | 'retain_wem'>, PcmInfo>;
  preview: Operation<PreviewQuery, string>;
  waveform: Operation<Key, Waveform | null>;
  'preview-save': Operation<Key, PreviewSave>;
  release: Operation<Key, null>;

  library: Operation<LibraryQuery, LibraryPage | LibrarySelection>;
  'library-usage': Operation<Empty, LibraryUsage>;
  'batch-music': Operation<BatchSource, Record<string, MusicResult>>;
  'export-preview': Operation<ExportPreview, Filename[]>;
  start: Operation<StartQuery, Task>;
  'save-single': Operation<SaveSingleQuery, SingleResult>;

  task: Operation<Empty, Task | null>;
  cancel: Operation<TaskId, Task>;
  retry: Operation<TaskId, Task>;
  'retry-failed': Operation<TaskId, Task>;
  repeat: Operation<RepeatQuery, Task>;
  log: Operation<TaskId, LogEntry[]>;
  report: Operation<ReportQuery, ReportHeader | ReportRow | ReportPage>;
  exports: Operation<Empty, TaskSummary[]>;
  'task-detail': Operation<TaskRecordQuery, TaskRecord>;
  'clear-exports': Operation<Empty, { ok: true }>;
}
