import type { CallContext, DeliveryProgress, DeliveryStage } from '../../contract/v1';
import type { Check } from '../game/archives';
import type { Notify } from '../cdn/retry';

// 每个回调只属于本次预览或提交。对象和取消信号留在调用端，不进业务参数或 Worker。
export class Feedback {
  private state?: DeliveryProgress;
  private reported = -1;
  private last = 0;
  private nextFrame = performance.now() + 20;
  readonly retry?: Notify;

  constructor(
    private ctx: CallContext,
    private check: Check,
  ) {
    if (typeof ctx.onProgress === 'function') this.retry = (retry) => this.flush(retry);
  }

  start(stage: DeliveryStage, total: number) {
    this.check();
    this.flush();
    this.state = {
      stage,
      unit: stage === 'packing' || stage === 'finalizing' ? 'files' : 'positions',
      processed: 0,
      total,
      failed: 0,
      skipped: 0,
    };
    this.reported = -1;
    this.flush();
  }

  async advance(result: 'ok' | 'failed' | 'skipped' = 'ok') {
    const row = this.state!;
    row.processed++;
    if (result !== 'ok') row[result] = (row[result] ?? 0) + 1;
    const now = performance.now();
    if (this.ctx.onProgress && now - this.last >= 200) this.flush();
    if (now >= this.nextFrame) {
      // 连续命中缓存也要让出事件循环，确保界面有机会绘制和取消。
      await (globalThis.scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0)));
      this.nextFrame = performance.now() + 20;
    }
    this.check();
  }

  flush(retry?: DeliveryProgress['retry']) {
    const row = this.state;
    const send = this.ctx.onProgress;
    if (!row || typeof send !== 'function' || (!retry && this.reported === row.processed)) return;
    // Worker 的重试通知可能在取消后排队，不可从异步消息处理器抛出异常。
    if (this.ctx.signal.aborted || this.check.signal.aborted) return;
    try {
      void Promise.resolve(send({ ...row, ...(retry && { retry }) })).catch(() => {});
    } catch {
      // 反馈区监听器故障不改变读取或下载结果。
    }
    this.reported = row.processed;
    this.last = performance.now();
    if (!retry) this.check();
  }

  finalized() {
    // 归档收尾和来源复核全部通过后，才确认整包中的音频输出。
    this.state!.processed = this.state!.total!;
    this.flush();
  }
}
