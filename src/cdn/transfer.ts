import type { Sample } from './feedback';
import type { Role } from './transport';

type Reason = NonNullable<Sample['reason']>;
type Outcome = 'success' | 'retry' | 'failed' | 'cancelled';
type Range = Pick<Sample, 'bundle' | 'start' | 'end'>;

export function fault(code?: string, status?: number): Reason {
  if (code === 'timeout') return 'timeout';
  if (code === 'cancelled' || code === 'closed') return 'caller';
  if (status && status !== 206 && status !== 200) return 'http';
  if (code === 'http_status' || code === 'range_ignored') return 'http';
  if (!status || code === 'short_read' || code === 'network_error') return 'network';
  return 'invalid';
}

/** 一次物理尝试。只累计实际消费的正文，不计声明大小、解压长度和未读的错误响应。 */
export class Transfer {
  private sample: Sample;
  private done = false;

  constructor(
    role: Role,
    attempt: number,
    private send: (sample: Sample) => void,
    range?: Range,
  ) {
    this.sample = {
      role,
      ...range,
      execution_id: crypto.randomUUID(),
      attempt,
      received_bytes: 0,
      outcome: 'started',
    };
    send({ ...this.sample });
  }

  snapshot() {
    return { ...this.sample, outcome: 'started' as const };
  }

  headers(response: Response) {
    if (this.done) return;
    // 手动重定向与不透明响应没有可供诊断的 HTTP 状态。
    if (response.status > 0) this.sample.status = response.status;
    this.send({ ...this.sample, outcome: 'receiving' });
  }

  receive(length: number) {
    if (this.done) return;
    this.sample.received_bytes += length;
    // 即使下一个数据块尚未到达就取消，也要能在主线程核对已收到的正文。
    // 工作台回调在汇总全部订阅者的读数后限频。
    this.send({ ...this.sample, outcome: 'receiving' });
  }

  processing() {
    if (!this.done) this.send({ ...this.sample, outcome: 'processing' });
  }

  finish(outcome: Outcome, code?: string) {
    if (this.done) return;
    this.done = true;
    const reason = outcome === 'success' ? undefined : fault(code, this.sample.status);
    this.send({ ...this.sample, outcome, ...(reason && { reason }) });
  }
}
