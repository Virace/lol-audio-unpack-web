import { fetchBundles, type BundleSource, type Diagnostic, type ManifestError } from 'riotmanifest';
import type { Sample } from './feedback';
import { Transfer } from './transfer';
import { fetchRiot, type Role } from './transport';

type Entry = { transfer: Transfer; consumers: Set<number>; verified: boolean };

// 绑定按内容合并分片，requestId 对应一次实际区间，operationId 对应一次逻辑文件读取。
// 只在包内的 fetch 上计量正文，状态、范围、短读、解压和内容校验仍由绑定执行。
export class BundleFeedback {
  private active = new Map<number, Entry>();
  private sources = new WeakMap<AbortSignal, Transfer>();
  private hits = new Set<number>();
  readonly source: BundleSource;

  constructor(
    private role: Role,
    bundles: string,
    private notify: (id: number, event: Sample) => void,
    private observing: (id: number) => boolean,
  ) {
    const read = fetchBundles(bundles, {
      rangeCheck: 'content',
      fetch: async (url, options) => {
        const transfer = options?.signal && this.sources.get(options.signal);
        // 浏览器 HTTP 缓存可能让同一 URL 的不同 Range 排队。分片共享和复用交给绑定。
        const response = await fetchRiot(url, { ...options, cache: 'no-store' });
        if (!transfer) return response;
        transfer.headers(response);
        if (response.status !== 206 || !response.body) return response;
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else {
                transfer.receive(value.byteLength);
                controller.enqueue(value);
              }
            },
            cancel: (reason) => reader.cancel(reason),
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { status: response.status, headers: response.headers });
      },
    });
    this.source = (request) => {
      const entry = this.active.get(request.requestId);
      if (entry) this.sources.set(request.signal, entry.transfer);
      return read(request);
    };
  }

  record({ operationId, requestId, event, attempt, bundleId, bundleOffset, bundleLength, code }: Diagnostic) {
    const id = Number(operationId);
    if (!this.observing(id)) return;
    if (event === 'hit') {
      if (!this.hits.has(id)) {
        this.hits.add(id);
        this.notify(id, {
          role: this.role,
          outcome: 'cached',
          attempt: 1,
          received_bytes: 0,
          execution_id: crypto.randomUUID(),
        });
      }
      return;
    }
    if (requestId === undefined) return;
    const entry = this.active.get(requestId);
    if (event === 'request' || event === 'join') {
      if (entry) {
        if (!entry.consumers.has(id)) {
          entry.consumers.add(id);
          this.notify(id, entry.transfer.snapshot());
        }
      } else if (
        event === 'request' &&
        attempt &&
        bundleId !== undefined &&
        bundleOffset !== undefined &&
        bundleLength
      ) {
        const consumers = new Set([id]);
        const transfer = new Transfer(
          this.role,
          attempt,
          (sample) => {
            for (const consumer of consumers) this.notify(consumer, sample);
          },
          {
            bundle: bundleId.toString(16).toUpperCase().padStart(16, '0'),
            start: Number(bundleOffset),
            end: Number(bundleOffset + bundleLength - 1n),
          },
        );
        this.active.set(requestId, { transfer, consumers, verified: false });
      }
    } else if (entry) {
      if (event === 'retry') {
        entry.transfer.finish('retry', code);
        this.active.delete(requestId);
      } else if (event === 'response') entry.transfer.processing();
      else if (event === 'verified') entry.verified = true;
    }
  }

  finish(id: number, cancelled: boolean, error?: ManifestError) {
    this.hits.delete(id);
    for (const [requestId, { transfer, consumers, verified }] of this.active) {
      if (!consumers.has(id)) continue;
      if (cancelled || (error && requestId !== error.requestId && !verified)) {
        consumers.delete(id);
        if (consumers.size) continue;
        transfer.finish('cancelled', 'cancelled');
      } else if (error?.requestId === requestId) transfer.finish('failed', error.code);
      else transfer.finish('success');
      this.active.delete(requestId);
    }
  }
}
