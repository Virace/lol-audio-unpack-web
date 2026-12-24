import type {
  AudioInfo,
  Backend,
  CallContext,
  ChooseInput,
  Position,
  Probe,
  RawTrack,
  Resources,
  SkinSharing,
  TrackScope,
  PreviewSession,
} from '../contract/v1';
import { version } from '../package.json';
import { cached, type Shared } from './reads';
import { createTools, guard, type Check } from './game/archives';
import { Catalog, type Target } from './game/catalog';
import { inspect, locateMedia, ownership, skinIds } from './game/banks';
import { family, skinSharing } from './game/sharing';
import { portrait, cover } from './game/art';
import { items, itemIcon } from './game/items';
import { Files } from './game/files';
import { Manifests, candidates } from './cdn/sessions';
import { failure } from './cdn/transport';
import { Listing } from './game/listing';
import { Selection, scopeKey } from './game/selection';
import { download, invalid, InvalidDownload, prepare, samples, type Options } from './delivery/download';
import { Feedback } from './delivery/feedback';
import { result } from './delivery/report';
import { preview } from './audio/preview';

type Picker = (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>;
async function choose(input: ChooseInput) {
  if (input.kind === 'drop') return input.handle;
  const host = window as Window & { showDirectoryPicker?: Picker };
  return host.showDirectoryPicker?.({ mode: 'read' });
}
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

type Slot = { key: string; controller: AbortController; listing?: Listing };
function discard(slot: Slot) {
  slot.controller.abort();
  slot.listing?.close();
}
const slotId = (target: Target, lobby?: boolean) => (lobby ? 'lobby/' : 'media/') + target.alias;
const subjectId = (target: Target) => target.prime?.alias ?? target.alias;

/** 每次挂载单独创建。资源由宿主随版本提供，不在启动时访问客户端或本机服务。 */
export function createBackend(resources: Resources): Backend {
  if (resources.format !== 1 || !resources.revision) throw new Error('需要工作台格式 1 的完整业务资料。');
  const bundle = structuredClone(resources);
  const submitted = new Set<string>();
  const session = new Selection();
  const parameters = new WeakMap<RawTrack, AudioInfo>();
  const sharing = new Map<Target, Shared<SkinSharing>>();
  let choice: { ref: string; files: Files } | undefined;
  let picked: typeof choice;
  let catalog: Catalog | undefined;
  let opening: { ref: string; controller: AbortController } | undefined;
  const manifests = new Manifests((ref) => ref === catalog?.source.source_ref || ref === opening?.ref);
  let closed = false;
  let generation = 0;
  let current: PreviewSession | undefined;
  // 普通、经典和两组大厅可以并行打开。离开英雄时释放已打开的容器，保留会话选择。
  const active = new Map<string, Slot>();
  let subject: string | undefined;

  function check(ctx: CallContext) {
    ctx.signal.throwIfAborted();
    if (closed) throw new Error('工作台已关闭。');
  }
  function clearListings() {
    current?.release();
    for (const slot of active.values()) discard(slot);
    active.clear();
    subject = undefined;
  }
  function reset() {
    generation++;
    clearListings();
    session.clear();
    sharing.clear();
    submitted.clear();
    catalog?.close();
    catalog = undefined;
  }
  function source(ctx: CallContext) {
    check(ctx);
    if (!catalog) throw new Error('请重新选择游戏目录。');
    return catalog;
  }
  function request(scope: TrackScope, ctx: CallContext) {
    const client = source(ctx);
    client.validate(scope);
    const verify = () => {
      if (source(ctx) !== client) throw new DOMException('来源已变化。', 'AbortError');
    };
    return { client, verify: guard(client.signal(ctx.signal), verify) };
  }
  function variant(client: Catalog, scope: TrackScope & { classic: string }) {
    const ordinary = client.target(scope);
    const classic = client.target({ ...scope, champion: scope.classic });
    if (!classic.prime || classic.prime.alias !== ordinary.alias || classic.prime.id !== ordinary.id)
      throw new Error('无法核实两种模式的英雄关联。');
    return classic;
  }
  function switchTo(target: Target) {
    const next = subjectId(target);
    if (subject !== next) clearListings();
    subject = next;
  }
  function replaceMedia(...scopes: TrackScope[]) {
    const lobbies = new Set(
      scopes.filter((s) => s.champion && skinIds(s.skin_ids).includes(0)).map((s) => 'lobby/' + s.champion),
    );
    for (const [id, slot] of active)
      if (!lobbies.has(id)) {
        current?.release();
        discard(slot);
        active.delete(id);
      }
  }
  function reserve(target: Target, scope: TrackScope, ctx: CallContext) {
    const id = slotId(target, scope.lobby);
    const slot: Slot = { key: scopeKey(scope), controller: new AbortController() };
    const previous = active.get(id);
    if (previous) {
      current?.release();
      discard(previous);
    }
    active.set(id, slot);
    const verify = () => {
      check(ctx);
      if (active.get(id) !== slot) throw new DOMException('当前查询已切换。', 'AbortError');
    };
    const signal = source(ctx).signal(ctx.signal, slot.controller.signal);
    return { slot, verify: guard(signal, verify) };
  }
  function activeListing(scope: TrackScope, ctx: CallContext) {
    const client = source(ctx);
    const target = client.target(scope);
    const id = slotId(target, scope.lobby);
    const slot = active.get(id);
    if (!slot?.listing || slot.key !== scopeKey(scope)) throw new Error('当前目录已变更，请重新选择。');
    function verify() {
      check(ctx);
      if (active.get(id) !== slot) throw new DOMException('当前查询已切换。', 'AbortError');
    }
    return { client, target, listing: slot.listing, verify };
  }
  function locate(item: Position, ctx: CallContext) {
    const { client, listing, verify } = activeListing(item.scope, ctx);
    const clip = listing.locate(item);
    return {
      ...clip,
      verify,
      async read(signal?: AbortSignal) {
        verify();
        await clip.verifySource();
        verify();
        const bytes = await clip.read(client.signal(ctx.signal, ...(signal ? [signal] : [])));
        verify();
        return bytes;
      },
    };
  }

  function job(ctx: CallContext) {
    const client = source(ctx);
    return {
      client,
      bundle,
      language: ctx.language,
      session,
      active: (item: Position) => active.get(slotId(client.target(item.scope), item.scope.lobby))?.listing,
      check: guard(client.signal(ctx.signal), () => {
        if (source(ctx) !== client) throw new DOMException('来源已变化。', 'AbortError');
      }),
    };
  }

  async function previewDelivery(input: Options, ctx: CallContext) {
    const options = structuredClone(input);
    const error = invalid(options);
    if (error) throw Object.assign(new Error(error.error ?? '导出选项无效。'), error);
    const task = job(ctx);
    const feedback = new Feedback(ctx, task.check);
    const plan = await prepare(task, options, feedback);
    task.check();
    return plan;
  }

  return {
    async describe(ctx) {
      check(ctx);
      return {
        api: { major: 1, minor: 3 },
        backend: { name: 'LAU WASM', version },
        resources: { format: bundle.format, revision: bundle.revision },
        capabilities: {
          riotCdn: structuredClone(candidates),
          sources: ['game'],
          targets: ['champion', 'map', 'item'],
          selection: 'session',
          features: [
            'browserPreferences',
            'bookmarks',
            'exportPreview',
            'lobby',
            'relations',
            'gameNames',
            'parameters',
            'sharing',
            'family',
            'multiSkin',
            'ownership',
            'locate',
            'portraits',
            'cover',
            'skinArt',
            'items',
          ],
          preview: { seek: true, waveform: true, rate: true, region: true },
          delivery: {
            targets: ['download'],
            formats: ['wem', 'wav', 'both'],
            samples: [...samples],
            multiple: true,
            zip: true,
            progress: true,
            partialZip: true,
          },
        },
      };
    },
    async resources({ revision }, ctx) {
      check(ctx);
      if (revision !== bundle.revision) throw new Error('业务资料版本已变化，请重新加载。');
      return structuredClone(bundle);
    },
    async inspectManifest(input, ctx) {
      check(ctx);
      return manifests.inspect(input, ctx);
    },
    async chooseSource(input, ctx) {
      check(ctx);
      opening?.controller.abort();
      const before = ++generation;
      let root: unknown;
      try {
        root = await choose(input);
      } catch (error) {
        check(ctx);
        if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
          return { status: 'cancelled' };
        return { status: 'unavailable' };
      }
      check(ctx);
      if (before !== generation) return { status: 'expired' };
      if (!isDirectory(root)) return { status: input.kind === 'pick' ? 'unsupported' : 'invalid' };
      const files = new Files();
      await files.scan(root);
      check(ctx);
      if (before !== generation) return { status: 'expired' };
      const locales = files.locales();
      picked = { files, ref: crypto.randomUUID() };
      return { status: 'chosen', source_ref: picked.ref, locales };
    },
    async open(input, ctx) {
      check(ctx);
      opening?.controller.abort();
      const before = ++generation;
      if (
        !input ||
        typeof input.source_ref !== 'string' ||
        !input.source_ref ||
        Object.keys(input).some((key) => !['kind', 'source_ref', 'locale'].includes(key)) ||
        (input.kind !== undefined && input.kind !== 'cdn')
      )
        throw failure('invalid', ctx.language);
      const { source_ref: ref, locale } = input;
      const cdn = input.kind === 'cdn';
      const directory = picked?.ref === ref ? picked : choice?.ref === ref ? choice : undefined;
      if (cdn && directory) throw failure('invalid', ctx.language);
      const remote = cdn ? manifests.get(ref, ctx.language) : undefined;
      if (remote && (!locale || !remote.choice.locales.includes(locale)))
        throw failure('invalid', ctx.language, 'GAME');
      const files = remote?.files ?? directory?.files;
      if (!files) throw new Error('请选择游戏目录。');
      const controller = new AbortController();
      opening = { ref, controller };
      const signal = AbortSignal.any([ctx.signal as AbortSignal, controller.signal]);
      let next: Catalog | undefined;
      const cancel = () => next?.close();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const verify = () => {
          signal.throwIfAborted();
          check(ctx);
          if (before !== generation) throw new DOMException('来源已变化。', 'AbortError');
          if (cdn) manifests.get(ref, ctx.language);
        };
        next = new Catalog(await createTools(signal), files);
        verify();
        const opened = await next.connect(ref, locale, bundle.labels.classic_rift.zh, verify);
        verify();
        // 确认新来源可用后再释放原目录、试听和凭据，取消或失败不影响原会话。
        reset();
        choice = directory;
        picked = undefined;
        catalog = next;
        return opened;
      } catch (error) {
        next?.close();
        signal.throwIfAborted();
        if (remote && next && remote.choice.lcu && (error as { error_code?: string })?.error_code !== 'expired') {
          const code =
            (error as { error_code?: string })?.error_code === 'unavailable' ? 'unavailable' : 'invalid';
          throw failure(code, ctx.language, 'LCU');
        }
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
        if (opening?.controller === controller) opening = undefined;
      }
    },
    async details(scope, ctx) {
      const client = source(ctx);
      const target = client.target(scope);
      // 联合浏览会在 familyMedia 同时查询两侧的带皮肤详情，不能使刚分配的凭据失效。
      if (!scope.skin_ids) clearListings();
      switchTo(target);
      const details = await client.details(target, client.signal(ctx.signal));
      if (source(ctx) !== client || subject !== subjectId(target)) throw new Error('对象已变化。');
      return structuredClone(details);
    },
    async media(scope, ctx) {
      const client = source(ctx);
      const target = client.target(scope);
      const key = scopeKey(scope);
      switchTo(target);
      const previous = active.get(slotId(target, scope.lobby));
      if (
        previous?.key === key &&
        previous.listing &&
        scope.known_stamp === previous.listing.directory.stamp &&
        (!scope.with_events || previous.listing.directory.events)
      )
        return { unchanged: true, stamp: scope.known_stamp };
      if (!scope.lobby) replaceMedia(scope);
      const { slot, verify: checkListing } = reserve(target, scope, ctx);
      const listing = await Listing.open(client, target, scope, checkListing);
      try {
        checkListing();
        if (scope.with_events) {
          await listing.loadEvents(client, target);
          checkListing();
        }
        slot.listing = listing;
        session.issue(scope, listing);
        return structuredClone(listing.directory);
      } catch (error) {
        listing.close();
        throw error;
      }
    },
    extensions: {
      async exportPreview(input, ctx) {
        if (input.kind === 'batch') throw new Error('该来源不支持批量任务。');
        const { item, format, name_language, organized, group_type, group_event, prefix_lobby } = input;
        const plan = await previewDelivery(
          {
            target: 'download',
            items: [item],
            format,
            name_language,
            naming_language: ctx.language,
            organized,
            group_type,
            group_event,
            prefix_lobby,
          },
          ctx,
        );
        return plan.files;
      },
      async skinSharing(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const target = client.target(scope);
        if (target.map || !target.id) return { shared: {}, independent: {} };
        const read = (check: Check) => inspect(client, target, check, (banks) => skinSharing(banks, target));
        if (!client.remote) return structuredClone(await read(verify));
        // 清单在同一来源和配音内不可变。只留最近四个英雄的判定，不持有 WAD 或媒体位置。
        if (!sharing.has(target) && sharing.size >= 4) sharing.delete(sharing.keys().next().value!);
        const result = await cached(sharing, target, verify.signal, (shared) =>
          read(guard(shared, () => client.validate(scope))),
        );
        verify();
        return structuredClone(result);
      },
      async skinFamily(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const classic = variant(client, scope);
        return structuredClone(await inspect(client, classic, verify, (banks) => family(banks, classic)));
      },
      async familyMedia(input, ctx) {
        const { client } = request(input, ctx);
        const classic = variant(client, input);
        if (!input.champion_skins?.length || !input.classic_skins?.length) throw new Error('请选择两侧的皮肤。');
        const { source_ref, source_stamp, locale } = input;
        const base = { source_ref, source_stamp, locale };
        const first = { ...base, champion: input.champion, skin_ids: input.champion_skins };
        const second = { ...base, champion: classic.alias, skin_ids: input.classic_skins };
        const ordinary = client.target(first);
        client.target(second);
        switchTo(ordinary);
        replaceMedia(first, second);
        const a = reserve(ordinary, first, ctx),
          b = reserve(classic, second, ctx);
        const checkBoth = guard(AbortSignal.any([a.verify.signal, b.verify.signal]), () => {
          a.verify();
          b.verify();
        });
        const left = await Listing.open(client, ordinary, first, checkBoth, 'joint');
        let right: Listing | undefined;
        try {
          right = await Listing.open(client, classic, second, checkBoth, 'joint');
          const events = await left.loadEvents(client, ordinary);
          checkBoth();
          const other = await right.loadEvents(client, classic);
          await Listing.compare(left, right, checkBoth);
          checkBoth();
          a.slot.listing = left;
          b.slot.listing = right;
          session.issue(first, left);
          session.issue(second, right);
          return structuredClone([
            { ...left.directory, events },
            { ...right.directory, events: other },
          ]);
        } catch (error) {
          left.close();
          right?.close();
          throw error;
        }
      },
      async ownership(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const target = client.target(scope);
        if (target.map || scope.lobby || !target.id) return [];
        return inspect(client, target, verify, (banks) => ownership(banks, target, skinIds(scope.skin_ids)));
      },
      async locate({ scope, id }, ctx) {
        const { client, verify } = request(scope, ctx);
        const target = client.target(scope);
        if (scope.lobby) throw new Error('大厅音频没有媒体编号。');
        return inspect(client, target, verify, (banks) => locateMedia(banks, target, id, scope.category));
      },
      async portrait(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const image = await portrait(client, scope, verify.signal);
        verify();
        return image;
      },
      async cover(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const image = await cover(client, scope, verify.signal);
        verify();
        return image;
      },
      async items(input, ctx) {
        const { client, verify } = request(input, ctx);
        const scope = { ...input, map: 0, category: 'ITEMS_Global' };
        const target = client.target(scope);
        const slot = active.get(slotId(target));
        const current = slot?.key === scopeKey(scope) && slot.listing;
        const listing = current || (await Listing.open(client, target, scope, verify));
        try {
          await listing.loadEvents(client, target);
          const result = await items(client, listing.directory, verify.signal);
          verify();
          if (current && slot !== active.get(slotId(target)))
            throw new DOMException('装备目录已变化。', 'AbortError');
          return structuredClone(result);
        } finally {
          if (!current) listing.close();
        }
      },
      async itemIcon(input, ctx) {
        const { client, verify } = request(input, ctx);
        const image = await itemIcon(client, input.id, verify.signal);
        verify();
        return image;
      },
      async relations(scope, ctx) {
        const { client, target, listing, verify } = activeListing(scope, ctx);
        const events = await listing.loadEvents(client, target);
        verify();
        const { stamp, warnings } = listing.directory;
        return structuredClone({ stamp, events, warnings });
      },
      async parameters({ scope, stamp, items, save }, ctx) {
        const { listing, verify } = activeListing(scope, ctx);
        if (stamp !== listing.directory.stamp) throw new Error('媒体目录已失效，请刷新。');
        if (save) throw new Error('浏览器模式不支持自动入库。');
        if (items.length < 1 || items.length > 16) throw new Error('请一次查询 1 至 16 个位置。');
        const results: Probe[] = [];
        // 按位置逐条打开，避免同时保留整批原件。缓存仅跟随本次目录中的轨道对象。
        for (const item of items) {
          try {
            const clip = locate({ ...item, scope, stamp }, ctx);
            if (clip.track.fragment) throw new Error('这是预加载片段，请选择完整来源。');
            let info = parameters.get(clip.track);
            if (!info) {
              const decoder = await import('./audio/decode');
              info = await decoder.parameters(await clip.read(), clip.filename);
              parameters.set(clip.track, info);
            }
            results.push({ ...info });
          } catch (error) {
            results.push({ error: (error as Error).message });
          }
          verify();
        }
        return results;
      },
    },
    openPreview({ item, save }, ctx) {
      if (save) throw new Error('浏览器模式不支持自动入库。');
      const task = job(ctx);
      const position = structuredClone(item);
      session.validate(task.client, position);
      const here = task.active(position);
      const local = here?.directory.stamp === position.stamp ? locate(position, ctx) : undefined;
      const fragment = '这是预加载片段，请选择完整来源。';
      if (local?.track.fragment) throw new Error(fragment);
      const read =
        local?.read ??
        ((signal: AbortSignal) => {
          const check = guard(AbortSignal.any([signal, task.check.signal]), task.check);
          return session.use(task.client, position, check, async (listing) => {
            const clip = listing.locate({ ...position, stamp: listing.directory.stamp });
            if (clip.track.fragment) throw new Error(fragment);
            await clip.verifySource();
            check();
            const data = await clip.read(check.signal);
            check();
            return data;
          });
        });
      current?.release();
      current = preview(position.id + (position.scope.lobby ? '.ogg' : '.wem'), read, ctx.signal, () => {
        current = undefined;
      });
      return current;
    },
    previewDelivery,
    async deliver(input, ctx) {
      check(ctx);
      if (input.target !== 'download') return { status: 'unsupported' };
      if (!input.submission || submitted.has(input.submission)) return { status: 'expired' };
      const options: Options = structuredClone(input);
      options.naming_language ??= ctx.language;
      const error = invalid(options);
      if (error) return error;
      const task = job(ctx);
      const feedback = new Feedback(ctx, task.check);
      submitted.add(input.submission);
      let plan;
      try {
        plan = await prepare(task, options, feedback, true);
      } catch (error) {
        task.check();
        if (error instanceof InvalidDownload) return { status: 'invalid', error: error.message };
        throw error;
      }
      task.check();
      const { files, failures = [], skipped } = plan;
      if (plan.content) download(plan);
      if (options.allowPartial) return result(files.length, failures, skipped, plan.report);
      if (!plan.content) return { status: 'invalid', error: '当前选择没有可导出的文件。' };
      return { status: 'download_started', count: 1 };
    },
    close() {
      closed = true;
      opening?.controller.abort();
      reset();
      choice = undefined;
      picked = undefined;
      manifests.close();
    },
  };
}
