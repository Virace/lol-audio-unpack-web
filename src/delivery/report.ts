import type {
  DeliveryFailure,
  DeliveryReport,
  DeliveryStage,
  DirectPreview,
  Filename,
  Opened,
  Position,
} from '../../contract/v1';
import { pathOf } from './archive';

const reasons = {
  preparing: ['preparing', '无法重新打开或核实该组声音。'],
  locating: ['planning', '媒体位置或所选事件无效。'],
  filtering: ['planning', '无法核实独有音频。'],
  naming: ['planning', '无法确定导出路径。'],
  verifying: ['preparing', '未能确认原件仍可访问且未变化。'],
  reading: ['reading', '无法读取完整原件。'],
  original: ['preparing', '无法生成所选原件。'],
  converting: ['converting', '无法将原件转换成所选 WAV 格式。'],
  fragment: ['planning', '预加载片段只能下载原件。'],
} satisfies Record<string, [DeliveryStage, string]>;
export type Step = keyof typeof reasons;

// 不透传原异常、绝对路径、会话凭据或堆栈。只有已规划的相对成品路径可进入报告。
export function problem(
  client: Opened,
  item: Position,
  index: number,
  step: Step,
  cause: unknown,
  format: DirectPreview['format'],
  files?: Filename[],
): DeliveryFailure[] {
  const name = item.scope.champion ?? 'map:' + item.scope.map;
  const data = cause as { attempts?: number; readCode?: string } | undefined;
  const read = data?.readCode;
  const attempts = data?.attempts ?? 1;
  const [stage, error] = reasons[step];
  const common: DeliveryFailure = {
    index,
    version: /^(?:\d+\.){1,3}\d+/.exec(client.builds.content || client.builds.code)?.[0],
    object: /^[a-z0-9_:.-]+$/i.test(name) ? name : undefined,
    id: Number.isSafeInteger(item.id) ? item.id : undefined,
    stage,
    error_code: read && /^[a-z][a-z0-9_]{0,47}$/.test(read) ? read : 'delivery_' + step,
    error,
    attempts: Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1,
  };
  if (files?.length) {
    return files.map((file) => ({
      ...common,
      path: pathOf(file),
      format: file.suffix === '.wav' ? 'wav' : 'wem',
    }));
  }
  // 无法取得目录时还不知道事件副本的数量。按要求的每种格式各记录一个未规划输出。
  return format === 'both'
    ? [
        { ...common, format: 'wem' },
        { ...common, format: 'wav' },
      ]
    : [{ ...common, format }];
}

export function summary(succeeded: number, failures: DeliveryFailure[], skipped: number) {
  return { succeeded, failed: failures.length, skipped, failures };
}

export function result(
  succeeded: number,
  failures: DeliveryFailure[],
  skipped: number,
  report?: string,
): DeliveryReport {
  if (!succeeded) {
    if (!failures.length)
      return { status: 'failed', count: 0, outcome: 'empty', succeeded: 0, failed: 0, skipped };
    return {
      status: 'failed',
      count: 0,
      outcome: 'failed',
      succeeded: 0,
      failed: failures.length,
      skipped,
      failures,
    };
  }
  if (!failures.length)
    return { status: 'download_started', count: 1, outcome: 'complete', succeeded, failed: 0, skipped };
  return {
    status: 'download_started',
    count: 1,
    outcome: 'partial',
    ...summary(succeeded, failures, skipped),
    report,
  };
}
