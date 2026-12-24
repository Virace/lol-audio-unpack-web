import type { Transfer } from './transfer';

// 部分版本分片会在收到 206 后继续传输十几秒。预算覆盖请求、正文和退避。
export const timeoutMs = 25_000;
export const retry = { attempts: 3, baseDelayMs: 250, budgetMs: 60_000 };

export type Notify = (retry: {
  attempt: number;
  maxAttempts: number;
  resource: 'bundle';
  error_code: string;
}) => void;

export function temporary(status: number) {
  return [429, 500, 502, 503, 504].includes(status);
}

export class Interrupted extends Error {
  constructor(
    readonly code: string,
    readonly after?: string | null,
  ) {
    super(code);
  }
}

function delay(attempt: number, after?: string | null) {
  const normal = Math.ceil(retry.baseDelayMs * 2 ** (attempt - 1) * (1 + Math.random() / 2));
  if (!after) return normal;
  const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
  return Number.isNaN(ms) ? normal : Math.max(normal, ms);
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// 只包住一次清单 GET，文件、RMAN 解析和 BundleSource 均不经过这里。
export async function fetchManifest(
  read: (signal: AbortSignal, transfer?: Transfer) => Promise<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
  observe?: (attempt: number) => Transfer,
) {
  const end = performance.now() + retry.budgetMs;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    const remaining = end - performance.now();
    if (remaining <= 0) throw new Interrupted('timeout');
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), Math.min(timeoutMs, remaining));
    let ms: number;
    const transfer = observe?.(attempt);
    try {
      const result = await read(AbortSignal.any([signal, timer.signal]), transfer);
      signal.throwIfAborted();
      if (timer.signal.aborted || performance.now() > end) throw new Interrupted('timeout');
      transfer?.finish('success');
      return result;
    } catch (cause) {
      if (signal.aborted) transfer?.finish('cancelled', 'cancelled');
      signal.throwIfAborted();
      let error: Interrupted;
      if (timer.signal.aborted || (cause instanceof DOMException && cause.name === 'TimeoutError'))
        error = new Interrupted('timeout');
      else if (cause instanceof Interrupted) error = cause;
      else if (cause instanceof TypeError || (cause instanceof DOMException && cause.name === 'NetworkError'))
        error = new Interrupted('network_error');
      else {
        transfer?.finish('failed');
        throw cause;
      }
      ms = delay(attempt, error.after);
      const stop = attempt >= retry.attempts || performance.now() + ms >= end;
      transfer?.finish(stop ? 'failed' : 'retry', error.code);
      if (stop) throw error;
    } finally {
      clearTimeout(timeout);
    }
    await wait(ms, signal);
  }
}
