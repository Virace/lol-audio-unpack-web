/** API 1.3 浏览器下载扩展。预览与提交分别拥有一次请求，回报均为本阶段快照。 */
export type DeliveryStage = 'planning' | 'preparing' | 'reading' | 'converting' | 'packing' | 'finalizing';

export type DeliveryProgress = {
  stage: DeliveryStage;
  unit: 'positions' | 'files';
  /** 已处理量包含本阶段失败项。不同阶段或单位之间不能累加。 */
  processed: number;
  total?: number;
  failed?: number;
  /** 独有筛选排除的位置数，不计入文件失败数。 */
  skipped?: number;
  /** 可直接显示的对象名或相对路径。 */
  current?: string;
  /** attempt 和 maxAttempts 都含首次读取。重试不增加 processed。 */
  retry?: { attempt: number; maxAttempts: number; resource?: string; error_code?: string };
};

/** 每个失败的目标音频一份。index 指向原请求 items，不能用媒体 ID 反查位置。 */
export type DeliveryFailure = {
  index: number;
  version?: string;
  object?: string;
  id?: number;
  format?: 'wem' | 'wav';
  path?: string;
  stage: DeliveryStage;
  attempts?: number;
  error_code: string;
  error: string;
  error_params?: object;
};

/** count 是触发下载的次数。succeeded 和 failed 按音频文件计，均排除报告。 */
export type DeliveryReport = { skipped: number } & (
  | {
      status: 'download_started';
      count: 1;
      outcome: 'complete';
      succeeded: number;
      failed: 0;
      failures?: [];
    }
  | {
      status: 'download_started';
      count: 1;
      outcome: 'partial';
      succeeded: number;
      failed: number;
      failures: DeliveryFailure[];
      /** ZIP 内实际的失败清单相对路径。 */
      report?: string;
    }
  | {
      status: 'failed';
      count: 0;
      outcome: 'failed';
      succeeded: 0;
      failed: number;
      failures: DeliveryFailure[];
    }
  | { status: 'failed'; count: 0; outcome: 'empty'; succeeded: 0; failed: 0; failures?: [] }
);
