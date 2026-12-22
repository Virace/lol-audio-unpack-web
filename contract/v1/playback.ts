import type { Position } from './index';
import type { ErrorRecord } from './operations';

/** item 是原始位置引用。save 仅请求在试听时额外保存原件，不授权覆盖或导出。 */
export type PreviewInput = { item: Position; save: boolean };

/** 未声明的扩展关闭。region 还需要 seek，设备选择还需浏览器支持。 */
export type PreviewCapabilities = {
  seek?: boolean;
  waveform?: boolean;
  region?: boolean;
  rate?: boolean;
  device?: boolean;
};

/** 试听时间用秒。尚未读到时长时用 null，采样率用 Hz。peaks 为等长时间分段的 0 到 1 峰值。 */
export type PreviewState = {
  phase: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'stopped' | 'failed' | 'blocked';
  position: number;
  duration: number | null;
  channels?: number;
  rate?: number;
  peaks?: number[];
  error?: ErrorRecord | Error;
};

export type PreviewRegion = { start: number; end: number };
export type PreviewSaveResult = { status: 'saved' | 'skipped' } | (ErrorRecord & { status: 'failed' });

/** 会话仅对应一个位置。所有控制都不改变交付范围。详见 playback.md。 */
export interface PreviewSession {
  /** 同步读取当前状态和媒体时钟，不触发解码、I/O 或通知。 */
  snapshot(): PreviewState;
  /** 状态变化时通知调用者重新读取 snapshot。返回取消订阅函数。 */
  subscribe(notify: () => void): () => void;
  play(): void | Promise<void>;
  pause(): void;
  stop(): void;
  release(): void;
  setVolume(value: number, muted: boolean): void;
  seek?(seconds: number): void;
  setRegion?(region?: PreviewRegion): void;
  setRate?(multiplier: number): void;
  setLoop?(enabled: boolean): void;
  setDevice?(id: string): Promise<void>;
  /** 请求保存时在会话创建时提供。播放结束或切条后，已受理的保存仍须单独报告。 */
  readonly saved?: Promise<PreviewSaveResult>;
}
