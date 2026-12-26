import type {
  CallContext,
  ChooseInput,
  Language,
  ManifestInput,
  OpenInput,
  PreparedPortraitInput,
  SourceChoice,
  Authorization,
} from '../contract/v1';
import { Catalog } from './game/catalog';
import { Files } from './game/files';
import { createTools } from './game/archives';
import { Manifests } from './cdn/sessions';
import { LcuCache } from './cdn/assets';
import { ListingStore } from './game/listing-store';
import { observed, stopReading } from './cdn/feedback';
import { failure } from './cdn/transport';
import { image, Portraits } from './portraits';
import { readSignal } from './reads';

type Picker = (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>;
type Directory = { ref: string; files: Files };
type Handle = { id: string; controller: AbortController; timer?: number; release: () => void; detach: () => void };
type Source = {
  generation: number;
  input: OpenInput;
  client: Catalog;
  directory?: Directory;
  portraitKey?: string;
  handle?: Handle;
};

function isDirectory(value: unknown): value is FileSystemDirectoryHandle {
  return (
    !!value &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'directory' &&
    'getDirectoryHandle' in value &&
    typeof value.getDirectoryHandle === 'function'
  );
}

function valid(input: OpenInput) {
  return (
    input &&
    typeof input.source_ref === 'string' &&
    input.source_ref &&
    Object.keys(input).every((key) => ['kind', 'source_ref', 'locale'].includes(key)) &&
    (input.kind === undefined || input.kind === 'cdn') &&
    (input.locale === undefined || (typeof input.locale === 'string' && !!input.locale))
  );
}

function candidateError(code: 'invalid' | 'expired' | 'unavailable', language: Language) {
  const messages = {
    invalid: ['请核对来源、配音和准备的对象。', 'Check the source, audio locale and prepared entry.'],
    expired: ['准备的来源已失效，请重新选择。', 'The prepared source expired. Select the source again.'],
    unavailable: ['无法读取游戏目录，请检查读取权限。', 'Cannot read the game folder. Check read access.'],
  };
  const error = messages[code][language === 'en' ? 1 : 0];
  return Object.assign(new Error(error), { error_code: code, error });
}

/** 当前来源与待提交候选各持有一份独立目录。只有 commit 会释放旧目录和媒体授权。 */
export class Sources {
  private picked?: Directory;
  private current?: Source;
  private candidate?: Source;
  private opening?: { ref: string; controller: AbortController };
  private generation = 0;
  private closed = false;
  private readonly manifests = new Manifests(
    (ref) =>
      ref === this.current?.input.source_ref ||
      ref === this.candidate?.input.source_ref ||
      ref === this.opening?.ref,
  );
  private readonly portraits = new Portraits(this.manifests.storage);

  constructor(
    private classic: string,
    private revision: string,
    private reset: () => void,
  ) {}

  get catalog() {
    return this.current?.client;
  }

  inspect(input: ManifestInput, ctx: CallContext) {
    return this.manifests.inspect(input, observed(ctx));
  }

  private replaceCandidate() {
    if (this.opening) stopReading(this.opening.controller, this.closed ? 'closed' : 'source');
    this.candidate?.handle?.release();
    return ++this.generation;
  }

  async choose(input: ChooseInput, ctx: CallContext): Promise<SourceChoice | Authorization> {
    const before = this.replaceCandidate();
    let root: unknown;
    try {
      // 保留用户点击手势。取消、拖入和恢复均不另行申请权限。
      const host = window as Window & { showDirectoryPicker?: Picker };
      root = await (input.kind === 'drop' ? input.handle : host.showDirectoryPicker?.({ mode: 'read' }));
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
        return { status: 'cancelled' };
      return { status: 'unavailable' };
    }
    ctx.signal.throwIfAborted();
    if (this.closed || before !== this.generation) return { status: 'expired' };
    if (!isDirectory(root)) return { status: input.kind === 'pick' ? 'unsupported' : 'invalid' };
    const files = new Files();
    await files.scan(root);
    ctx.signal.throwIfAborted();
    if (this.closed || before !== this.generation) return { status: 'expired' };
    const locales = files.locales();
    this.picked = { files, ref: crypto.randomUUID() };
    return { status: 'chosen', source_ref: this.picked.ref, locales };
  }

  private async build(input: OpenInput, ctx: CallContext): Promise<Source> {
    ctx.signal.throwIfAborted();
    const { source_ref: ref, locale, kind } = input;
    const last = this.current?.directory;
    const directory = this.picked?.ref === ref ? this.picked : last?.ref === ref ? last : undefined;
    if (kind === 'cdn' && directory) throw failure('invalid', ctx.language);
    const remote = kind === 'cdn' ? this.manifests.get(ref, ctx.language) : undefined;
    if (remote && (!locale || !remote.choice.locales.includes(locale)))
      throw failure('invalid', ctx.language, 'GAME');
    const files = remote?.files ?? directory?.files;
    if (!files) throw candidateError('expired', ctx.language);
    const before = this.replaceCandidate();
    const controller = new AbortController();
    this.opening = { ref, controller };
    const signal = readSignal(ctx.signal as AbortSignal, controller.signal);
    const verify = () => {
      signal.throwIfAborted();
      if (this.closed || before !== this.generation) throw new DOMException('来源已变化。', 'AbortError');
      if (remote) this.manifests.get(ref, ctx.language);
    };
    let client: Catalog | undefined;
    try {
      const portraitKey = remote?.lcuKey;
      const cache = portraitKey ? new LcuCache(this.manifests.storage, portraitKey) : undefined;
      const listings = remote?.gameKey
        ? new ListingStore(this.manifests.storage, remote.gameKey, portraitKey, this.revision)
        : undefined;
      client = new Catalog(await createTools(signal), files, cache, listings);
      verify();
      await client.connect(ref, locale, this.classic, verify, signal);
      verify();
      return { client, directory, input, generation: before, portraitKey };
    } catch (error) {
      client?.close();
      signal.throwIfAborted();
      if (remote && client && remote.choice.lcu && (error as { error_code?: string })?.error_code !== 'expired') {
        const code = (error as { error_code?: string })?.error_code === 'unavailable' ? 'unavailable' : 'invalid';
        throw failure(code, ctx.language, 'LCU');
      }
      throw error;
    } finally {
      if (this.opening?.controller === controller) this.opening = undefined;
    }
  }

  private checkBuilt(source: Source, ctx: CallContext) {
    // build 到调用者接手之间还有一次异步交接，不能让旧候选覆盖稍后作出的选择。
    if (ctx.signal.aborted || this.closed || source.generation !== this.generation) {
      source.client.close();
      throw new DOMException('来源已变化。', 'AbortError');
    }
  }

  private touch(handle: Handle) {
    clearTimeout(handle.timer);
    handle.timer = window.setTimeout(handle.release, 5 * 60_000);
  }

  async prepare(input: OpenInput, ctx: CallContext) {
    if (!valid(input) || ctx.preparation !== undefined) throw candidateError('invalid', ctx.language);
    const source = await this.build({ ...input }, observed(ctx));
    this.checkBuilt(source, ctx);
    const release = () => {
      const handle = source.handle;
      if (!handle) return;
      clearTimeout(handle.timer);
      handle.detach();
      source.handle = undefined;
      stopReading(handle.controller, this.closed ? 'closed' : 'source');
      if (this.candidate === source) {
        this.candidate = undefined;
        source.client.close(this.closed ? 'closed' : 'source');
      }
    };
    const handle = {
      id: crypto.randomUUID(),
      controller: new AbortController(),
      release,
      detach: () => ctx.signal.removeEventListener('abort', release),
    };
    source.handle = handle;
    this.candidate = source;
    ctx.signal.addEventListener('abort', release, { once: true });
    this.touch(handle);
    return { preparation: handle.id, source: structuredClone(source.client.source) };
  }

  private lookup(id: string) {
    if (!id) return;
    if (this.candidate?.handle?.id === id) return this.candidate;
    if (this.current?.handle?.id === id) return this.current;
  }

  discard(id: string) {
    this.lookup(id)?.handle?.release();
  }

  async preparedPortrait(input: PreparedPortraitInput, context: CallContext) {
    const ctx = observed(context, 'portrait');
    const source = this.lookup(input?.preparation);
    if (!source?.handle) throw candidateError('expired', ctx.language);
    const { handle, client, portraitKey } = source;
    const { source_ref, source_stamp, locale } = client.source;
    const hero = 'champion' in input;
    const keys = hero ? ['preparation', 'champion'] : ['preparation', 'map', 'state'];
    if (
      Object.keys(input).some((key) => !keys.includes(key)) ||
      (hero
        ? typeof input.champion !== 'string' || !input.champion
        : !Number.isInteger(input.map) ||
          (input.state !== undefined && !['default', 'active'].includes(input.state)))
    )
      throw candidateError('invalid', ctx.language);
    const scope = {
      source_ref,
      source_stamp,
      locale,
      ...(hero ? { champion: input.champion } : { map: input.map, state: input.state }),
    };
    try {
      client.target(scope);
    } catch {
      throw candidateError('invalid', ctx.language);
    }
    this.touch(handle);
    const signal = client.signal(ctx.signal, handle.controller.signal);
    const result = await image(ctx, () => this.portraits.read(client, scope, signal, portraitKey));
    signal.throwIfAborted();
    return result;
  }

  portrait(scope: Parameters<Portraits['read']>[1], signal: AbortSignal) {
    const source = this.current!;
    return this.portraits.read(source.client, scope, signal, source.portraitKey);
  }

  async open(input: OpenInput, context: CallContext) {
    if (!valid(input)) throw candidateError('invalid', context.language);
    const ctx = observed(context);
    let next: Source;
    if (ctx.preparation === undefined) {
      next = await this.build({ ...input }, ctx);
      this.checkBuilt(next, ctx);
    } else {
      const source = this.candidate;
      if (!source?.handle || source.handle.id !== ctx.preparation) throw candidateError('expired', ctx.language);
      const { source_ref, locale, kind } = source.input;
      try {
        if (source_ref !== input.source_ref || locale !== input.locale || kind !== input.kind)
          throw candidateError('invalid', ctx.language);
        if (kind === 'cdn') this.manifests.get(source_ref, ctx.language);
        if (source.directory) {
          try {
            await source.directory.files.verify(ctx.signal);
          } catch (error) {
            ctx.signal.throwIfAborted();
            throw candidateError(error instanceof DOMException ? 'unavailable' : 'expired', ctx.language);
          }
        }
        ctx.signal.throwIfAborted();
        if (this.candidate !== source) throw candidateError('expired', ctx.language);
        source.handle.detach();
        this.touch(source.handle);
      } catch (error) {
        if (this.candidate === source) source.handle?.release();
        ctx.signal.throwIfAborted();
        throw error;
      }
      next = source;
    }
    const opened = structuredClone(next.client.source);
    // 从这里开始没有等待点。先释放旧凭据，再允许新一代媒体操作。
    this.candidate = undefined;
    this.reset();
    this.current?.handle?.release();
    this.current?.client.close();
    this.current = next;
    this.picked = undefined;
    return opened;
  }

  close() {
    this.closed = true;
    this.replaceCandidate();
    this.current?.handle?.release();
    this.current?.client.close('closed');
    this.current = this.picked = undefined;
    this.portraits.close();
    this.manifests.close();
  }
}
