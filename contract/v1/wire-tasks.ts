import type { ErrorRecord, SourceScope, RawEvent, SelectionItem, Skin, TrackScope } from './wire-catalog';

export type ExportFormat = 'wem' | 'wav' | 'both';
export type SampleFormat = 'pcm16' | 'pcm24' | 'pcm32' | 'float' | 'auto';
export type TaskAction = 'archive' | 'export' | 'audit';
export type TaskKind = 'batch' | 'selection';
export type TaskStatus = 'running' | 'cancelling' | 'ok' | 'partial' | 'cancelled' | 'failed' | 'skipped';
export type TaskId = { id: string };
export type TaskRecordQuery = { id: number; task_id?: never } | { task_id: string; id?: never };
export type RepeatQuery = { id: number; output?: string; submission?: string };

export type LayoutOptions = {
  /** gameNames 下本次导出所用的游戏专名，通用标签仍使用界面语言。 */
  name_language?: 'zh' | 'en' | 'audio';
  organized?: boolean;
  include_version?: boolean;
  ignore_revision?: boolean;
  group_type?: boolean;
  group_event?: boolean;
  separate?: boolean;
};
export type OutputOptions = LayoutOptions & {
  output: string;
  format: ExportFormat;
  sample_format?: SampleFormat;
  save_as?: boolean;
  hardlink?: boolean;
};
export type BatchTarget = {
  id: string;
  skins?: number[] | null;
  name?: string;
  mode?: string;
  object?: string;
};
export type BatchSource = {
  scope: SourceScope;
  source_stamp?: string;
  targets: BatchTarget[];
  builds?: Record<string, string>;
};
export type MusicResult = { skins: Skin[]; error?: never } | (ErrorRecord & { error: string; skins?: never });
export type BatchFilter = {
  filter?: 'all' | 'VO' | 'SFX' | 'MUS' | 'category';
  category?: string;
  /** 按英雄和类型匹配大厅音频，独立于局内筛选。 */
  lobby?: boolean;
  /** 仅筛选局内音频。已选原皮、地图和匹配的大厅音频保留。 */
  unique_only?: boolean;
};
export type BatchExport = BatchSource & BatchFilter & OutputOptions & { kind: 'batch'; action: 'export' };
/** 只保留范围与来源，不写导出目录。 */
export type BatchArchive = BatchSource & BatchFilter & { kind: 'batch'; action: 'archive' };
export type BatchJob = BatchExport | BatchArchive;
/** 仅供仍接收旧包请求的本机服务。新工作台不启动诊断任务。 */
export type LegacyAudit = BatchSource &
  BatchFilter & {
    kind: 'batch';
    action: 'audit';
    filter?: 'all' | 'category';
  };

/** 同号的两个位置用各自的 source；stamp 与 scope 一起还原原始的查询。 */
export type LocalSelection = SelectionItem & { stamp: string };
export type LibraryGroup = [
  scope: TrackScope & { library: string },
  source: string,
  numbers: [id: number, eventIndex: number][],
  events: (string | null)[],
  stamp?: string,
];
export type SelectionJob = OutputOptions & {
  kind: 'selection';
  action: 'export';
  filename?: string;
};
export type SelectionRequest = SelectionJob &
  ({ items: LocalSelection[]; library_groups?: never } | { library_groups: LibraryGroup[]; items?: never });
export type StartQuery = { label: string; submission?: string } & (SelectionRequest | BatchJob);
export type LegacyStartQuery = StartQuery | (LegacyAudit & { label: string; submission?: string });
export type SaveSingleQuery = SelectionJob & {
  alongside: string;
  label: string;
  submission?: string;
  items: [LocalSelection];
  save_as: true;
  hardlink?: false;
  group_event?: false;
};

export type ExportPreview =
  | (LayoutOptions & {
      kind?: 'selection';
      action?: 'export';
      item: LocalSelection;
      format: ExportFormat;
      prefix_lobby?: boolean;
    })
  | BatchExport;
export type Filename = { folder: string; stem: string; suffix: string; name_fallback?: boolean };

export type Overall = {
  total: number;
  completed: number;
  unit: string;
  unit_id?: 'objects' | 'tracks';
  object_id?: string;
  object_name?: string;
  mode?: string;
};
export type BatchCounts = {
  total: number;
  completed: number;
  written: number;
  reused: number;
  unavailable: number;
  bytes: number;
  written_bytes: number;
  decoded?: number;
  merged?: number;
  renamed?: number;
};
export type Progress = Partial<BatchCounts> & {
  ms?: number;
  positions?: number;
  phase?: string;
  target?: string;
  status?: TaskStatus;
  index?: number;
  planned?: number;
};
export type LogEntry = Progress &
  Omit<ErrorRecord, 'error'> & {
    at: string;
    phase: 'submitted' | 'start' | 'done' | 'cancelling' | 'finished';
    error?: string | null;
  };
export type Totals = {
  planned?: number;
  unstarted?: number;
  statuses?: Partial<Record<TaskStatus, number>>;
  batch?: BatchCounts;
  relations?: { events: number; issues: number; missing_media: number; links?: number; control_only?: number };
  issue_counts?: Record<string, number>;
  content_counts?: Record<string, number>;
  relation_counts?: Record<string, number>;
  event_counts?: Record<string, number>;
  positions?: number;
  multiple_sources?: number;
  checked?: number;
  unavailable?: number;
  wad_bytes?: number;
  catalog_wad_bytes?: number;
  duplicate_positions?: number;
  shared_positions?: number;
  lobby_positions?: number;
  lobby_missing?: string[];
  lobby_missing_kinds?: string[];
};

export type ArchiveFailure = ErrorRecord & { id: number; source: string; stage?: string };
export type ExportFailure = ArchiveFailure & Partial<FileRecord> & { file: string };
export type FileRecord = {
  id: number;
  source: string;
  file: string;
  format: 'wav' | 'wem' | 'ogg';
  event?: string;
  bytes?: number;
  frames?: number;
  sample_format?: string;
  decodes?: number;
  hardlink?: boolean;
  merged?: boolean;
  renamed?: boolean;
  reused?: boolean;
};
export type RelationRecord = Omit<RawEvent, 'tag'> & { tag?: string; issue?: string };
export type ReportSections = {
  files: FileRecord[];
  export_errors: ExportFailure[];
  archive_errors: ArchiveFailure[];
  relation_issues: RelationRecord[];
  missing_media: RelationRecord[];
  ownership_issues: (string | ErrorRecord)[];
  unresolved: (string | ErrorRecord)[];
};
export type SectionName = keyof ReportSections;
export type HeroInfo = {
  id: number;
  alias: string;
  name: string;
  description: string;
  special?: string;
  prime_id?: number;
  prime_alias?: string;
};
/** 交付报告记录的原始范围。这里的 ids 是媒体编号，ReportRow.ids 为去重后的编号总数。 */
export type ReportScope = {
  champion: string | null;
  skin: number | null;
  map: number | null;
  locale: string;
  category: string | null;
  event: string | null;
  ids: number[];
  source: string | null;
  hero?: HeroInfo;
  skin_names?: Record<string, string>;
  skins?: number[];
  all_skins?: boolean;
  map_name?: string;
  lobby?: boolean;
};
export type ReportRow = Totals &
  ErrorRecord &
  Partial<ReportSections> & {
    target: string;
    status: TaskStatus;
    champion?: HeroInfo;
    metadata_locale?: string | null;
    ids?: number;
    query_wad_bytes?: number;
    declaration_groups?: number;
    ms?: number;
    scope?: ReportScope;
    object_id?: string;
    object_name?: string;
    group?: string;
    mode?: string;
    reason?: string;
    reason_code?: string;
    export?: string;
    locale?: string;
    versions?: Record<string, string>;
    originals?: { version: string; added: number; reused: number };
    details?: Partial<Record<SectionName, number>>;
    unresolved_details?: ErrorRecord[];
    ownership_issues_details?: ErrorRecord[];
  };
type HistoryError = { history_error?: string; history_error_code?: string };
export type TaskResult = ErrorRecord &
  HistoryError & {
    action: TaskAction;
    status: TaskStatus;
    output?: string;
    folder?: string;
    reveal_file?: string;
    targets?: ReportRow[];
    totals?: Totals;
    total_ms?: number;
    wad_bytes?: number;
  };
export type SingleResult = TaskResult & { request_id: string; task_id: string; record_id: number | null };

type TaskTitle = {
  label: string;
  kind?: TaskKind;
  action?: TaskAction;
  format?: ExportFormat | null;
  naming_language?: 'zh' | 'en' | null;
  name_language?: 'zh' | 'en' | 'audio' | null;
  count?: number;
  object_count?: number;
  retry_failed?: boolean;
  retry_of?: string | null;
  status: TaskStatus;
  at: string;
};

/** 当前任务是进程内快照。终态的 record_id 只有在历史记录写入成功后才出现。 */
export type Task = TaskTitle &
  ErrorRecord &
  HistoryError & {
    id: string;
    record_id?: number;
    request_id: string;
    submission?: string | null;
    kind: TaskKind;
    action: TaskAction;
    count: number;
    object_count: number;
    overall: Overall;
    progress: Progress;
    side_busy: boolean;
    elapsed?: number;
    retryable?: { targets: number; files: number };
    result?: TaskResult;
  };

export type TaskSummary = TaskTitle &
  LayoutOptions & {
    id: number | null;
    task_id: string;
    elapsed?: number | null;
    repeatable: boolean;
    hardlink?: boolean;
    save_as?: boolean;
    omitted?: number;
    sources?: string;
    source_names?: string[];
    source_lobby?: string;
    source_media_id?: number;
    version?: string;
    locale?: string;
    edition_count?: number;
  };
export type HistoryOptions = Partial<Omit<OutputOptions, 'output'>> &
  BatchFilter & {
    label?: string;
    filename?: string;
    version?: string;
    locale?: string;
    edition_count?: number;
    naming_language?: 'zh' | 'en';
    name_language?: 'zh' | 'en' | 'audio';
  };
/** 历史详情只给展示范围。恢复原件所需的客户端和库标识由服务保管。 */
export type HistoryItem = Pick<SelectionItem, 'id' | 'source' | 'preferred'> & {
  scope: Pick<TrackScope, 'locale' | 'champion' | 'map' | 'skin_ids' | 'lobby' | 'category'>;
  title?: string;
  lobby?: string;
};
export type TaskRecord = TaskSummary & {
  action: TaskAction;
  kind: TaskKind;
  count: number;
  options: HistoryOptions;
  targets: (BatchTarget & { failed_count?: number })[];
  items: HistoryItem[];
  overall: Partial<Overall>;
  totals: Totals;
};

export type ReportQuery = TaskId &
  (
    | { target?: never; section?: never; page?: never }
    | { target: number; section?: never; page?: never }
    | { target: number; section: SectionName; page?: number }
  );
export type ReportPage<Section extends SectionName = SectionName> = {
  pages: number;
  records: ReportSections[Section];
};
/** 报告回显已确认参数。历史整批重跑使用压缩过的选择，不能作为新的 start 载荷提交。 */
export type AcceptedRequest = Partial<OutputOptions & BatchFilter> & {
  action: TaskAction;
  kind: TaskKind;
  label: string;
  naming_language?: 'zh' | 'en';
  name_language?: 'zh' | 'en' | 'audio';
  submission?: string | null;
  targets?: BatchTarget[];
  scope?: TrackScope;
  source_stamp?: string;
  builds?: Record<string, string>;
  filename?: string;
  items?: LocalSelection[] | [TrackScope, Record<string, number[]>][];
  retry?: {
    target?: string;
    group?: string;
    multiple_ids?: number[];
    export_errors?: ExportFailure[];
    archive_errors?: ArchiveFailure[];
  }[];
};
export type ReportHeader = Omit<TaskResult, 'targets'> & TaskId & { request: AcceptedRequest; log: LogEntry[] };
