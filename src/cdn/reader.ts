import ReaderWorker from './reader-worker.ts?worker';
import type { Command, Index, Open, Prefetch, Read, Reply } from './reader-worker';
import { failure, type Role } from './transport';
import { smallPortrait } from './storage';
import { listener, stoppedBy, WorkerReads, type Sample } from './feedback';
import { GameFiles, plugin, type ChunkCost } from '../game/files';
import { batchOf } from '../reads';

type Pending = (reply?: Reply) => void;

export class Reader {
  private worker = new ReaderWorker();
  private calls = new Map<number, Pending>();
  private draining = new Set<Pending>();
  private queued = new Map<() => void, number>();
  private foreground = 0;
  private background = 0;
  private next = 0;
  closed = false;

  constructor(readonly role: Role) {
    this.worker.onmessage = ({ data }: MessageEvent<Reply>) => this.calls.get(data.id)?.(data);
    this.worker.onerror = this.worker.onmessageerror = () => {
      this.close();
      for (const finish of this.calls.values()) finish();
    };
  }

  open(open: Omit<Open, 'role'>, signal: AbortSignal) {
    return this.call<Index>({ id: ++this.next, open: { ...open, role: this.role } }, signal, [open.raw.buffer]);
  }

  async read(read: Read, signal?: AbortSignal) {
    // 后台读只占部分窗口。前台到达后先停止派发新的后台请求，不打断已共享的区间。
    const low = listener(signal)?.background;
    const limit = this.role === 'GAME' ? 2 : low === 'portrait' && read.length <= smallPortrait ? 24 : 6;
    if (low && (this.foreground || this.background >= limit)) {
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        if (this.closed) throw failure('expired', 'zh', this.role);
        const cancel = () => {
          this.queued.delete(start);
          reject(signal?.reason);
        };
        const start = () => {
          this.queued.delete(start);
          signal?.removeEventListener('abort', cancel);
          this.background++;
          resolve();
        };
        this.queued.set(start, limit);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    } else if (low) this.background++;
    else this.foreground++;
    try {
      return await this.call<Uint8Array<ArrayBuffer>>({ id: ++this.next, read }, signal);
    } finally {
      if (low) this.background--;
      else this.foreground--;
      if (!this.foreground) for (const [start, budget] of this.queued) if (this.background < budget) start();
    }
  }

  plan(plan: Prefetch, signal: AbortSignal) {
    return this.call<ChunkCost[]>({ id: ++this.next, plan }, signal);
  }

  prefetch(read: Prefetch, signal: AbortSignal) {
    return this.call<void>({ id: ++this.next, read }, signal);
  }

  finishBatch(batch: number) {
    if (!this.closed) this.worker.postMessage({ id: ++this.next, finish: batch } satisfies Command);
  }

  private call<T extends Index | Uint8Array | ChunkCost[] | void>(
    command: Command,
    signal?: AbortSignal,
    transfer: Transferable[] = [],
  ) {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.closed) throw failure('expired', 'zh', this.role);
      const batch = batchOf(signal);
      if (batch && 'read' in command) {
        batch.readers.add(this);
        command.batch = batch.id;
      }
      const { id } = command;
      let cancelled: Sample['reason'];
      let lastSync = 0;
      let timer: number | undefined;
      // 异常 Worker 不能无限保留已经退出的回调。正常路径由同通道回执收尾。
      function guard() {
        timer ??= setTimeout(() => {
          timer = undefined;
          if (cancelled) finish();
          else reads?.synced(lastSync);
        }, 2000);
      }
      const sync = (until: number) => {
        if (cancelled || !this.calls.has(id)) return;
        lastSync = until;
        guard();
        try {
          this.worker.postMessage({ id, sync: until } satisfies Command);
        } catch {
          reads?.synced(until);
        }
      };
      const reads = !('plan' in command) && listener(signal)?.notify ? new WorkerReads(signal, sync) : undefined;
      command.observe = !!reads;
      const cancel = () => {
        if (cancelled) return;
        cancelled = this.closed ? 'closed' : stoppedBy(signal);
        signal?.removeEventListener('abort', cancel);
        reject(new DOMException('读取已取消。', 'AbortError'));
        try {
          this.worker.postMessage({ id, cancel: true } satisfies Command);
          if (reads) {
            this.draining.add(finish);
            if (this.draining.size > 128) this.draining.values().next().value!();
            guard();
            return;
          }
        } catch {
          // 无法再向 Worker 发消息时，只结束已经观察到的读取。
        }
        finish();
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const finish: Pending = (reply) => {
        if (reply && 'sample' in reply) {
          reads?.record(reply.sample, !!cancelled);
          return;
        }
        if (reply && 'sync' in reply) {
          if (!cancelled && reply.sync === lastSync) {
            clearTimeout(timer);
            timer = undefined;
          }
          reads?.synced(reply.sync);
          return;
        }
        if (reply && 'retry' in reply) {
          if (!cancelled && !batch?.closed) batch?.notify?.(reply.retry);
          return;
        }
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.calls.delete(id);
        this.draining.delete(finish);
        reads?.finish(cancelled ?? (this.closed ? 'closed' : 'source'));
        if (this.closed && !this.calls.size) this.worker.terminate();
        if (cancelled) return;
        if (!reply || 'error' in reply)
          reject(Object.assign(failure(reply?.error ?? 'unavailable', 'zh', this.role), reply?.detail));
        else resolve(reply.value as T);
      };
      this.calls.set(id, finish);
      try {
        this.worker.postMessage(command, transfer);
      } catch {
        finish();
      }
    });
  }

  close(drainOpen = false) {
    if (this.closed) return;
    this.closed = true;
    for (const start of this.queued.keys()) start();
    if (!this.calls.size) this.worker.terminate();
    // 未交给工作台的索引在检测取消时仍可收到已发出的诊断。挂载关闭要立即释放。
    else if (!drainOpen || !this.draining.size) for (const finish of this.calls.values()) finish();
  }
}

export type Source = { reader: Reader; index: Index };

/** 只拼接逻辑目录。每个文件都由登记它的清单按原名读取，两个角色不能互相补位。 */
export class ManifestFiles extends GameFiles<{ reader: Reader; name: string; size: bigint }> {
  override readonly remote = true;

  constructor(
    readonly game: Source,
    readonly lcu?: Source,
  ) {
    super();
    this.rootName = 'Riot CDN · ' + game.index.manifest_id;
    for (const file of game.index.archives) this.register('Game/' + file.name, { reader: game.reader, ...file });
    if (lcu) {
      this.rootName += ' + ' + lcu.index.manifest_id;
      this.assets = plugin;
      for (const file of lcu.index.archives) this.register(file.name, { reader: lcu.reader, ...file });
    }
  }

  get closed() {
    return this.game.reader.closed || !!this.lcu?.reader.closed;
  }

  async versions() {
    return { ...this.game.index.builds };
  }

  mapWadBytes(base: string, voice: string) {
    const bytes = Number(this.lookup(base).file.size + this.lookup(voice).file.size);
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
  }

  async open(path: string) {
    if (this.closed) throw failure('expired');
    const item = this.lookup(path);
    const { size, name, reader } = item.file;
    return {
      path: item.path,
      file: {
        size,
        readAt: (offset: bigint, length: number, signal?: AbortSignal) =>
          reader.read({ path: name, offset, length }, signal),
        plan: (ranges: Prefetch['ranges'], signal: AbortSignal) => reader.plan({ path: name, ranges }, signal),
        prefetch: (ranges: Prefetch['ranges'], signal: AbortSignal) =>
          reader.prefetch({ path: name, ranges }, signal),
      },
    };
  }
}
