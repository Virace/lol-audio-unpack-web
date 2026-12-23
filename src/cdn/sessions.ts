import type { CallContext, Cancellation, ManifestChoice, ManifestInput } from '../../contract/v1';
import { ManifestFiles, Reader } from './reader';
import { downloadManifest, failure, validate, type Failure } from './transport';

// 仅作候选，实际版本和配音必须通过检测取得。握手不查询版本服务。
export const candidates = [
  { version: '16.24.8469498', manifest_id: '71598DE0893FA296' },
  { version: '16.24.8451217', manifest_id: '07080F7B5263FD9B' },
];

type Session = { keys: Set<string>; choice: ManifestChoice; files: ManifestFiles };
type Pending = { controller: AbortController; result: Promise<Session>; waiters: number };
type Input = ReturnType<typeof validate>;

async function fileKey(bundles: string, raw: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', raw);
  return bundles + 'file/' + new Uint8Array(digest).join('.');
}

async function load(raw: Uint8Array<ArrayBuffer>, input: Input, signal: AbortSignal) {
  const reader = new Reader();
  try {
    const index = await reader.open({ raw, expected: input.id, bundles: input.bundles }, signal);
    signal.throwIfAborted();
    const { manifest_id, version } = index;
    const files = new ManifestFiles(reader, index);
    const locales = files.locales();
    const locale = locales.includes('en_US') ? 'en_US' : locales[0];
    const choice = { manifest_id, version, locales, locale, source_ref: crypto.randomUUID() };
    return { files, choice };
  } catch (error) {
    reader.close();
    throw error;
  }
}

// 按 ID 共享下载，按内容共享解析。只有最后一位等待者离开才中止底层工作。
function share(
  pending: Map<string, Pending>,
  key: string,
  signal: Cancellation,
  run: (signal: AbortSignal) => Promise<Session>,
) {
  signal.throwIfAborted();
  for (const [id, task] of pending) if (task.controller.signal.aborted) pending.delete(id);
  const task = pending.get(key) ?? start();
  function start(): Pending {
    if (pending.size >= 2) throw failure('unavailable');
    const controller = new AbortController();
    const result = run(controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    const task = { controller, result, waiters: 0 };
    pending.set(key, task);
    return task;
  }
  task.waiters++;
  return new Promise<Session>((resolve, reject) => {
    const cancel = () => {
      if (--task.waiters === 0) task.controller.abort();
      reject(new DOMException('检测已取消。', 'AbortError'));
    };
    signal.addEventListener('abort', cancel, { once: true });
    task.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export class Manifests {
  private sessions = new Map<string, Session>();
  private downloads = new Map<string, Pending>();
  private opening = new Map<string, Pending>();
  private closed = false;

  constructor(private current: () => string | undefined) {}

  private makeRoom() {
    // 一份 GAME 索引约 82 MiB。最多同时保留两份，优先保留当前正在使用的来源。
    if (this.sessions.size + this.opening.size < 2) return;
    for (const [ref, session] of this.sessions) {
      if (ref === this.current()) continue;
      this.sessions.delete(ref);
      session.files.reader.close();
      return;
    }
    throw failure('unavailable');
  }

  private cached(key: string) {
    for (const session of this.sessions.values()) {
      if (session.keys.has(key) && !session.files.reader.closed) return session;
    }
  }

  private async index(raw: Uint8Array<ArrayBuffer>, input: Input, signal: Cancellation) {
    signal.throwIfAborted();
    // 只在实际字节与官方响应相同后才合并两种入口。文件头的 ID 本身不能证明来源。
    const digest = await fileKey(input.bundles, raw);
    signal.throwIfAborted();
    if (this.closed) throw failure('expired');
    const existing = this.cached(digest);
    if (existing) return existing;
    return share(this.opening, digest, signal, async (shared) => {
      this.makeRoom();
      const session = await load(raw, input, shared);
      if (shared.aborted) {
        session.files.reader.close();
        shared.throwIfAborted();
      }
      const result = { ...session, keys: new Set([digest]) };
      this.sessions.set(session.choice.source_ref, result);
      return result;
    });
  }

  private resolve(input: Input, signal: Cancellation) {
    if (input.file) return this.index(input.file, input, signal);
    const key = input.bundles + input.id;
    return (
      this.cached(key) ??
      share(this.downloads, key, signal, async (shared) => {
        const raw = await downloadManifest(input.id, shared);
        const session = await this.index(raw, input, shared);
        // 索引也可能最先由文件打开，仍需独立核对每次官方请求的 ID。
        if (session.choice.manifest_id !== input.id) throw failure('invalid');
        session.keys.add(key);
        return session;
      })
    );
  }

  async inspect(value: ManifestInput, ctx: CallContext) {
    const { signal, language } = ctx;
    try {
      if (this.closed) throw failure('expired');
      const session = await this.resolve(validate(value), signal);
      signal.throwIfAborted();
      return structuredClone(this.get(session.choice.source_ref, language).choice);
    } catch (error) {
      signal.throwIfAborted();
      const code = (error as { error_code?: Failure })?.error_code ?? 'unavailable';
      throw failure(code, language);
    }
  }

  get(ref: string, language: CallContext['language']) {
    const session = this.sessions.get(ref);
    if (!session || session.files.reader.closed) throw failure('expired', language);
    return session;
  }

  close() {
    this.closed = true;
    for (const pending of [this.downloads, this.opening]) {
      for (const task of pending.values()) task.controller.abort();
      pending.clear();
    }
    for (const session of this.sessions.values()) session.files.reader.close();
    this.sessions.clear();
  }
}
