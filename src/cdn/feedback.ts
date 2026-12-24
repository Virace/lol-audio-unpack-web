import type { CallContext, Cancellation, ReadProgress, ReadTrace } from '../../contract/v1';
import { retry } from './retry';

// Worker 与页面只传可公开的物理读数。业务请求号保留在页面，不参与 URL、索引或缓存键。
export type Sample = Omit<ReadTrace, 'request_id' | 'outcome'> & {
  outcome: ReadTrace['outcome'] | 'receiving' | 'processing';
  storage?: ReadProgress['storage'];
};
type Notify = (sample: Sample, traceOnly?: boolean) => void;
type Priority = boolean | 'portrait';
type Listener = { background: Priority; notify?: Notify; group?: ReadGroup };
const listeners = new WeakMap<Cancellation, Listener>();
const reasons = new WeakMap<object, 'source' | 'closed'>();
export const listener = (signal?: Cancellation) => (signal ? listeners.get(signal) : undefined);
export const ongoing = ({ outcome }: Sample) =>
  outcome === 'started' || outcome === 'receiving' || outcome === 'processing';

// AbortSignal.any 会传递原始原因。只识别后端产生的取消，不把外部传入的异常内容写进诊断。
export function stopReading(controller: AbortController, reason: 'source' | 'closed' = 'source') {
  if (controller.signal.aborted) return;
  const error = new DOMException('来源已变化。', 'AbortError');
  reasons.set(error, reason);
  controller.abort(error);
}
export const stoppedBy = (signal?: Cancellation) =>
  reasons.get((signal as AbortSignal | undefined)?.reason) ?? 'caller';

export function inherit(target: AbortSignal, sources: AbortSignal[]) {
  for (let i = sources.length - 1; i >= 0; i--) {
    const parent = listener(sources[i]);
    if (parent) {
      listeners.set(target, parent);
      break;
    }
  }
}

function send<T>(callback: ((event: T) => void) | undefined, event: T) {
  if (typeof callback !== 'function') return;
  try {
    void Promise.resolve(callback(event)).catch(() => {});
  } catch {
    // 展示层失败不影响实际的读取、交付或取消。
  }
}

function feedback({ request_id, onReadProgress, onReadTrace, signal }: CallContext): Notify {
  let sequence = 0;
  let received_bytes = 0;
  let lastBody = performance.now();
  const active = new Map<string, number>();
  const done = new Set<string>();
  const notices = new Set<string>();
  function progress(fields: Omit<ReadProgress, 'request_id' | 'sequence' | 'received_bytes'>) {
    if (!signal.aborted) send(onReadProgress, { request_id, sequence: ++sequence, received_bytes, ...fields });
  }
  progress({ phase: 'waiting' });
  return (sample, traceOnly) => {
    const { execution_id, role, attempt, storage, outcome, received_bytes: bytes, ...detail } = sample;
    // 预取后数百个逻辑条目可能都命中同一缓存。一次调用中每个角色、每一层只提示一次。
    if (outcome === 'cached' || storage) {
      const key = role + '/' + storage;
      if (notices.has(key)) return;
      notices.add(key);
    }
    if (done.has(execution_id)) return;
    const previous = active.get(execution_id);
    if (bytes < (previous ?? 0)) return;
    received_bytes += bytes - (previous ?? 0);
    if (ongoing(sample)) active.set(execution_id, bytes);
    else {
      active.delete(execution_id);
      // 同一物理响应可唤醒同一个调用中的多个逻辑读者，后到的副本不重复计数。
      done.add(execution_id);
      if (done.size > 256) done.delete(done.values().next().value!);
    }
    if (outcome !== 'receiving' && outcome !== 'processing' && (outcome !== 'started' || previous === undefined)) {
      send(onReadTrace, { request_id, execution_id, role, attempt, outcome, received_bytes: bytes, ...detail });
    }
    if (traceOnly) return;
    if (outcome === 'receiving') {
      const now = performance.now();
      if (bytes === previous || (previous && now - lastBody < 100)) return;
      lastBody = now;
    }
    if (
      outcome === 'cancelled' ||
      (outcome === 'started' && previous !== undefined) ||
      (outcome === 'success' && detail.bundle && bytes === previous)
    )
      return;
    const totals = { role, execution_id, execution_bytes: bytes };
    if (storage === 'memory') progress({ ...totals, phase: 'processing', storage });
    else if (outcome === 'cached') progress({ ...totals, phase: 'cached', cached: true, storage });
    else if (outcome === 'retry')
      progress({ ...totals, phase: 'retrying', attempt: attempt + 1, max_attempts: retry.attempts });
    else if (outcome === 'started' || outcome === 'receiving')
      progress({ ...totals, phase: 'reading', attempt, max_attempts: retry.attempts });
    else progress({ ...totals, phase: 'processing' });
  };
}

/** 工作台可能为多个调用复用一个取消信号。另建调用作用域，避免进度被后一次调用覆盖。 */
export function observed(context: CallContext, background: Priority = false) {
  const signal = AbortSignal.any([context.signal as AbortSignal]);
  const notify = context.onReadProgress || context.onReadTrace ? feedback(context) : undefined;
  listeners.set(signal, { background, notify });
  return { ...context, signal };
}

export function cacheNotice(
  signal: Cancellation | undefined,
  role: Sample['role'],
  storage?: ReadProgress['storage'],
) {
  listener(signal)?.notify?.({
    role,
    execution_id: crypto.randomUUID(),
    attempt: 1,
    received_bytes: 0,
    ...(storage === 'memory'
      ? { outcome: 'failed', reason: 'storage', storage: 'memory' }
      : { outcome: 'cached', storage }),
  });
}

/** 共享读取只传递进行中响应，订阅者得到各自的请求号与取消结果。 */
export class ReadGroup {
  private subscribers = new Map<Listener, number>();
  private active = new Map<string, Sample>();
  private workers = new Set<WorkerReads>();

  constructor(signal: AbortSignal) {
    const group = this;
    listeners.set(signal, {
      group,
      get background() {
        if (!group.subscribers.size) return false;
        let priority: Priority = 'portrait';
        for (const sub of group.subscribers.keys()) {
          const next = sub.background;
          if (!next) return false;
          if (next === true) priority = true;
        }
        return priority;
      },
      notify: (sample) => {
        if (ongoing(sample)) this.active.set(sample.execution_id, sample);
        else this.active.delete(sample.execution_id);
        for (const sub of this.subscribers.keys()) sub.notify?.(sample);
      },
    });
  }

  follow(worker: WorkerReads, active: boolean) {
    if (active) this.workers.add(worker);
    else this.workers.delete(worker);
    return this.subscribers.keys();
  }

  subscribe(signal?: Cancellation) {
    const sub = listener(signal);
    if (!sub) return;
    const count = this.subscribers.get(sub) ?? 0;
    this.subscribers.set(sub, count + 1);
    if (!count) {
      for (const worker of this.workers) worker.join(sub);
      for (const sample of this.active.values()) sub.notify?.({ ...sample, outcome: 'started' });
    }
    return () => {
      const remaining = this.subscribers.get(sub)! - 1;
      if (remaining) this.subscribers.set(sub, remaining);
      else {
        this.subscribers.delete(sub);
        for (const worker of this.workers) worker.leave(sub, signal);
        if (signal?.aborted)
          for (const sample of this.active.values())
            sub.notify?.({ ...sample, outcome: 'cancelled', reason: stoppedBy(signal) });
      }
    };
  }
}

/** 每次派往 Worker 的调用都跟随实际订阅链。取消时业务立即退出，诊断单独收完已排队的响应。 */
export class WorkerReads {
  private active = new Map<string, Sample>();
  private subscribers = new Map<Listener, number>();
  private retiring = new Map<Listener, { until: number; reason: Sample['reason'] }>();
  private sequence = 0;
  private waiting = false;

  constructor(
    signal: AbortSignal | undefined,
    private sync: (until: number) => void,
  ) {
    const owner = listener(signal);
    if (owner) this.join(owner);
  }

  join(sub: Listener) {
    const count = this.subscribers.get(sub) ?? 0;
    this.subscribers.set(sub, count + 1);
    if (count) return;
    this.retiring.delete(sub);
    if (sub.group) {
      for (const child of sub.group.follow(this, true)) this.join(child);
    } else {
      for (const sample of this.active.values()) sub.notify?.({ ...sample, outcome: 'started' });
    }
  }

  leave(sub: Listener, signal?: Cancellation) {
    const count = this.subscribers.get(sub);
    if (!count) return;
    if (count > 1) {
      this.subscribers.set(sub, count - 1);
      return;
    }
    this.subscribers.delete(sub);
    if (sub.group) {
      for (const child of sub.group.follow(this, false)) this.leave(child, signal);
    } else if (signal?.aborted && sub.notify) {
      // 如果底层读取仍由他人继续，用同一个 Worker 的回执划分退出前后的消息。
      // 最后一人退出会同步取消命令，届时直接等这次调用的终态。
      this.retiring.set(sub, { until: ++this.sequence, reason: stoppedBy(signal) });
      if (this.retiring.size > 64) this.synced(this.sequence - 64);
      if (this.waiting) return;
      this.waiting = true;
      queueMicrotask(() => {
        this.waiting = false;
        if (this.retiring.size) this.sync(this.sequence);
      });
    }
  }

  record(sample: Sample, traceOnly: boolean) {
    if (ongoing(sample)) this.active.set(sample.execution_id, sample);
    else this.active.delete(sample.execution_id);
    for (const sub of this.subscribers.keys()) if (!sub.group) sub.notify?.(sample, traceOnly);
    if (sample.outcome !== 'cached') for (const sub of this.retiring.keys()) sub.notify?.(sample, true);
  }

  synced(until: number) {
    for (const [sub, pending] of this.retiring) {
      if (pending.until > until) continue;
      this.retiring.delete(sub);
      for (const sample of this.active.values())
        sub.notify?.({ ...sample, outcome: 'cancelled', reason: pending.reason }, true);
    }
  }

  finish(reason: Sample['reason']) {
    this.synced(this.sequence);
    for (const sample of this.active.values()) this.record({ ...sample, outcome: 'cancelled', reason }, true);
    for (const sub of this.subscribers.keys()) sub.group?.follow(this, false);
    this.subscribers.clear();
    this.retiring.clear();
    this.active.clear();
  }
}
