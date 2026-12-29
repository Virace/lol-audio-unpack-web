import type { Empty, Operation } from './operations';
import type { ErrorRecord } from './wire-catalog';

export type LauRoute = 'github' | 'cnb' | `preset-${string}` | 'custom';
type RouteChoice = { id: Exclude<LauRoute, 'custom'>; prefix?: never } | { id: 'custom'; prefix: string };
type UpdateChannel = 'stable' | 'preview';
export type LauUpdateSettings = { revision: string } & (
  | { auto_check: boolean; route?: RouteChoice; channel?: UpdateChannel }
  | { auto_check?: boolean; route: RouteChoice; channel?: UpdateChannel }
  | { auto_check?: boolean; route?: RouteChoice; channel: UpdateChannel }
);
export type LauUpdateTarget = { revision: string; version: string };
export type LauUpdateReminder = LauUpdateTarget & { action: 'later' | 'skip' | 'reset' };

type UpdateError<Code extends string> = Required<Pick<ErrorRecord, 'error' | 'error_params'>> & {
  error_code: Code;
};
type Failure = UpdateError<
  'lau_update_failed' | 'lau_update_expired' | 'lau_update_invalid' | 'lau_update_rollback' | 'lau_update_missing'
>;
type WithoutAsset = { release: null; asset: null };
type UpdateResult =
  | (WithoutAsset &
      (
        | { phase: 'checking'; result: null; error: null }
        | { phase: 'idle'; result: null | 'up_to_date' | 'no_match'; error: null }
        | { phase: 'idle'; result: 'offline'; error: UpdateError<'lau_update_offline'> }
        | { phase: 'idle'; result: 'failed'; error: Failure }
      ))
  | {
      phase: 'idle';
      result: 'available';
      stale: false;
      error: null;
      release: { version: string; published_at: string; summary: string; notes_available: boolean };
      asset: { filename: string; bytes: number; sha256: string; download_url: string };
    };

/** revision 只用于比较本机状态是否相同。所有时间为 UTC 秒，未设置的值显式返回 null。 */
export type LauUpdateStatus = UpdateResult & {
  revision: string;
  last_success_at: string | null;
  stale: boolean;
  auto_check: boolean;
  channel: UpdateChannel;
  platform: 'win-amd64' | 'linux-x86_64' | 'macos-arm64';
  /** 便携包同时提供 lau 与 lau-web。此值表示完整能力，不拼入文件名。 */
  package: 'full';
  route: {
    selected: LauRoute;
    prefix: string | null;
    options: ({ id: Exclude<LauRoute, 'custom'>; preview: string } | { id: 'custom'; preview: string | null })[];
  };
  reminder: { skipped_version: string | null; remind_after: string | null };
};

export interface LauUpdateOperations {
  'lau-update-status': Operation<Empty, LauUpdateStatus>;
  'check-lau-update': Operation<Empty, Extract<LauUpdateStatus, { phase: 'checking' }>>;
  'lau-update-notes': Operation<LauUpdateTarget, { text: string }>;
  'lau-update-settings': Operation<LauUpdateSettings, LauUpdateStatus>;
  'lau-update-reminder': Operation<LauUpdateReminder, LauUpdateStatus>;
}
