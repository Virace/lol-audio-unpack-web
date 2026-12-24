import type { CallContext, Cancellation, ManifestChoice, ManifestInput, ManifestPair } from '../../contract/v1';
import { Readers, type Shared } from '../reads';
import { ManifestFiles, Reader, type Source } from './reader';
import { downloadManifest, failure, validate, type Part, type Role } from './transport';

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

type Session = { choice: ManifestChoice; files: ManifestFiles };
type Loaded = Source & { keys: Set<string>; users: number };
type Pending = Shared<Loaded>;

async function fileKey(bundles: string, raw: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', raw);
  return bundles + 'file/' + new Uint8Array(digest).join('.');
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

  private async index(raw: Uint8Array<ArrayBuffer>, bundles: string, signal: Cancellation, expected?: string) {
    signal.throwIfAborted();
    // 只在实际字节与官方响应相同后才合并两种入口。文件头的 ID 本身不能证明来源。
    const digest = await fileKey(bundles, raw);
    signal.throwIfAborted();
    if (this.closed) throw failure('expired');
    const existing = this.cached(digest);
    if (existing) return existing;
    return share(this.opening, digest, signal, async (shared) => {
      this.makeRoom();
      const reader = new Reader(this.role);
      try {
        const index = await reader.open({ raw, expected, bundles }, shared);
        shared.throwIfAborted();
        const source = { reader, index, keys: new Set([digest]), users: 0 };
        this.loaded.add(source);
        return source;
      } catch (error) {
        reader.close();
        throw error;
      }
    });
  }

  resolve(input: Part, bundles: string, signal: Cancellation) {
    if (input.file) return this.index(input.file, bundles, signal);
    const key = bundles + input.id;
    return (
      this.cached(key) ??
      share(this.downloads, key, signal, async (shared) => {
        const raw = await downloadManifest(input.id, shared);
        const source = await this.index(raw, bundles, shared, input.id);
        // 索引也可能最先由文件打开，仍需独立核对每次官方请求的 ID。
        if (source.index.manifest_id !== input.id) throw failure('invalid');
        source.keys.add(key);
        return source;
      })
    );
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

  private combine(game: Source, lcu?: Source) {
    for (const session of this.sessions.values()) {
      if (session.files.game === game && session.files.lcu === lcu) return session.choice;
    }
    const files = new ManifestFiles(game, lcu);
    if (files.closed) throw failure('expired');
    const { manifest_id, version } = game.index;
    const locales = files.locales();
    const locale = ['zh_CN', 'en_US'].find((code) => locales.includes(code)) ?? locales[0];
    const choice: ManifestChoice = { manifest_id, version, locales, locale, source_ref: crypto.randomUUID() };
    if (lcu) choice.lcu = { manifest_id: lcu.index.manifest_id, version: lcu.index.version };
    this.sessions.set(choice.source_ref, { choice, files });
    return choice;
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
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const held: Loaded[] = [];
    const resolve = async (role: Role, part: Part) => {
      try {
        const source = await this.indexes[role].resolve(part, bundles, controller.signal);
        controller.signal.throwIfAborted();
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
      return structuredClone(this.combine(audio, data));
    } finally {
      // 任何一侧失败都取消另一侧尚未完成的等待，其他请求仍可继续使用共享读取。
      cancel();
      signal.removeEventListener('abort', cancel);
      for (const source of held) source.users--;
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
    this.sessions.clear();
  }
}
