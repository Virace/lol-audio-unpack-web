import type { Cancellation } from '../../contract/v1';
import { cacheNotice, inherit } from './feedback';
import type { Role } from './transport';

// 只允许默认来源。格式或校验规则变化时更新命名空间，保留总容量限制。
const revision = 'v1';
const age = 14 * 86400_000;
export const smallPortrait = 96 * 1024;
const budget = {
  manifest: { size: 96 * 1024 ** 2, count: 8, item: 64 * 1024 ** 2 },
  portrait: { size: 24 * 1024 ** 2, count: 800, item: 4 * 1024 ** 2 },
  version: { size: 256 * 1024, count: 32, item: 64 * 1024 },
  wad: { size: 24 * 1024 ** 2, count: 64, item: 8 * 1024 ** 2 },
  metadata: { size: 8 * 1024 ** 2, count: 96, item: 2 * 1024 ** 2 },
  listing: { size: 64 * 1024 ** 2, count: 512, item: 8 * 1024 ** 2 },
};
type Kind = keyof typeof budget;
type Derived = Exclude<Kind, 'manifest' | 'portrait'>;
type Meta = { key: string; size: number; time: number };
type Stored = Meta & { digest: string; content: Blob | ArrayBuffer };
type Entry = Omit<Stored, 'time'>;
type Pending = { item: Entry; signal: AbortSignal; finish: (done: Promise<void>) => void };

function length(content: Stored['content']) {
  if (content instanceof Blob) return content.size;
  if (content instanceof ArrayBuffer) return content.byteLength;
  return 0;
}

export async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}

// 派生数据同时校验归属，避免语言、路径或清单间的完整副本被错置。
function derivedDigest(kind: Derived, key: string, bytes: Uint8Array) {
  const prefix = new TextEncoder().encode(kind + '|' + key + '\0');
  const data = new Uint8Array(prefix.length + bytes.length);
  data.set(prefix);
  data.set(bytes, prefix.length);
  return digest(data);
}

function connect() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('lau-cdn-resources', 4);
    let expired = false;
    const failed = (event?: Event) => {
      expired = true;
      clearTimeout(timer);
      if (event?.type === 'error') reject(request.error);
      else reject(new Error(event ? 'IndexedDB 升级被阻塞' : 'IndexedDB 打开超时'));
    };
    const timer = setTimeout(failed, 2000);
    request.onblocked = request.onerror = failed;
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion < 1)
        for (const name of ['manifest', 'portrait', 'usage']) request.result.createObjectStore(name);
      if (oldVersion < 2)
        for (const name of ['version', 'wad', 'metadata']) request.result.createObjectStore(name);
      if (oldVersion < 3) request.result.createObjectStore('listing');
      request.result.createObjectStore('versions');
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      if (expired) db.close();
      else {
        db.onversionchange = () => db.close();
        resolve(db);
      }
    };
  });
}

// 事务只处理 IndexedDB 操作。散列与容器校验在事务外完成，不阻塞同站点其它请求。
function transaction<T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  signal: Cancellation,
  run: (tx: IDBTransaction, result: (value: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const tx = db.transaction(stores, mode, { durability: 'relaxed' });
    let result: T;
    const stop = (reason?: unknown) => {
      try {
        tx.abort();
      } catch {
        // 浏览器可能已经提交，在下一个事件轮次才派发 complete。
      }
      finish();
      reject(reason ?? new Error('IndexedDB 事务超时'));
    };
    const timer = setTimeout(stop, 2500);
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    signal.addEventListener('abort', stop, { once: true });
    tx.oncomplete = () => {
      finish();
      resolve(result);
    };
    tx.onabort = () => {
      finish();
      reject(tx.error ?? new Error('IndexedDB 事务中止'));
    };
    try {
      run(tx, (value) => (result = value));
    } catch (error) {
      stop(error);
    }
  });
}

// 同源版本表与单份清单的版本号分开存放，不参与资源的定期淘汰。
export async function versionTable(signal: AbortSignal, update?: { text: string; etag: string | null }) {
  const db = await connect();
  try {
    return await transaction<unknown>(
      db,
      ['versions'],
      update ? 'readwrite' : 'readonly',
      signal,
      (tx, result) => {
        const store = tx.objectStore('versions');
        if (update) store.put(update, revision);
        else {
          const request = store.get(revision);
          request.onsuccess = () => result(request.result);
        }
      },
    );
  } finally {
    db.close();
  }
}

/** IDB 是经校验的下载副本，不能凭缓存签发来源引用或媒体凭据。 */
export class ResourceStore {
  private opened?: Promise<IDBDatabase>;
  private pending: Pending[] = [];
  private timer?: number;
  private disabled = false;
  private closed = false;

  constructor(private trusted: string) {}

  private key(role: Role, identifier: string) {
    return [revision, this.trusted, role, identifier].join('|');
  }

  get writable() {
    return !this.disabled && !this.closed;
  }

  private async use<T>(signal: Cancellation, role: Role, run: (db: IDBDatabase) => Promise<T>) {
    signal.throwIfAborted();
    if (this.closed) return;
    if (this.disabled) {
      cacheNotice(signal, role, 'memory');
      return;
    }
    try {
      const db = await (this.opened ??= connect());
      signal.throwIfAborted();
      if (!this.closed) return await run(db);
    } catch {
      signal.throwIfAborted();
      if (!this.closed) {
        this.disabled = true;
        cacheNotice(signal, role, 'memory');
      }
    }
  }

  async get(kind: Kind, role: Role, identifier: string, signal: Cancellation) {
    // 首次拒绝已随检测或失败的那张图片上报。继续准备其余头像时不重复几百次。
    if (kind === 'portrait' && this.disabled) return;
    const key = this.key(role, identifier);
    const item = await this.use(signal, role, (db) =>
      transaction<Stored | undefined>(db, [kind], 'readonly', signal, (tx, result) => {
        const request = tx.objectStore(kind).get(key);
        request.onsuccess = () => result(request.result);
      }),
    );
    signal.throwIfAborted();
    if (item && kind === 'listing' && item.time + age < Date.now()) console.debug('媒体目录已过期，重新解析。');
    if (
      !item ||
      item.key !== key ||
      !item.size ||
      item.size !== length(item.content) ||
      item.size > budget[kind].item ||
      !Number.isSafeInteger(item.time) ||
      item.time > Date.now() ||
      item.time + age < Date.now()
    )
      return;
    try {
      const bytes = new Uint8Array(item.content instanceof Blob ? await item.content.arrayBuffer() : item.content);
      signal.throwIfAborted();
      const hash = kind === 'manifest' || kind === 'portrait' ? digest(bytes) : derivedDigest(kind, key, bytes);
      if ((await hash) !== item.digest) {
        if (kind === 'listing') console.debug('媒体目录缓存摘要不符，重新解析。');
        return;
      }
      signal.throwIfAborted();
      return { bytes, digest: item.digest };
    } catch {
      signal.throwIfAborted();
    }
  }

  async putDerived(kind: Derived, role: Role, identifier: string, signal: AbortSignal, parts: Uint8Array[]) {
    signal.throwIfAborted();
    const size = parts.reduce((total, part) => total + part.length, 0);
    if (!this.writable || !size || size > budget[kind].item) return false;
    const key = this.key(role, identifier);
    const content = new Uint8Array(size);
    let start = 0;
    for (const part of parts) {
      content.set(part, start);
      start += part.length;
    }
    const hash = await derivedDigest(kind, key, content);
    await this.save(kind, role, signal, [{ key, size, content: content.buffer, digest: hash }]);
    return this.writable;
  }

  // 命中后只调整淘汰顺序，不重写大目录，也不延长原始有效期。
  async touchListing(identifier: string, signal: AbortSignal) {
    const key = this.key('GAME', identifier);
    await this.use(signal, 'GAME', (db) =>
      transaction<void>(db, ['usage'], 'readwrite', signal, (tx) => {
        const usage = tx.objectStore('usage');
        const request = usage.get('listing');
        request.onsuccess = () => {
          const items: Meta[] = request.result;
          if (!Array.isArray(items)) return;
          const index = items.findIndex((item) => item?.key === key);
          if (index <= 0) return;
          items.unshift(...items.splice(index, 1));
          usage.put(items, 'listing');
        };
      }),
    );
  }

  async put(
    kind: 'manifest' | 'portrait',
    role: Role,
    identifier: string,
    signal: AbortSignal,
    content: Stored['content'],
    hash: string,
  ) {
    signal.throwIfAborted();
    const size = length(content);
    if (!size || size > budget[kind].item || !this.writable) return;
    const key = this.key(role, identifier);
    const item = { key, size, content, digest: hash };
    if (kind !== 'portrait' || size > smallPortrait) return this.save(kind, role, signal, [item]);
    // 相邻到达的小图共用一次用量查询和提交。仍等到事务完成才返回，重载可立即命中。
    await new Promise<void>((finish) => {
      this.pending.push({ item, signal, finish });
      if (this.pending.length >= 24) this.flush();
      else this.timer ??= setTimeout(() => this.flush(), 6);
    });
    signal.throwIfAborted();
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const group = this.pending;
    this.pending = [];
    const done = this.portraits(group);
    for (const { finish } of group) finish(done);
  }

  private async portraits(group: Pending[]) {
    while (this.writable && group.length) {
      const signals = group.map((entry) => entry.signal);
      const signal = AbortSignal.any(signals);
      inherit(signal, signals);
      try {
        await this.save(
          'portrait',
          'LCU',
          signal,
          group.map((entry) => entry.item),
        );
        return;
      } catch (error) {
        if (!signal.aborted) throw error;
        // 一项被取消会回滚整个事务。仅提交仍有读者的条目，无需重新请求网络。
        group = group.filter((entry) => !entry.signal.aborted);
      }
    }
  }

  private async save(kind: Kind, role: Role, signal: Cancellation, entries: Entry[]) {
    const limits = budget[kind];
    await this.use(signal, role, (db) =>
      transaction<void>(db, [kind, 'usage'], 'readwrite', signal, (tx) => {
        const usage = tx.objectStore('usage');
        const store = tx.objectStore(kind);
        const request = usage.get(kind);
        const save = () => {
          const time = Date.now();
          const items: Meta[] = request.result ?? [];
          let bytes = 0;
          const keep: Meta[] = [];
          const added = new Set<string>();
          for (const entry of entries) {
            if (added.has(entry.key)) continue;
            added.add(entry.key);
            bytes += entry.size;
            keep.push({ key: entry.key, size: entry.size, time });
            store.put({ ...entry, time } satisfies Stored, entry.key);
          }
          for (const entry of items) {
            if (added.has(entry.key)) continue;
            if (entry.time + age < time || keep.length >= limits.count || bytes + entry.size > limits.size)
              store.delete(entry.key);
            else {
              bytes += entry.size;
              keep.push(entry);
            }
          }
          usage.put(keep, kind);
        };
        request.onsuccess = () => {
          try {
            save();
          } catch {
            // 同步配额拒绝、异常的用量记录都回滚这次替换，不破坏现有副本。
            tx.abort();
          }
        };
      }),
    );
  }

  close() {
    this.closed = true;
    this.flush();
    void this.opened?.then(
      (db) => db.close(),
      () => {},
    );
  }
}
