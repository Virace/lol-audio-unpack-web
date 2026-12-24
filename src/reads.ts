import type { Cancellation } from '../contract/v1';
import type { Notify } from './cdn/retry';
import { inherit, ReadGroup } from './cdn/feedback';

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
  inherit(combined, signals);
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
  private readonly group = new ReadGroup(this.controller.signal);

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
      const unsubscribe = this.group.subscribe(signal);
      const leave = () => {
        unsubscribe?.();
        if (--this.count === 0 && this.pending.size) this.abort();
      };
      const cancel = () => {
        leave();
        reject(new DOMException('读取已取消。', 'AbortError'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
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
    const result = Promise.resolve()
      .then(() => {
        readers.signal.throwIfAborted();
        return read(readers.signal);
      })
      .catch((error) => {
        readers.abort();
        if (cache.get(key)?.readers === readers) cache.delete(key);
        throw error;
      });
    task = { readers, result };
    cache.set(key, task);
  }
  return task.readers.wait(signal, task.result);
}

/** 容量仅约束已完成的结果。繁忙时不可因逐出正在执行的任务而发起相同的第二次读取。 */
export class ReadCache<K, V> {
  private pending = new Map<K, Shared<V>>();
  constructor(
    private capacity: number,
    private completed = new Map<K, V>(),
  ) {}

  has(key: K) {
    return this.completed.has(key) || this.pending.get(key)?.readers.signal.aborted === false;
  }

  ready(key: K) {
    return this.completed.has(key);
  }

  async get(
    key: K,
    signal: Cancellation | undefined,
    load: (signal: AbortSignal) => Promise<V>,
    keep: (value: V) => boolean = () => true,
  ): Promise<V> {
    signal?.throwIfAborted();
    if (this.completed.has(key)) {
      const value = this.completed.get(key)!;
      this.completed.delete(key);
      this.completed.set(key, value);
      return value;
    }
    return cached(this.pending, key, signal, async (shared) => {
      try {
        const value = await load(shared);
        shared.throwIfAborted();
        if (keep(value)) {
          this.completed.set(key, value);
          if (this.completed.size > this.capacity) this.completed.delete(this.completed.keys().next().value!);
        }
        return value;
      } finally {
        if (this.pending.get(key)?.readers.signal === shared) this.pending.delete(key);
      }
    });
  }

  clear() {
    for (const { readers } of this.pending.values()) readers.abort();
    this.pending.clear();
    this.completed.clear();
  }
}
