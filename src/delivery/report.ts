import type {
  DeliveryFailure,
  DeliveryReport,
  DeliveryStage,
  DirectPreview,
  Filename,
  Language,
  Opened,
  Position,
} from '../../contract/v1';
import { pathOf } from './archive';

// 失败原因按请求语言给出，与配音和文件命名语言独立。页面和 ZIP 使用同一份明细。
const reasons = {
  preparing: ['preparing', '无法重新打开或核实该组声音。', 'Could not reopen or verify this group of sounds.'],
  locating: ['planning', '媒体位置或所选事件无效。', 'The media location or selected event is invalid.'],
  filtering: ['planning', '无法核实独有音频。', 'Could not determine whether this sound is unique.'],
  naming: ['planning', '无法确定导出路径。', 'Could not determine the export path.'],
  verifying: [
    'preparing',
    '未能确认原件仍可访问且未变化。',
    'Could not verify that the original is still accessible and unchanged.',
  ],
  reading: ['reading', '无法读取完整原件。', 'Could not read the complete original file.'],
  original: ['preparing', '无法生成所选原件。', 'Could not prepare the original file for download.'],
  converting: [
    'converting',
    '无法将原件转换成所选 WAV 格式。',
    'Could not convert the original to the selected WAV format.',
  ],
  fragment: [
    'planning',
    '预加载片段只能下载原件。',
    'Preloaded fragments are only available in their original format.',
  ],
} satisfies Record<string, [DeliveryStage, string, string]>;
export type Step = keyof typeof reasons;

const readErrors = new Map<string, Record<Language, string>>([
  ['short_read', { zh: '收到的分片数据不完整。', en: 'The downloaded chunk was incomplete.' }],
  ['timeout', { zh: '读取分片超时。', en: 'The chunk request timed out.' }],
  ['network_error', { zh: '网络错误导致分片读取失败。', en: 'A network error interrupted the chunk request.' }],
  ['http_status', { zh: '服务器未能返回请求的分片。', en: 'The server did not return the requested chunk.' }],
]);

// 不透传原异常、绝对路径、会话凭据或堆栈。只有已规划的相对成品路径可进入报告。
export function problem(
  client: Opened,
  language: Language,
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
  const [stage, zh, en] = reasons[step];
  const error = (read ? readErrors.get(read)?.[language] : undefined) ?? (language === 'en' ? en : zh);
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
