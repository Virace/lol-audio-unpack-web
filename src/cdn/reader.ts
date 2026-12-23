import ReaderWorker from './reader-worker.ts?worker';
import type { Command, Index, Open, Read, Reply } from './reader-worker';
import { failure } from './transport';
import { GameFiles } from '../game/files';

type Pending = (reply?: Reply) => void;

export class Reader {
  private worker = new ReaderWorker();
  private calls = new Map<number, Pending>();
  private next = 0;
  closed = false;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<Reply>) => this.calls.get(data.id)?.(data);
    this.worker.onerror = this.worker.onmessageerror = () => this.close();
  }

  open(open: Open, signal: AbortSignal) {
    return this.call<Index>({ id: ++this.next, open }, signal, [open.raw.buffer]);
  }

  read(read: Read, signal?: AbortSignal) {
    return this.call<Uint8Array<ArrayBuffer>>({ id: ++this.next, read }, signal);
  }

  private call<T extends Index | Uint8Array>(
    command: Command,
    signal?: AbortSignal,
    transfer: Transferable[] = [],
  ) {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.closed) throw failure('expired');
      const { id } = command;
      const cancel = () => {
        this.calls.delete(id);
        if ('open' in command) this.close();
        else this.worker.postMessage({ id, cancel: true } satisfies Command);
        reject(new DOMException('读取已取消。', 'AbortError'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const finish: Pending = (reply) => {
        signal?.removeEventListener('abort', cancel);
        this.calls.delete(id);
        if (!reply || 'error' in reply) reject(failure(reply?.error ?? 'unavailable'));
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

/** GAME 的根就是本机目录中的 Game。对外保留相同位置名，区间读取传回清单中的原名。 */
export class ManifestFiles extends GameFiles<{ name: string; size: bigint }> {
  override readonly remote = true;

  constructor(
    readonly reader: Reader,
    private index: Index,
  ) {
    super();
    this.rootName = 'Riot CDN · ' + index.manifest_id;
    for (const file of index.archives) this.register('Game/' + file.name, file);
  }

  async versions() {
    return { ...this.index.builds };
  }

  async open(path: string) {
    if (this.reader.closed) throw failure('expired');
    const item = this.lookup(path);
    const { size, name } = item.file;
    return {
      path: item.path,
      file: {
        size,
        readAt: (offset: bigint, length: number, signal?: AbortSignal) =>
          this.reader.read({ path: name, offset, length }, signal),
      },
    };
  }
}
