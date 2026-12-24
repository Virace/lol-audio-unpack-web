import type { Cancellation } from '../contract/v1';

// 等待者各自响应取消。最后一人离开时终止仍在读取的区间。
export class Readers {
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
    const readers = new Readers();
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
