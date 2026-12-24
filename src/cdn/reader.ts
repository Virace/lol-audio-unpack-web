import ReaderWorker from './reader-worker.ts?worker';
import type { Command, Index, Open, Prefetch, Read, Reply } from './reader-worker';
import { failure, type Role } from './transport';
import { GameFiles, plugin } from '../game/files';
import { batchOf } from '../reads';

type Pending = (reply?: Reply) => void;

export class Reader {
  private worker = new ReaderWorker();
  private calls = new Map<number, Pending>();
  private next = 0;
  closed = false;

  constructor(readonly role: Role) {
    this.worker.onmessage = ({ data }: MessageEvent<Reply>) => this.calls.get(data.id)?.(data);
    this.worker.onerror = this.worker.onmessageerror = () => this.close();
  }

  open(open: Omit<Open, 'role'>, signal: AbortSignal) {
    return this.call<Index>({ id: ++this.next, open: { ...open, role: this.role } }, signal, [open.raw.buffer]);
  }

  read(read: Read, signal?: AbortSignal) {
    return this.call<Uint8Array<ArrayBuffer>>({ id: ++this.next, read }, signal);
  }

  prefetch(read: Prefetch, signal: AbortSignal) {
    return this.call<void>({ id: ++this.next, read }, signal);
  }

  finishBatch(batch: number) {
    if (!this.closed) this.worker.postMessage({ id: ++this.next, finish: batch } satisfies Command);
  }

  private call<T extends Index | Uint8Array | void>(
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
      const cancel = () => {
        this.calls.delete(id);
        if ('open' in command) this.close();
        else this.worker.postMessage({ id, cancel: true } satisfies Command);
        reject(new DOMException('读取已取消。', 'AbortError'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const finish: Pending = (reply) => {
        if (reply && 'retry' in reply) {
          if (!batch?.closed) batch?.notify?.(reply.retry);
          return;
        }
        signal?.removeEventListener('abort', cancel);
        this.calls.delete(id);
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

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const finish of this.calls.values()) finish();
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
        prefetch: (ranges: Prefetch['ranges'], signal: AbortSignal) =>
          reader.prefetch({ path: name, ranges }, signal),
      },
    };
  }
}
