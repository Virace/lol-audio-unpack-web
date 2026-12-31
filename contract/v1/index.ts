/** v1 只约定业务数据和页面适配器的调用方式，不要求 React、HTTP 或本机路径。 */
import type {
  Details,
  Directory,
  ErrorRecord,
  ExportFormat,
  Filename,
  LocalSource,
  MediaQuery,
  Operations,
  SampleFormat,
  SelectionItem,
  StartQuery,
  Task,
  TrackScope,
} from './operations';
import type { PreviewCapabilities, PreviewInput, PreviewSession } from './playback';
import type { DeliveryFailure, DeliveryProgress, DeliveryReport } from './delivery';
import type { PreparedPortraitInput, PreparedSource, ReadProgress, ReadTrace } from './reading';

export type * from './operations';
export type * from './playback';
export type * from './delivery';
export type * from './reading';

export type Language = 'zh' | 'en';
export interface Cancellation {
  readonly aborted: boolean;
  throwIfAborted(): void;
  addEventListener(type: 'abort', callback: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', callback: () => void): void;
}
/** 窗口实际传入 AbortSignal，跨线程实现应把取消转换为自己的请求号。 */
export interface CallContext {
  language: Language;
  request_id: string;
  signal: Cancellation;
  /** 1.3，delivery.progress。仅当前预览或下载有效，不随业务参数跨线程传送。 */
  onProgress?: (event: DeliveryProgress) => void;
  /** readProgress。只报告本调用的读取，终态以返回值或异常为准。 */
  onReadProgress?: (event: ReadProgress) => void;
  /** readProgress。可选的脱敏物理读取记录，与展示进度独立。 */
  onReadTrace?: (event: ReadTrace) => void;
  /** prepareSource。仅正式 open 使用，不能写入 OpenInput 或保存到偏好。 */
  preparation?: string;
}

export type Feature =
  | 'lauUpdate'
  | 'browserPreferences'
  | 'readProgress'
  | 'prepareSource'
  /** @deprecated 早期浏览器提供方可能仍声明此项，工作台忽略该值。 */
  | 'bookmarks'
  | 'profile'
  | 'setup'
  | 'preselection'
  | 'library'
  | 'favorites'
  | 'batch'
  | 'tasks'
  | 'cancel'
  | 'history'
  | 'reports'
  | 'migration'
  | 'diagnostics'
  | 'picker'
  | 'folder'
  | 'portraits'
  | 'cover'
  | 'skinArt'
  | 'gameNames'
  | 'parameters'
  | 'autoSave'
  /** 本机可在参数读取和试听时保留已经取到的完整 WEM。 */
  | 'retainWem'
  | 'sharing'
  | 'family'
  | 'classicChampions'
  | 'multiSkin'
  | 'lobby'
  | 'items'
  | 'ownership'
  | 'locate'
  | 'relations'
  | 'exportPreview'
  | 'saveSingle'
  | 'retry';

export interface Capabilities {
  /** 默认提供单 GAME。pairs 启用成对检测，versions 允许在新增清单时请求候选。 */
  riotCdn?: { manifests: ManifestEntry[]; pairs?: ManifestPair[]; versions?: true };
  sources: ('game' | 'library')[];
  targets: ('champion' | 'map' | 'item')[];
  selection: 'listing' | 'session';
  preview: PreviewCapabilities;
  delivery: {
    targets: ('download' | 'directory' | 'task')[];
    formats: ExportFormat[];
    samples?: SampleFormat[];
    multiple?: boolean;
    /** 目录导出仅转换 WEM，各种格式始终只写一份 OGG 原件。 */
    keepOgg?: boolean;
    /** 支持整批预览、命名、独有筛选和 ZIP 下载。 */
    zip?: boolean;
    /** 1.3，独立协商，均依赖 zip。 */
    progress?: boolean;
    partialZip?: boolean;
  };
  features?: Feature[];
}

export type ResourceVersion = { format: number; revision: string };
export interface Description {
  api: { major: number; minor: number };
  backend: { name: string; version: string };
  resources: ResourceVersion;
  capabilities: Capabilities;
}
type Aliases = Record<string, string[]>;
export type Resources = ResourceVersion & {
  hero_keywords: { classic: Record<string, string>; keywords: Record<string, string> };
  search_terms: Record<
    'heroes' | 'tags' | 'media' | 'related' | 'saved' | 'mapNames' | 'items' | 'itemActions',
    Aliases
  >;
  skill_terms: Aliases & { R: string[] };
  labels: Record<string, Record<Language, string>>;
  messages: Record<string, Partial<Record<Language, string>>>;
};

/** drop 的句柄在当前事件轮次取得。只由页面适配器解读，不能传入 HTTP。 */
export type ChooseInput = { kind: 'pick' } | { kind: 'drop'; handle: Promise<unknown> };
export type SourceChoice = { status: 'chosen'; source_ref: string; locale?: string; locales?: string[] };
export type Authorization =
  | {
      status: 'needs_action';
      action: 'read' | 'write';
      request_ref: string;
      reason?: string;
      message_key?: string;
    }
  | ({
      status: 'cancelled' | 'denied' | 'revoked' | 'unsupported' | 'invalid' | 'unavailable' | 'expired';
    } & ErrorRecord);
export type ManifestEntry = { manifest_id: string; version: string };
export type ManifestPair = { game: ManifestEntry; lcu: ManifestEntry };
export type ManifestVersions = {
  pairs: (ManifestPair & { channel: 'live' | 'pbe' })[];
  /** 在线刷新失败。若仍有允许使用的正式服快照则保留，不能沿用过期 PBE。 */
  stale?: boolean;
};
export type ManifestPart = { manifest_id: string } | { file: Uint8Array<ArrayBuffer> };
/** 省略 LCU 时使用顶层单份输入。成对输入中每个角色独立使用 ID 或文件。 */
export type ManifestInput = (ManifestPart | { game: ManifestPart; lcu: ManifestPart }) & {
  bundle_url?: string;
};
/** 仅本机预选。纠错时保留的文件按相同角色引用，不接受由页面提交的本机路径。 */
export type StartupPart = ManifestPart | { preselection: string };
export type StartupManifest =
  { preselection_id: string } | { game: StartupPart; lcu?: StartupPart; bundle_url?: string };
/** 顶层身份始终属于 GAME。成对请求必须回传 lcu，source_ref 绑定整个来源。 */
export type ManifestChoice = ManifestEntry & {
  lcu?: ManifestEntry;
  source_ref: string;
  locales: string[];
  locale?: string;
  /** 仅按版本启动的预选可带回检测使用的同一份候选。 */
  versions?: ManifestVersions;
  stale?: boolean;
  locale_error?: ErrorRecord;
};
export type OpenInput = { source_ref: string; locale?: string; kind?: 'cdn' };
export type Opened = Omit<LocalSource, 'scope'> & { source_ref: string };
export type Position = SelectionItem & { stamp: string };
export type DirectDelivery = {
  target: 'download' | 'directory';
  items: Position[];
  format: ExportFormat;
  sample_format?: SampleFormat;
  naming_language: Language;
  name_language?: Language | 'audio';
  organized?: boolean;
  group_type?: boolean;
  group_event?: boolean;
  unique_only?: boolean;
  filename?: string;
  zip?: boolean;
  /** 1.3，仅 download 且 delivery.partialZip 时，预览与提交同时显式请求部分交付。 */
  allowPartial?: boolean;
  submission: string;
};
export type DirectPreview = Omit<DirectDelivery, 'submission'>;
export type DeliveryPreview = {
  files: Filename[];
  archive?: string;
  skipped: number;
  /** 可隔离的规划失败。交付结果另给最终全集。 */
  failures?: DeliveryFailure[];
};
export type DeliveryInput = DirectDelivery | { target: 'task'; task: StartQuery };
export type DeliveryResult =
  | { status: 'download_started'; count: number; outcome?: undefined }
  | DeliveryReport
  | {
      status: 'written';
      count: number;
      results: ({ status: 'ok' | 'failed' | 'skipped' | 'cancelled'; name?: string } & ErrorRecord)[];
    }
  | { status: 'accepted'; task: Task };
export type Continuation = { request_ref: string; action: 'read' | 'write' };

/** 本机可选操作沿用实际字段，仅适配器关心 HTTP 路由和传输。 */
export type ExtensionName = Exclude<
  keyof Operations,
  'open' | 'details' | 'media' | 'pcm' | 'start' | 'preview' | 'waveform' | 'preview-save' | 'release'
>;
export type MethodName<S extends string> = S extends `${infer A}-${infer B}`
  ? `${A}${Capitalize<MethodName<B>>}`
  : S;
export type Extensions<Binary = Uint8Array> = {
  [K in ExtensionName as MethodName<K>]?: (
    input: Operations<Binary>[K]['input'],
    context: CallContext,
  ) => Promise<Operations<Binary>[K]['output']>;
};

export interface Backend<Binary = Uint8Array> {
  describe(context: CallContext): Promise<Description>;
  resources(input: { revision: string }, context: CallContext): Promise<Resources>;
  /** 仅在 riotCdn.versions 启用且新增清单时读取，顺序和渠道由当前后端提供。 */
  manifestVersions?(context: CallContext): Promise<ManifestVersions>;
  /** 仅在 riotCdn 声明时调用。检测保留原来源，open 成功后才切换。 */
  inspectManifest?(input: ManifestInput, context: CallContext): Promise<ManifestChoice>;
  /** 同时声明 preselection 和 riotCdn 时检测启动清单。 */
  inspectPreselection?(input: StartupManifest, context: CallContext): Promise<ManifestChoice>;
  /** 没有本机 setup 时必需。直接在点击或释放拖放的事件中调用。 */
  chooseSource?(input: ChooseInput, context: CallContext): Promise<SourceChoice | Authorization>;
  continueAction?(
    input: Continuation,
    context: CallContext,
  ): Promise<SourceChoice | DeliveryResult | Authorization>;
  /** 预备候选名单，保留当前目录和试听。候选句柄仅用于读图、确认或释放。 */
  prepareSource?(input: OpenInput, context: CallContext): Promise<PreparedSource>;
  preparedPortrait?(input: PreparedPortraitInput, context: CallContext): Promise<Binary>;
  discardPreparation?(input: { preparation: string }, context: CallContext): Promise<void>;
  open(input: OpenInput, context: CallContext): Promise<Opened>;
  details(input: TrackScope, context: CallContext): Promise<Details>;
  media(input: MediaQuery, context: CallContext): Promise<Directory | { unchanged: true; stamp: string }>;
  openPreview(input: PreviewInput, context: CallContext): PreviewSession;
  /** delivery.zip 启用时必需。预览不发起下载，也不占用提交编号。 */
  previewDelivery?(input: DirectPreview, context: CallContext): Promise<DeliveryPreview>;
  deliver(input: DeliveryInput, context: CallContext): Promise<DeliveryResult | Authorization>;
  extensions?: Extensions<Binary>;
  close(): void;
}
export interface Workbench {
  readonly ready: Promise<void>;
  close(): void;
}
