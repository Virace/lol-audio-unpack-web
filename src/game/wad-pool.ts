import type { EntryWindow, Wad, WadEntry, Wads } from 'league-tools-web';
import { batchOf, ReadCache, Readers } from '../reads';
import type { GameSource } from './files';
import type { LcuCache } from '../cdn/assets';

type Access = { start: bigint; end: bigint; signal: AbortSignal; done: Promise<void> };

// 绑定的区间接口只接收 offset 和 length。按 WAD 中的压缩区间关联实际的调用，
// 同包不同条目仍可并行；有物理重叠的读按次序使用绑定，避免把取消或计量串给另一方。
export class WadFile {
  private active = new Set<Access>();
  private loading = new ReadCache<number | string, Uint8Array>(0);
  wad!: Wad;

  constructor(
    readonly input: GameSource,
    private remote: boolean,
  ) {}

  async open(wads: Wads, options: Parameters<Wads['open']>[1], signal: AbortSignal, cache?: LcuCache) {
    const { input } = this;
    const read = async (offset: bigint, length: number) => {
      signal.throwIfAborted();
      return input.readAt(offset, length, signal);
    };
    let opening: typeof read | undefined;
    const open = (directory: typeof read) => {
      opening = directory;
      return wads.open(
        {
          size: input.size,
          readAt: (offset, length) => {
            if (length > 256 * 1024 ** 2) throw new Error('单次读取超过 256 MiB。');
            if (!this.remote) return input.readAt(offset, length);
            if (opening) return opening(offset, length);
            const owner = this.owner(offset, offset + BigInt(length));
            owner.throwIfAborted();
            return input.readAt(offset, length, owner);
          },
        },
        options,
      );
    };
    this.wad = cache && options?.name ? await cache.directory(options.name, signal, read, open) : await open(read);
    opening = undefined;
    return this;
  }

  private owner(start: bigint, end: bigint) {
    for (const job of this.active) if (job.start <= start && job.end >= end) return job.signal;
    throw new Error('无法核实 WAD 区间对应的条目。');
  }

  private async run<T>(
    range: Pick<WadEntry, 'offset' | 'compressedSize'>,
    signal: AbortSignal,
    read: () => Promise<T>,
  ) {
    signal.throwIfAborted();
    if (!this.remote) return read();
    const start = range.offset;
    const end = start + BigInt(range.compressedSize);
    for (;;) {
      const busy = [...this.active].find((job) => job.start < end && job.end > start);
      if (!busy) break;
      await new Readers().wait(signal, busy.done);
      signal.throwIfAborted();
    }
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    const access = { start, end, signal, done };
    this.active.add(access);
    try {
      return await read();
    } finally {
      this.active.delete(access);
      release();
    }
  }

  read(entry: WadEntry, signal: AbortSignal) {
    const load = (request: AbortSignal) => this.run(entry, request, () => this.wad.readEntry(entry));
    // 相同条目只在读取期间合并。交付仍由自己的批次管理失败和重试。
    return this.remote && !batchOf(signal) ? this.loading.get(entry.ordinal, signal, load) : load(signal);
  }

  async window(entry: WadEntry, signal: () => AbortSignal): Promise<EntryWindow> {
    const direct = entry.type === 0 && entry.size === entry.compressedSize;
    // 直存条目创建窗口不读正文，不能在这里占满整份 BNK 的物理区间。
    signal().throwIfAborted();
    const view = direct
      ? await this.wad.openEntry(entry)
      : await this.run(entry, signal(), () => this.wad.openEntry(entry));
    if (!this.remote) return view;
    let pending = 0;
    let closed = false;
    return {
      size: view.size,
      get version() {
        return view.version;
      },
      readAt: (offset, length) => {
        if (closed) return Promise.reject(new Error('条目窗口已关闭。'));
        const request = signal();
        if (!direct) return this.run(entry, request, () => view.readAt(offset, length));
        // 直存条目只锁实际区间。多个窗口同时核对同一个容器头时，共享本次读取和重试。
        const range = { offset: entry.offset + offset, compressedSize: length };
        const load = async (owner: AbortSignal) => {
          pending++;
          try {
            return await this.run(range, owner, () => view.readAt(offset, length));
          } finally {
            // 最先打开窗口的调用可能已经取消，仍需为其他订阅者读完当前区间。
            pending--;
            if (!pending && closed) view.close();
          }
        };
        if (batchOf(request)) return load(request);
        return this.loading.get(entry.ordinal + '/' + offset + '/' + length, request, load);
      },
      close: () => {
        closed = true;
        if (!pending) view.close();
      },
    };
  }

  close() {
    this.loading.clear();
    this.wad.close();
  }
}

type Slot = {
  readers: Readers;
  result: Promise<WadFile>;
  users: number;
  file?: WadFile;
};

/** 每个已打开的清单目录独享。只保留空闲的 WAD 索引，媒体窗口和位置授权仍归本次查询。 */
export class WadPool {
  private files = new Map<string, Slot>();
  private idle = new Map<string, WadFile>();
  private bytes = 0n;
  private closed = false;

  async acquire(key: string, signal: AbortSignal, open: (signal: AbortSignal) => Promise<WadFile>) {
    signal.throwIfAborted();
    if (this.closed) throw new DOMException('来源已关闭。', 'AbortError');
    let slot = this.files.get(key);
    if (!slot || slot.readers.signal.aborted) {
      const readers = new Readers(signal);
      const result = Promise.resolve()
        .then(() => {
          readers.signal.throwIfAborted();
          return open(readers.signal);
        })
        .then((file) => {
          if (readers.signal.aborted) {
            file.close();
            readers.signal.throwIfAborted();
          }
          slot!.file = file;
          return file;
        });
      slot = { readers, result, users: 0 };
      this.files.set(key, slot);
    }
    const idle = this.idle.get(key);
    if (idle) {
      this.idle.delete(key);
      this.bytes -= idle.wad.headerSize;
    }
    slot.users++;
    const release = () => this.release(key, slot!);
    try {
      const file = slot.file ?? (await slot.readers.wait(signal, slot.result));
      signal.throwIfAborted();
      return { file, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private release(key: string, slot: Slot) {
    if (--slot.users || this.closed) return;
    const { file } = slot;
    if (!file || slot.readers.signal.aborted || this.files.get(key) !== slot) {
      if (this.files.get(key) === slot) this.files.delete(key);
      file?.close();
      return;
    }
    this.idle.set(key, file);
    this.bytes += file.wad.headerSize;
    // 常用四位英雄各有主包和语言包，另按原始目录长度限制大包。
    while (this.idle.size > 8 || this.bytes > 2n * 1024n ** 2n) {
      const [path, old] = this.idle.entries().next().value!;
      this.idle.delete(path);
      this.files.delete(path);
      this.bytes -= old.wad.headerSize;
      old.close();
    }
  }

  close() {
    this.closed = true;
    for (const { readers, file } of this.files.values()) {
      readers.abort();
      file?.close();
    }
    this.files.clear();
    this.idle.clear();
    this.bytes = 0n;
  }
}
