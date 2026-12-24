import type { CallContext, Cancellation, ManifestChoice, ManifestInput, ManifestPair } from '../../contract/v1';
import { Readers, readSignal, type Shared } from '../reads';
import { ManifestFiles, Reader, type Source } from './reader';
import { base, downloadManifest, failure, validate, type Part, type Role } from './transport';
import { cacheNotice, stopReading } from './feedback';
import { digest, ResourceStore } from './storage';

// 仅作候选，实际版本和配音必须通过检测取得。握手不查询版本服务。
const manifests = [
  { version: '16.24.8469498', manifest_id: '71598DE0893FA296' },
  { version: '16.24.8451217', manifest_id: '07080F7B5263FD9B' },
];

const pairs: ManifestPair[] = [
  { game: manifests[0], lcu: { version: '16.24.848.5056', manifest_id: '02E01938AE89B069' } },
  { game: manifests[1], lcu: { version: '16.24.845.1217', manifest_id: '9818F6E1B6E39A41' } },
];
export const candidates = { manifests, pairs };

type Session = { choice: ManifestChoice; files: ManifestFiles; lcuKey?: string };
type Loaded = Source & {
  keys: Set<string>;
  users: number;
  digest: string;
  pending?: Blob;
  buildSaved: boolean;
};
type Pending = Shared<Loaded>;

function identity(source: Loaded) {
  return source.index.manifest_id + '.' + source.digest;
}

function build({ builds }: Source['index']) {
  return builds.content ?? builds.code;
}

function patch(version: string) {
  return version
    .split('.', 2)
    .map((part) => part.replace(/^0+(?=\d)/, ''))
    .join('.');
}

// 按 ID 共享下载，按内容共享解析。只有最后一位等待者离开才中止底层工作。
function share(
  pending: Map<string, Pending>,
  key: string,
  signal: Cancellation,
  run: (signal: AbortSignal) => Promise<Loaded>,
) {
  signal.throwIfAborted();
  for (const [id, task] of pending) if (task.readers.signal.aborted) pending.delete(id);
  const task = pending.get(key) ?? start();
  function start(): Pending {
    if (pending.size >= 2) throw failure('unavailable');
    const readers = new Readers();
    const result = run(readers.signal).finally(() => {
      if (pending.get(key)?.readers === readers) pending.delete(key);
    });
    const task = { readers, result };
    pending.set(key, task);
    return task;
  }
  return task.readers.wait(signal, task.result);
}

// 一个角色最多两份索引。更换 LCU 时可以继续使用原来的 GAME 分片和在途读取。
class Indexes {
  private loaded = new Set<Loaded>();
  private downloads = new Map<string, Pending>();
  private opening = new Map<string, Pending>();
  private closed = false;

  constructor(
    private role: Role,
    private protectedSource: (source: Source) => boolean,
  ) {}

  private makeRoom() {
    if (this.loaded.size + this.opening.size < 2) return;
    for (const source of this.loaded) {
      if (source.users || this.protectedSource(source)) continue;
      this.loaded.delete(source);
      source.reader.close();
      return;
    }
    throw failure('unavailable');
  }

  private cached(key: string) {
    for (const source of this.loaded) {
      if (source.reader.closed) this.loaded.delete(source);
      else if (source.keys.has(key)) return source;
    }
  }

  private async index(
    raw: Uint8Array<ArrayBuffer>,
    bundles: string,
    signal: Cancellation,
    expected?: string,
    storage?: ResourceStore,
    knownDigest?: string,
  ) {
    signal.throwIfAborted();
    // 只在实际字节与官方响应相同后才合并两种入口。文件头的 ID 本身不能证明来源。
    const hash = knownDigest ?? (await digest(raw));
    const key = bundles + 'file/' + hash;
    signal.throwIfAborted();
    if (this.closed) throw failure('expired');
    const existing = this.cached(key);
    if (existing) return existing;
    return share(this.opening, key, signal, async (shared) => {
      this.makeRoom();
      const reader = new Reader(this.role);
      try {
        const saved =
          expected && storage ? await storage.get('version', this.role, expected + '.' + hash, shared) : undefined;
        const cachedBuild = saved && new TextDecoder().decode(saved.bytes);
        const index = await reader.open({ raw, expected, bundles, cachedBuild }, shared);
        shared.throwIfAborted();
        const buildSaved = cachedBuild === build(index);
        if (buildSaved) cacheNotice(shared, this.role, 'persistent');
        const source: Loaded = { reader, index, keys: new Set([key]), users: 0, digest: hash, buildSaved };
        this.loaded.add(source);
        return source;
      } catch (error) {
        reader.close(shared.aborted && !this.closed);
        throw error;
      }
    });
  }

  resolve(input: Part, bundles: string, signal: Cancellation, storage?: ResourceStore) {
    if (input.file) return this.index(input.file, bundles, signal);
    const key = bundles + input.id;
    const current = this.cached(key);
    if (current) {
      cacheNotice(signal, this.role);
      return current;
    }
    return share(this.downloads, key, signal, async (shared) => {
      // 先让 share 注册实际订阅者，再报告存储或网络事件。
      await Promise.resolve();
      shared.throwIfAborted();
      const cached = await storage?.get('manifest', this.role, input.id, shared);
      if (cached) {
        try {
          const source = await this.index(cached.bytes, bundles, shared, input.id, storage, cached.digest);
          if (source.index.manifest_id !== input.id) throw failure('invalid');
          source.keys.add(key);
          cacheNotice(shared, this.role, 'persistent');
          return source;
        } catch (error) {
          // 仅修复本地坏副本。版本检查所需的 Bundle 读取失败仍遵循原有重试预算。
          shared.throwIfAborted();
          if ((error as ReturnType<typeof failure>)?.error_code !== 'invalid') throw error;
        }
      }
      const raw = await downloadManifest(input.id, this.role, shared);
      const copy = storage?.writable ? new Blob([raw]) : undefined;
      const source = await this.index(raw, bundles, shared, input.id, storage);
      // 索引也可能最先由文件打开，仍需独立核对每次官方请求的 ID。
      if (source.index.manifest_id !== input.id) throw failure('invalid');
      source.keys.add(key);
      if (copy) source.pending = copy;
      return source;
    });
  }

  close() {
    this.closed = true;
    for (const pending of [this.downloads, this.opening]) {
      for (const task of pending.values()) task.readers.abort();
      pending.clear();
    }
    for (const source of this.loaded) source.reader.close();
    this.loaded.clear();
  }
}

export class Manifests {
  readonly storage = new ResourceStore(base);
  private sessions = new Map<string, Session>();
  private indexes = {
    GAME: new Indexes('GAME', (source) => this.protectedSource(source)),
    LCU: new Indexes('LCU', (source) => this.protectedSource(source)),
  };
  private closed = false;

  constructor(private current: (ref: string) => boolean) {}

  private protectedSource(source: Source) {
    for (const [ref, { files }] of this.sessions) {
      if (this.current(ref) && (files.game === source || files.lcu === source)) return true;
    }
    return false;
  }

  private combine(game: Source, lcu?: Source): Session {
    for (const session of this.sessions.values()) {
      if (session.files.game === game && session.files.lcu === lcu) return session;
    }
    const files = new ManifestFiles(game, lcu);
    if (files.closed) throw failure('expired');
    const { manifest_id, version } = game.index;
    const locales = files.locales();
    const locale = ['zh_CN', 'en_US'].find((code) => locales.includes(code)) ?? locales[0];
    const choice: ManifestChoice = { manifest_id, version, locales, locale, source_ref: crypto.randomUUID() };
    if (lcu) choice.lcu = { manifest_id: lcu.index.manifest_id, version: lcu.index.version };
    const session = { choice, files };
    this.sessions.set(choice.source_ref, session);
    return session;
  }

  async inspect(value: ManifestInput, { signal, language }: CallContext) {
    if (this.closed) throw failure('expired', language);
    signal.throwIfAborted();
    let input;
    try {
      input = validate(value);
    } catch (error) {
      throw failure('invalid', language, (error as ReturnType<typeof failure>).role);
    }
    const { game, lcu, bundles } = input;
    const storage = value.bundle_url === undefined && game.id && (!lcu || lcu.id) ? this.storage : undefined;
    const controller = new AbortController();
    const pair = readSignal(signal as AbortSignal, controller.signal);
    const cancel = () => stopReading(controller);
    const held: Loaded[] = [];
    const resolve = async (role: Role, part: Part) => {
      try {
        const source = await this.indexes[role].resolve(part, bundles, pair, storage);
        pair.throwIfAborted();
        source.users++;
        held.push(source);
        return source;
      } catch (error) {
        signal.throwIfAborted();
        const code = (error as ReturnType<typeof failure>)?.error_code ?? 'unavailable';
        throw failure(code, language, role);
      }
    };
    try {
      const [audio, data] = await Promise.all([resolve('GAME', game), lcu && resolve('LCU', lcu)]);
      signal.throwIfAborted();
      if (this.closed) throw failure('expired', language);
      if (
        data &&
        (data.index.manifest_id === audio.index.manifest_id ||
          patch(data.index.version) !== patch(audio.index.version))
      ) {
        const error =
          language === 'en'
            ? 'Use different GAME and LCU manifests with the same major and minor game version.'
            : '请选择两份不同且游戏主次版本一致的 GAME 和 LCU 清单。';
        throw Object.assign(new Error(error), { error_code: 'invalid', error });
      }
      const session = this.combine(audio, data);
      if (storage) {
        // 两个角色及版本都通过后，才保存从默认地址实际取得的 RMAN。文件不参与写入。
        await Promise.all(
          held.map(async (source) => {
            if (source.pending)
              await storage.put(
                'manifest',
                source.reader.role,
                source.index.manifest_id,
                pair,
                source.pending,
                source.digest,
              );
            if (!source.buildSaved && storage.writable) {
              const bytes = new TextEncoder().encode(build(source.index));
              source.buildSaved = await storage.putDerived('version', source.reader.role, identity(source), pair, [
                bytes,
              ]);
            }
          }),
        );
        pair.throwIfAborted();
        if (this.closed || session.files.closed) throw failure('expired', language);
      }
      session.lcuKey = storage && data ? identity(data) : undefined;
      return structuredClone(session.choice);
    } finally {
      // 任何一侧失败都取消另一侧尚未完成的等待，其他请求仍可继续使用共享读取。
      cancel();
      for (const source of held) if (--source.users === 0) source.pending = undefined;
      for (const [ref, { files }] of this.sessions) if (files.closed) this.sessions.delete(ref);
    }
  }

  get(ref: string, language: CallContext['language']) {
    const session = this.sessions.get(ref);
    if (!session || session.files.closed) throw failure('expired', language);
    return session;
  }

  close() {
    this.closed = true;
    this.indexes.GAME.close();
    this.indexes.LCU.close();
    this.storage.close();
    this.sessions.clear();
  }
}
