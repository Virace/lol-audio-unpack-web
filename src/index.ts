import type {
  AudioInfo,
  Backend,
  CallContext,
  FamilySide,
  Position,
  Probe,
  RawTrack,
  Resources,
  TrackScope,
  PreviewSession,
} from '../contract/v1';
import { version } from '../package.json';
import { ReadCache, readSignal } from './reads';
import { guard, readInOrder, type Check } from './game/archives';
import type { Catalog, Target } from './game/catalog';
import { inspect, locateMedia, ownership, skinIds } from './game/banks';
import { family, skinSharing } from './game/sharing';
import { cover } from './game/art';
import { items, itemIcon } from './game/items';
import { VersionList } from './cdn/candidates';
import { cacheNotice, observed, stopReading } from './cdn/feedback';
import { failure } from './cdn/transport';
import { Sources } from './sources';
import { image } from './portraits';
import { Listing } from './game/listing';
import { copyRows } from './game/work-slice';
import { Selection, scopeKey } from './game/selection';
import { download, invalid, InvalidDownload, prepare, samples, type Options } from './delivery/download';
import { Feedback } from './delivery/feedback';
import { result } from './delivery/report';
import { preview, PreviewEngine } from './audio/preview';

type Slot = { key: string; controller: AbortController; listing?: Listing };
function discard(slot: Slot, reason: 'source' | 'closed' = 'source') {
  stopReading(slot.controller, reason);
  slot.listing?.close();
}
const slotId = (target: Target, lobby?: boolean) => (lobby ? 'lobby/' : 'media/') + target.alias;
const subjectId = (target: Target) => target.prime?.alias ?? target.alias;

/** 每次挂载单独创建。资源由宿主随版本提供，不在启动时访问客户端或本机服务。 */
export function createBackend(resources: Resources): Backend {
  if (resources.format !== 1 || !resources.revision) throw new Error('需要工作台格式 1 的完整业务资料。');
  const bundle = structuredClone(resources);
  const versions = new VersionList();
  const submitted = new Set<string>();
  const session = new Selection();
  const parameters = new WeakMap<RawTrack, AudioInfo>();
  const sharing = new ReadCache<Target, FamilySide>(4);
  const sources = new Sources(bundle.labels.classic_rift.zh, bundle.revision, reset);
  const audio = new PreviewEngine();
  let closed = false;
  let current: PreviewSession | undefined;
  // 普通、经典和两组大厅可以并行打开。离开英雄时释放已打开的容器，保留会话选择。
  const active = new Map<string, Slot>();
  let subject: string | undefined;
  let pendingFamily: { champion: string; controller: AbortController } | undefined;

  function check(ctx: CallContext) {
    ctx.signal.throwIfAborted();
    if (closed) throw new Error('工作台已关闭。');
  }
  function clearListings() {
    current?.release();
    for (const slot of active.values()) discard(slot, closed ? 'closed' : 'source');
    active.clear();
    subject = undefined;
  }
  function reset() {
    cancelFamily();
    clearListings();
    audio.close();
    session.clear();
    sharing.clear();
    submitted.clear();
  }
  function source(ctx: CallContext) {
    check(ctx);
    if (!sources.catalog) throw new Error('请重新选择游戏目录。');
    return sources.catalog;
  }
  function sourceCheck(client: Catalog, ctx: CallContext) {
    return guard(client.signal(ctx.signal), () => {
      if (source(ctx) !== client) throw new DOMException('来源已变化。', 'AbortError');
    });
  }
  function request(scope: TrackScope, ctx: CallContext, background = false) {
    ctx = observed(ctx, background);
    const client = source(ctx);
    client.validate(scope);
    return { client, verify: sourceCheck(client, ctx) };
  }
  function cancelFamily() {
    if (pendingFamily) stopReading(pendingFamily.controller, closed ? 'closed' : 'source');
    pendingFamily = undefined;
  }
  function switchTo(target: Target) {
    const next = subjectId(target);
    if (pendingFamily && pendingFamily.champion !== next) cancelFamily();
    if (subject !== next) clearListings();
    subject = next;
  }
  function replaceMedia() {
    // switchTo 已处理英雄切换。同一英雄的两组大厅都不依赖本次选择的皮肤。
    for (const [id, slot] of active)
      if (id.startsWith('media/')) {
        current?.release();
        discard(slot);
        active.delete(id);
      }
  }
  function slotCheck(client: Catalog, id: string, slot: Slot, ctx: CallContext) {
    return guard(client.signal(ctx.signal, slot.controller.signal), () => {
      check(ctx);
      if (active.get(id) !== slot) throw new DOMException('当前查询已切换。', 'AbortError');
    });
  }
  function reserve(target: Target, scope: TrackScope, ctx: CallContext, key = scopeKey(scope)) {
    const id = slotId(target, scope.lobby);
    const slot: Slot = { key, controller: new AbortController() };
    const previous = active.get(id);
    if (previous) {
      current?.release();
      discard(previous);
    }
    active.set(id, slot);
    return { slot, verify: slotCheck(source(ctx), id, slot, ctx) };
  }
  function activeListing(scope: TrackScope, ctx: CallContext) {
    const client = source(ctx);
    const target = client.target(scope);
    const id = slotId(target, scope.lobby);
    const slot = active.get(id);
    if (!slot?.listing || slot.key !== scopeKey(scope)) throw new Error('当前目录已变更，请重新选择。');
    return { client, target, listing: slot.listing, verify: slotCheck(client, id, slot, ctx) };
  }
  async function readClip(clip: ReturnType<Listing['locate']>, verify: Check, signal?: AbortSignal) {
    verify();
    await clip.verifySource();
    verify();
    const bytes = await clip.read(signal ? readSignal(verify.signal, signal) : verify.signal);
    verify();
    return bytes;
  }

  function job(ctx: CallContext) {
    const client = source(ctx);
    return {
      client,
      bundle,
      language: ctx.language,
      session,
      active: (item: Position) => active.get(slotId(client.target(item.scope), item.scope.lobby))?.listing,
      check: sourceCheck(client, ctx),
    };
  }

  async function previewDelivery(input: Options, ctx: CallContext) {
    ctx = observed(ctx);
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
          riotCdn: { manifests: [], pairs: [], versions: true },
          sources: ['game'],
          targets: ['champion', 'map', 'item'],
          selection: 'session',
          features: [
            'browserPreferences',
            'prepareSource',
            'readProgress',
            'exportPreview',
            'lobby',
            'relations',
            'gameNames',
            'parameters',
            'sharing',
            'family',
            'classicChampions',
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
    async manifestVersions(ctx) {
      check(ctx);
      const result = await versions.read(ctx);
      check(ctx);
      return result;
    },
    async inspectManifest(input, ctx) {
      check(ctx);
      return sources.inspect(input, ctx);
    },
    async chooseSource(input, ctx) {
      check(ctx);
      return sources.choose(input, ctx);
    },
    async prepareSource(input, ctx) {
      check(ctx);
      return sources.prepare(input, ctx);
    },
    async preparedPortrait(input, ctx) {
      check(ctx);
      return sources.preparedPortrait(input, ctx);
    },
    async discardPreparation({ preparation }, ctx) {
      check(ctx);
      sources.discard(preparation);
    },
    async open(input, ctx) {
      check(ctx);
      return sources.open(input, ctx);
    },
    async details(scope, ctx) {
      ctx = observed(ctx);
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
      ctx = observed(ctx);
      const client = source(ctx);
      const target = client.target(scope);
      const key = scopeKey(scope);
      switchTo(target);
      if (!scope.lobby) cancelFamily();
      const previous = active.get(slotId(target, scope.lobby));
      if (
        previous?.key === key &&
        previous.listing &&
        scope.known_stamp === previous.listing.directory.stamp &&
        !previous.listing.directory.warnings?.length &&
        (!scope.with_events || previous.listing.directory.events)
      ) {
        if (client.remote) cacheNotice(ctx.signal, scope.lobby ? 'LCU' : 'GAME');
        return { unchanged: true, stamp: scope.known_stamp };
      }
      if (!scope.lobby) replaceMedia();
      const { slot, verify: checkListing } = reserve(target, scope, ctx, key);
      const listing = await Listing.open(
        client,
        target,
        { ...scope, with_events: !!scope.with_events },
        checkListing,
      );
      try {
        checkListing();
        if (scope.with_events) {
          await listing.loadEvents(client, target, checkListing.signal);
          checkListing();
        }
        const { tracks, events, ...meta } = listing.directory;
        const result = {
          ...structuredClone(meta),
          tracks: await copyRows(tracks, checkListing.signal),
          ...(events && { events: await copyRows(events, checkListing.signal) }),
        };
        checkListing();
        slot.listing = listing;
        session.issue(slot.key, listing);
        return result;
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
        if (!client.remote) return structuredClone((await read(verify)).sharing);
        // Target 绑定本次清单、配音和英雄。共享关系不依赖传入的皮肤，只有完整结果才可复用。
        if (sharing.ready(target)) cacheNotice(verify.signal, 'GAME');
        const result = await sharing.get(
          target,
          verify.signal,
          (shared) => read(guard(shared, () => client.validate(scope))),
          (side) => side.skins.every(({ skin }) => Array.isArray(side.sharing.independent[skin])),
        );
        verify();
        return structuredClone(result.sharing);
      },
      async classicChampions(input, ctx) {
        ctx = observed(ctx);
        check(ctx);
        const client = sources.catalog;
        if (!client) throw failure('expired', ctx.language);
        const scope = input?.scope;
        if (
          !client.remote ||
          !scope ||
          Object.keys(scope).length !== 3 ||
          Object.keys(input).length !== 2 ||
          (input.all === true
            ? input.champion !== undefined
            : input.all !== undefined || typeof input.champion !== 'string')
        )
          throw failure('invalid', ctx.language);
        const { source_ref, source_stamp, locale } = client.source;
        if (scope.source_ref !== source_ref || scope.source_stamp !== source_stamp || scope.locale !== locale)
          throw failure('expired', ctx.language);
        if (
          input.champion !== undefined &&
          !client.source.entries.some((e) => e.group === 'champion' && !e.special && e.id === input.champion)
        )
          throw failure('invalid', ctx.language);
        const verify = sourceCheck(client, ctx);
        const result = await client.classicChampions(input.champion, verify.signal);
        verify();
        return structuredClone(result);
      },
      async skinFamily(scope, ctx) {
        const { client, verify } = request(scope, ctx);
        const classic = await client.variant(scope, verify.signal);
        verify();
        return structuredClone(await inspect(client, classic, verify, (banks) => family(banks, classic)));
      },
      async familyMedia(input, ctx) {
        ctx = observed(ctx);
        const client = source(ctx);
        const verify = sourceCheck(client, ctx);
        if (!input.champion_skins?.length || !input.classic_skins?.length) throw new Error('请选择两侧的皮肤。');
        const { source_ref, source_stamp, locale } = input;
        const base = { source_ref, source_stamp, locale };
        const first = { ...base, champion: input.champion, skin_ids: input.champion_skins };
        const ordinary = client.target(first);
        // 核实经典身份时还没有目录槽位。先响应改选，避免迟到的关联切回旧英雄。
        cancelFamily();
        const controller = new AbortController();
        pendingFamily = { champion: input.champion, controller };
        const signal = readSignal(verify.signal, controller.signal);
        let classic: Target;
        try {
          classic = await client.variant(input, signal);
          signal.throwIfAborted();
          verify();
        } finally {
          if (pendingFamily?.controller === controller) pendingFamily = undefined;
        }
        const second = { ...base, champion: classic.alias, skin_ids: input.classic_skins };
        client.target(second);
        switchTo(ordinary);
        replaceMedia();
        const a = reserve(ordinary, first, ctx),
          b = reserve(classic, second, ctx);
        const checkBoth = guard(readSignal(a.verify.signal, b.verify.signal), () => {
          a.verify();
          b.verify();
        });
        const left = await Listing.open(client, ordinary, first, checkBoth, 'joint');
        let right: Listing | undefined;
        try {
          right = await Listing.open(client, classic, second, checkBoth, 'joint');
          const events = await left.loadEvents(client, ordinary, checkBoth.signal);
          checkBoth();
          const other = await right.loadEvents(client, classic, checkBoth.signal);
          await Listing.compare(left, right, checkBoth);
          checkBoth();
          a.slot.listing = left;
          b.slot.listing = right;
          session.issue(a.slot.key, left);
          session.issue(b.slot.key, right);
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
        const slot = active.get(slotId(target));
        const tracks = slot?.key === scopeKey(scope) ? slot.listing?.directory.tracks : undefined;
        return inspect(client, target, verify, (banks) =>
          ownership(banks, target, skinIds(scope.skin_ids), tracks),
        );
      },
      async locate({ scope, id }, ctx) {
        const { client, verify } = request(scope, ctx);
        const target = client.target(scope);
        if (scope.lobby) throw new Error('大厅音频没有媒体编号。');
        return inspect(client, target, verify, (banks) => locateMedia(banks, target, id, scope.category));
      },
      async portrait(scope, ctx) {
        const { verify } = request(scope, ctx, true);
        const result = await image(ctx, () => sources.portrait(scope, verify.signal));
        verify();
        return result;
      },
      async cover(scope, ctx) {
        const { client, verify } = request(scope, ctx, scope.skin_art === 'loading' || scope.skin_art === 'tile');
        const result = await image(ctx, () => cover(client, scope, verify.signal));
        verify();
        return result;
      },
      async items(input, ctx) {
        const { client, verify } = request(input, ctx);
        const scope = { ...input, map: 0, category: 'ITEMS_Global' };
        const target = client.target(scope);
        const slot = active.get(slotId(target));
        const current = slot?.key === scopeKey(scope) && slot.listing;
        const listing = current || (await Listing.open(client, target, scope, verify));
        try {
          await listing.loadEvents(client, target, verify.signal);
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
        const { client, verify } = request(input, ctx, true);
        const result = await image(ctx, () => itemIcon(client, input.id, verify.signal));
        verify();
        return result;
      },
      async relations(scope, ctx) {
        ctx = observed(ctx);
        const { client, target, listing, verify } = activeListing(scope, ctx);
        const events = await listing.loadEvents(client, target, verify.signal);
        verify();
        const { stamp, warnings } = listing.directory;
        const rows = await copyRows(events, verify.signal);
        verify();
        return { stamp, events: rows, warnings: structuredClone(warnings) };
      },
      async parameters({ scope, stamp, items, save }, ctx) {
        ctx = observed(ctx, true);
        const { client, listing, verify } = activeListing(scope, ctx);
        if (stamp !== listing.directory.stamp) throw new Error('媒体目录已失效，请刷新。');
        if (save) throw new Error('浏览器模式不支持自动入库。');
        if (items.length < 1 || items.length > 16) throw new Error('请一次查询 1 至 16 个位置。');
        // 多位置调用按原顺序返回。大原件单独排队，避免并行解码时占用整批原件的内存。
        let large = Promise.resolve();
        const results = await readInOrder(client.remote, items, async (item): Promise<Probe> => {
          verify();
          try {
            const clip = listing.locate({ ...item, scope, stamp });
            if (clip.track.fragment) {
              const error =
                ctx.language === 'en'
                  ? 'Select the complete audio. This is a prefetch fragment.'
                  : '这是预加载片段，请选择完整来源。';
              return { error };
            }
            let info = parameters.get(clip.track);
            if (info && client.remote) cacheNotice(verify.signal, scope.lobby ? 'LCU' : 'GAME');
            if (!info) {
              const probe = async () => {
                const [decoder, bytes] = await Promise.all([import('./audio/decode'), readClip(clip, verify)]);
                return decoder.parameters(bytes, clip.filename);
              };
              if (clip.track.bytes > 4 * 1024 ** 2) {
                const next = large.then(probe);
                large = next.then(
                  () => {},
                  () => {},
                );
                info = await next;
              } else info = await probe();
              verify();
              parameters.set(clip.track, info);
            }
            return { ...info };
          } catch (cause) {
            verify();
            let error = ctx.language === 'en' ? 'Could not read the audio parameters.' : '无法读取音频参数。';
            if (
              client.remote &&
              cause instanceof Error &&
              'error_code' in cause &&
              (cause.error_code === 'expired' || cause.error_code === 'unavailable')
            )
              error = failure(cause.error_code, ctx.language, scope.lobby ? 'LCU' : 'GAME').message;
            else if (cause instanceof DOMException && cause.name === 'NotAllowedError')
              error =
                ctx.language === 'en'
                  ? 'Cannot read the game folder. Check read access.'
                  : '无法读取游戏目录，请检查读取权限。';
            return { error };
          }
        });
        verify();
        return results;
      },
    },
    openPreview({ item, save }, ctx) {
      ctx = observed(ctx);
      if (save) throw new Error('浏览器模式不支持自动入库。');
      const task = job(ctx);
      const position = structuredClone(item);
      const target = session.validate(task.client, position);
      const id = slotId(target, position.scope.lobby);
      const slot = active.get(id);
      const playable = (listing: Listing, item: Position) => {
        const clip = listing.locate(item);
        if (clip.track.fragment) throw new Error('这是预加载片段，请选择完整来源。');
        return clip;
      };
      let read: (signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;
      if (slot?.listing && slot.listing.directory.stamp === position.stamp) {
        const clip = playable(slot.listing, position);
        const verify = slotCheck(task.client, id, slot, ctx);
        read = (signal: AbortSignal) => readClip(clip, verify, signal);
      } else {
        read = (signal: AbortSignal) => {
          const check = guard(readSignal(signal, task.check.signal), task.check);
          return session.use(task.client, position, check, (listing) =>
            readClip(playable(listing, { ...position, stamp: listing.directory.stamp }), check),
          );
        };
      }
      current?.release();
      current = preview(audio, position.id + (position.scope.lobby ? '.ogg' : '.wem'), read, ctx.signal, () => {
        current = undefined;
      });
      return current;
    },
    previewDelivery,
    async deliver(input, ctx) {
      ctx = observed(ctx);
      check(ctx);
      if (input.target !== 'download') return { status: 'unsupported' };
      if (!input.submission || submitted.has(input.submission)) return { status: 'expired' };
      const options: Options = structuredClone(input);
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
      versions.close();
      reset();
      sources.close();
    },
  };
}
