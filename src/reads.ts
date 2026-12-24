import type { Cancellation } from '../contract/v1';
import type { Notify } from './cdn/retry';

// 读取的归属跟随本次调用的取消信号。共享索引上同时进行的试听和其他交付不共用失败记录。
type Batch = {
  id: number;
  notify?: Notify;
  readers: Set<{ finishBatch(id: number): void }>;
  closed: boolean;
};
let nextBatch = 0;
const batches = new WeakMap<Cancellation, Batch>();

export function beginReads(signal: AbortSignal, notify?: Notify) {
  const batch: Batch = { id: ++nextBatch, notify, readers: new Set(), closed: false };
  batches.set(signal, batch);
  return () => {
    batch.closed = true;
    batches.delete(signal);
    for (const reader of batch.readers) reader.finishBatch(batch.id);
    batch.readers.clear();
    batch.notify = undefined;
  };
}

export function batchOf(signal?: Cancellation) {
  const batch = signal && batches.get(signal);
  if (batch && !batch.closed) return batch;
}

export function readSignal(...signals: AbortSignal[]) {
  const combined = AbortSignal.any(signals);
  for (const signal of signals) {
    const batch = batchOf(signal);
    if (batch) {
      batches.set(combined, batch);
      break;
    }
  }
  return combined;
}

// 等待者各自响应取消。最后一人离开时终止仍在读取的区间。
export class Readers {
  constructor(source?: Cancellation) {
    const batch = batchOf(source);
    if (batch) batches.set(this.signal, batch);
  }

  get busy() {
    return this.count > 0;
  }
  private count = 0;
  private pending = new Set<Promise<unknown>>();
  private readonly controller = new AbortController();

  get signal() {
    return this.controller.signal;
  }

  abort() {
    this.controller.abort();
  }

  wait<T>(signal: Cancellation | undefined, result: Promise<T>) {
    this.pending.add(result);
    this.count++;
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        if (--this.count === 0 && this.pending.size) this.abort();
      };
      const cancel = () => {
        leave();
        reject(new DOMException('读取已取消。', 'AbortError'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const finish = () => {
        signal?.removeEventListener('abort', cancel);
        this.pending.delete(result);
        if (!signal?.aborted) leave();
      };
      result.finally(finish).then(resolve, reject);
    });
  }
}

export type Shared<T> = { readers: Readers; result: Promise<T> };

// 缓存成功结果，取消后立即重试时，迟到的失败不能删掉新读取。
export function cached<K, T>(
  cache: Pick<Map<K, Shared<T>>, 'get' | 'delete'> & { set(key: K, value: Shared<T>): void },
  key: K,
  signal: Cancellation | undefined,
  read: (signal: AbortSignal) => Promise<T>,
) {
  signal?.throwIfAborted();
  let task = cache.get(key);
  if (!task || task.readers.signal.aborted) {
    const readers = new Readers(signal);
    const result = read(readers.signal).catch((error) => {
      readers.abort();
      if (cache.get(key)?.readers === readers) cache.delete(key);
      throw error;
    });
    task = { readers, result };
    cache.set(key, task);
  }
  return task.readers.wait(signal, task.result);
}
