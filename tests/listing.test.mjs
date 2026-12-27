import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { backend, ctx, vite } from './backend.mjs';
import { freshTab } from './tab.mjs';

const { Listing } = await vite.ssrLoadModule('/src/game/listing.ts');
const { ListingStore } = await vite.ssrLoadModule('/src/game/listing-store.ts');
const { EventCache } = await vite.ssrLoadModule('/src/game/event-cache.ts');
const { ReadCache } = await vite.ssrLoadModule('/src/reads.ts');
const { ResourceStore } = await vite.ssrLoadModule('/src/cdn/storage.ts');
const { guard } = await vite.ssrLoadModule('/src/game/archives.ts');
globalThis.fetch = async (url) => {
  assert.ok(url.endsWith('/core.wasm'));
  return new Response(readFileSync(new URL(import.meta.resolve('lol-audio-event-semantics-web/core.wasm'))));
};

const target = { alias: 'Urgot', id: 6 };
const wad = 'Game/DATA/FINAL/Champions/Urgot.wad.client';
const voiceWad = wad.replace('.wad', '.zh_CN.wad');
const voice = 'ASSETS/Sounds/Wwise2016/VO/en_US/a_audio.bnk';
const localized = voice.replace('en_US', 'zh_CN');
const event = { name: 'Play_vo_Urgot_FirstEncounter3DAhri', hash: 3146034146 };
const sfx = 16526306,
  vo = 46459726;
const base = 'SFX/base_audio.bnk';
const original = [1, 2, 3, 4];
const truncated = [0, 2, 3, 4];
const signal = new AbortController().signal;

// 从跨皮肤引用缩减为一个 VO、一个外部 SFX 和原皮、9、15 号中的副本。只替代文件与格式库，
// 声明分组、缺失求解、逐件核实、位置签发和再次打开全部走产品实现。
function fixture({
  remote = true,
  copies = [original, original, original],
  duplicate = false,
  voices = [[localized, voiceWad]],
  listings,
  sibling = false,
} = {}) {
  const origins = new Map();
  const reads = [];
  const parsed = [];
  const add = (path, name = wad) => origins.set(path, { name, path, entry: { size: 4, pathHash: path } });
  const units = new Map();
  const banks = new Map();
  const skins = [0, 9, 15].slice(0, copies.length).concat(23);
  if (sibling) skins.push(24);
  for (const [index, skin] of skins.entries()) {
    const bin = 'data/characters/urgot/skins/skin' + skin + '.bin';
    const path = skin === 0 ? base : 'SFX/' + skin + '_audio.bnk';
    add(bin);
    const bankPath = skin >= 23 ? ['vo_events.bnk', voice] : [path];
    units.set(bin, { category: 'Urgot', bankPath, events: skin >= 23 ? [event] : [] });
    if (skin < 23) {
      add(path);
      banks.set(path, { id: sfx, bytes: copies[index] });
    }
  }
  add('vo_events.bnk', voiceWad);
  for (const [path, name] of voices) {
    add(path, name);
    banks.set(path, { id: vo, bytes: [5, 6] });
  }
  const files = {
    remote,
    close() {},
    prefetch() {},
    find: (path) => (origins.has(path) ? [origins.get(path)] : []),
    unique(path) {
      assert.ok(origins.has(path), path);
      return origins.get(path);
    },
    asset: (hit) => hit.path,
    window: ({ path }) => ({ input: { path, close() {} }, read: (_signal, fn) => fn() }),
    async *readPaths(paths, _kind, _parallel, read) {
      for (const p of paths) yield await read(p);
    },
  };
  const tools = {
    events: {
      parseBin(path) {
        parsed.push(path);
        return { complete: true, groups: [{ bankUnits: [units.get(path)] }] };
      },
      graph: () => ({
        addBank() {},
        close() {},
        prefetch: () => [],
        objects: () => [{ kind: 2, sourceId: sfx }],
        resolvePlayback: (_hash, { bank }) => ({
          play: {
            status: 'complete',
            mediaIds: [vo, sfx],
            mediaSources: [vo, sfx].map((mediaId) => ({ bank, mediaId })),
            missingIds: [],
            emptyIds: [],
            unsupportedIds: [],
            missingBanks: [],
            ambiguousBanks: [],
          },
          resolution: { status: 'complete', actions: [] },
          controlOnly: false,
          nestedEvents: [],
          unresolvedEvents: [],
        }),
      }),
    },
    media: {
      openBnk({ path }) {
        const { id, bytes } = banks.get(path);
        return {
          hasData: true,
          recoveryIssues: [],
          files: bytes
            ? (duplicate && path === base ? [0, 4] : [0]).map((offset) => ({ id, length: bytes.length, offset }))
            : [],
          readWem() {
            reads.push(path);
            return Uint8Array.from(bytes);
          },
          close() {},
        };
      },
      inspectWem: (bytes) => ({ status: bytes[0] ? 'complete' : 'truncated' }),
    },
  };
  const catalog = {
    remote,
    listings,
    tools,
    source: { source_stamp: crypto.randomUUID(), locale: 'zh_CN', metadata_locale: 'zh_CN' },
    links: new EventCache(),
    declarations: new ReadCache(8),
    skinNumbers: () => skins,
    details: () => ({ skins: skins.map((skin) => ({ skin })) }),
    archives: () => files,
    archive: () => files,
    archivePaths: () => [wad, voiceWad],
    signal: (...signals) => AbortSignal.any(signals),
    target: () => target,
    verify() {},
    aliases: () => [],
    subject() {},
  };
  return {
    reads,
    parsed,
    origins,
    catalog,
    async open(t, skin_ids = [23], with_events = true, mode = 'browse', request = signal) {
      const listing = await Listing.open(
        catalog,
        target,
        { skin_ids, with_events },
        guard(request, () => {}),
        mode,
      );
      t.after(() => listing.close());
      const events = await listing.loadEvents(catalog, target, request);
      return { listing, events, ...listing.directory };
    },
  };
}

test('后端先签发位置再按需加载事件，改选时不接受上次迟到的查询', async (t) => {
  const { catalog } = fixture();
  const b = backend(t, catalog);
  const s = { champion: 'Urgot', skin_ids: [23], with_events: false };
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const details = catalog.details;
  catalog.details = async () => {
    started.resolve();
    await gate.promise;
    return details();
  };
  const late = assert.rejects(b.media({ ...s, skin_ids: [0] }, ctx()), { name: 'AbortError' });
  await started.promise;
  catalog.details = details;
  const current = b.media(s, ctx());
  gate.resolve();
  await late;
  const m = await current;
  assert.equal(m.events, undefined);
  assert.deepEqual(
    m.tracks.map((t) => t.id),
    [vo, sfx],
  );
  const r = await b.extensions.relations(s, ctx());
  assert.equal(r.stamp, m.stamp);
  assert.deepEqual(r.events[0].targets, [
    [vo, voiceWad + '/' + localized],
    [sfx, wad + '/' + base],
  ]);
  assert.deepEqual(await b.media({ ...s, known_stamp: m.stamp, with_events: true }, ctx()), {
    unchanged: true,
    stamp: m.stamp,
  });
});

test('单选直存重新取原件且不接受过期位置', async (t) => {
  const f = fixture();
  const { listing, tracks, events, stamp, warnings } = await f.open(t, [23], false);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    tracks.map((x) => x.id),
    [vo, sfx],
  );
  assert.deepEqual(events[0].targets, [
    [vo, voiceWad + '/' + localized],
    [sfx, wad + '/' + base],
  ]);
  const item = { stamp, id: sfx, source: wad + '/' + base, preferred: event.name };
  f.reads.length = 0;
  assert.deepEqual([...(await listing.locate(item).read(signal))], original);
  assert.deepEqual(f.reads, [base]);
  assert.throws(() => listing.locate({ ...item, stamp: 'expired' }));
  assert.throws(() => listing.locate({ ...item, source: voiceWad + '/' + base }));
});

test('合选已有同一位置，仍给 23 号原名关联音效且不重复签发', async (t) => {
  const { tracks, events } = await fixture().open(t, [0, 23]);
  assert.equal(tracks.length, 2);
  assert.deepEqual(tracks.find((t) => t.id === sfx).skins, [0, 23]);
  assert.deepEqual(events[0].skins, [23]);
  assert.deepEqual(events[0].targets, [
    [vo, voiceWad + '/' + localized],
    [sfx, wad + '/' + base],
  ]);
});

for (const [name, copies, duplicate] of [
  ['同一容器重复编号', [original, original], true],
  ['同号等长不同内容', [original, [1, 2, 3, 5]]],
  ['前两份相同而第三份内容冲突', [original, original, [1, 2, 3, 5]]],
  ['仅第二份损坏', [original, truncated]],
  ['两份字节相同却均不完整', [truncated, truncated]],
  ['真缺件', [null, null]],
]) {
  test(name + '不能借用其他皮肤', async (t) => {
    const { tracks, events } = await fixture({ copies, duplicate }).open(t);
    assert.deepEqual(
      tracks.map((t) => t.id),
      [vo],
    );
    assert.deepEqual(events[0].targets, [[vo, voiceWad + '/' + localized]]);
    assert.deepEqual(events[0].missing_media, [sfx]);
  });
}

for (const remote of [false, true]) {
  test((remote ? '清单' : '目录') + '仅接受所选语言 WAD 中唯一的配音路径', async (t) => {
    for (const path of [voice, localized]) {
      const { tracks } = await fixture({ remote, voices: [[path, voiceWad]] }).open(t);
      assert.deepEqual(
        tracks.filter((t) => t.id === vo).map((t) => t.source),
        [voiceWad + '/' + path],
      );
    }
    for (const voices of [
      [
        [voice, voiceWad],
        [localized, voiceWad],
      ],
      [[localized, wad]],
    ]) {
      await assert.rejects(fixture({ remote, voices }).open(t), /来源不唯一/);
    }
  });
}

function checkSkin23({ tracks, events, warnings }) {
  const targets = [
    [vo, voiceWad + '/' + localized],
    [sfx, wad + '/' + base],
  ];
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    tracks.map(({ id, source }) => [id, source]),
    targets,
  );
  for (const track of tracks) assert.deepEqual(track.skins ?? [23], [23]);
  assert.equal(events.length, 1);
  const [row] = events;
  assert.deepEqual([row.name, row.hash, row.skins ?? [23]], [event.name, event.hash, [23]]);
  assert.deepEqual(row.targets, targets);
  assert.deepEqual(row.missing_media ?? [], []);
  assert.deepEqual(row.missing_ids ?? [], []);
}

test('旧派生目录重算和重开命中均恢复 23 号的引用，切到 9 号只留本款音效', async (t) => {
  globalThis.indexedDB = new IDBFactory();
  const storage = new ResourceStore('example');
  t.after(() => storage.close());
  const key = JSON.stringify([
    1,
    'res',
    'game',
    'lcu',
    'zh_CN',
    'zh_CN',
    'champion',
    'Urgot',
    6,
    null,
    [23],
    null,
  ]);
  const track = { id: vo, type: 'VO', source: voiceWad + '/' + localized, bytes: 2, position: 0 };
  const row = { ...event, category: 'Urgot', tag: 'other', targets: [[vo, track.source]], missing_media: [sfx] };
  const bytes = gzipSync(JSON.stringify({ tracks: [track], events: [row], dialogue: [] }));
  assert.ok(await storage.putDerived('listing', 'GAME', key, signal, [bytes]));
  const listings = new ListingStore(storage, 'game', 'lcu', 'res');
  const cold = fixture({ listings }),
    warm = fixture({ listings });
  const first = await cold.open(t);
  checkSkin23(first);
  assert.ok(cold.reads.length);
  const b = backend(t, warm.catalog);
  const scope = { champion: 'Urgot', skin_ids: [23], with_events: true };
  const second = await b.media(scope, ctx());
  checkSkin23(second);
  assert.deepEqual(second.events, first.events);
  assert.notEqual(second.tracks[0].position, first.tracks[0].position);
  assert.deepEqual(warm.reads, []);
  const changed = await b.media({ ...scope, skin_ids: [9], known_stamp: second.stamp }, ctx());
  assert.notEqual(changed.stamp, second.stamp);
  assert.deepEqual(
    changed.tracks.map(({ id, source, skins }) => [id, source, skins ?? [9]]),
    [[sfx, wad + '/SFX/9_audio.bnk', [9]]],
  );
  assert.deepEqual(changed.events, []);
  checkSkin23(await b.media({ ...scope, known_stamp: changed.stamp }, ctx()));
});

test('取消一个订阅不影响同一读取，清空后迟到的结果也不能覆盖新来源', async () => {
  const cache = new ReadCache(2);
  const old = Promise.withResolvers(),
    ac = new AbortController();
  const one = cache.get('bin', ac.signal, () => old.promise);
  const two = cache.get('bin', signal, () => assert.fail('重复读取'));
  await Promise.resolve();
  ac.abort();
  await assert.rejects(one, { name: 'AbortError' });
  old.resolve(23);
  assert.equal(await two, 23);
  const late = Promise.withResolvers();
  const before = cache.get('wad', signal, () => late.promise);
  await Promise.resolve();
  cache.clear();
  assert.equal(await cache.get('wad', signal, () => 32), 32);
  late.resolve(23);
  await assert.rejects(before, { name: 'AbortError' });
  assert.equal(await cache.get('wad', signal, () => assert.fail('丢失新来源')), 32);
});

function tab(t) {
  const pins = freshTab(t);
  const storage = new ResourceStore('example');
  t.after(() => storage.close());
  const listings = new ListingStore(storage, 'game', 'lcu', 'res');
  return { listings, pins, storage, create: (options) => fixture({ listings, sibling: true, ...options }) };
}
const allCopies = [base, 'SFX/9_audio.bnk', 'SFX/15_audio.bnk'];
const fullScan = (f) => f.parsed.some((p) => p.endsWith('/skin9.bin'));

test('同声明换肤不沿用旧选择，同一会话省去已验证的比较，直存仍拒绝原件变动', async (t) => {
  const first = [...original];
  const f = tab(t).create({ copies: [first, original, original] });
  checkSkin23(await f.open(t));
  assert.deepEqual(f.reads, allCopies);
  f.reads.length = 0;
  const { listing, tracks, stamp, events } = await f.open(t, [24], true, 'joint');
  assert.deepEqual(f.reads, []);
  assert.deepEqual(
    tracks.map((x) => x.skins ?? [24]),
    [[24], [24]],
  );
  assert.deepEqual(events[0].targets, [
    [vo, voiceWad + '/' + localized],
    [sfx, wad + '/' + base],
  ]);
  const clip = listing.locate({ id: sfx, stamp, source: wad + '/' + base });
  assert.deepEqual([...(await clip.read(signal))], original);
  first[3]++;
  await assert.rejects(clip.read(signal), /原件/);
  assert.deepEqual(f.reads, [base, base]);
});

test('刷新后按全查范围重读三个副本，第三份等长冲突必须重查并保留缺件', async (t) => {
  const { create } = tab(t);
  checkSkin23(await create().open(t));
  const fresh = create();
  checkSkin23(await fresh.open(t, [23], true, 'joint'));
  assert.deepEqual(fresh.reads, allCopies);
  assert.equal(fullScan(fresh), false);
  const bad = create({ copies: [original, original, [1, 2, 3, 5]] });
  const { tracks, events } = await bad.open(t, [23], true, 'joint');
  assert.equal(fullScan(bad), true);
  assert.deepEqual(bad.reads, [...allCopies, ...allCopies]);
  assert.deepEqual(
    tracks.map((x) => x.id),
    [vo],
  );
  assert.deepEqual(events[0].missing_media, [sfx]);
});

test('未核持久记录、换清单、改资源或声明及目录均须全查', async (t) => {
  const { create, storage, pins } = tab(t);
  const first = create();
  checkSkin23(await first.open(t));
  const [[label, pin]] = pins;
  const key = pin.slice(0, pin.lastIndexOf('/'));
  const originalValue = (await storage.get('metadata', 'GAME', key, signal)).bytes;
  const forged = JSON.parse(new TextDecoder().decode(originalValue));
  forged[0].copies.pop();
  // 重写派生记录也会重算其自带摘要。仍须与本标签页全查取得的摘要比较。
  await storage.putDerived('metadata', 'GAME', key, signal, [new TextEncoder().encode(JSON.stringify(forged))]);
  const invalid = create();
  checkSkin23(await invalid.open(t, [23], true, 'joint'));
  assert.equal(fullScan(invalid), true);
  for (const f of [
    create({ listings: new ListingStore(storage, 'other', 'lcu', 'res') }),
    create({ listings: new ListingStore(storage, 'game', 'other', 'res') }),
    create({ listings: new ListingStore(storage, 'game', 'lcu', 'new') }),
    create({ listings: new ListingStore(storage, 'game', undefined, 'res') }),
    create({ remote: false }),
    create(),
  ]) {
    pins.set(label, pin);
    if (f.catalog.listings === first.catalog.listings && f.catalog.remote)
      f.origins.get('data/characters/urgot/skins/skin15.bin').entry.checksum = 2n;
    checkSkin23(await f.open(t, [23], true, 'joint'));
    assert.equal(fullScan(f), true);
  }
  pins.clear();
  const another = create();
  checkSkin23(await another.open(t, [23], true, 'joint'));
  assert.equal(fullScan(another), true);
});

test('核实最后一个副本时取消不留下可复用结果，重试从原件重查', async (t) => {
  const { create, pins } = tab(t);
  const f = create();
  const ac = new AbortController();
  const media = f.catalog.tools.media;
  const inspect = media.inspectWem;
  media.inspectWem = (bytes) => {
    if (f.reads.length === 3) ac.abort();
    return inspect(bytes);
  };
  await assert.rejects(f.open(t, [23], true, 'joint', ac.signal), { name: 'AbortError' });
  assert.equal(pins.size, 0);
  assert.deepEqual(f.reads, allCopies);
  media.inspectWem = inspect;
  f.reads.length = 0;
  checkSkin23(await f.open(t, [23], true, 'joint'));
  assert.deepEqual(f.reads, allCopies);
  assert.equal(pins.size, 1);
});

test('本地证据逐项限定双清单、解释版本、身份、语言、覆盖及 WAD 条目', async () => {
  const { selectCandidates } = await vite.ssrLoadModule('/src/game/supplement-proof.ts');
  const source = 'Urgot.wad.client/' + base;
  function example() {
    const scope = {
      game: { id: 'GAME', sha256: 'G' },
      lcu: { id: 'LCU', sha256: 'L' },
      kind: 'ordinary',
      alias: 'Urgot',
      championId: 6,
      locale: 'zh_CN',
      skin: 23,
    };
    const container = {
      wad: 'Urgot.wad.client',
      path: base,
      declaredBy: [0],
      pathHash: '0000000000000001',
      entryHash: '0000000000000002',
      wadOffset: '20',
      bytes: '120',
    };
    const proof = {
      format: 'supplement-v1',
      scope,
      coverage: { skins: [0, 23] },
      containers: { [source]: container },
      media: [{ id: sfx, candidates: [{ source, sha256: 'a'.repeat(64), offset: '4', bytes: 4 }] }],
    };
    const entry = { type: 0, compressedSize: 120, size: 120, pathHash: 1n, checksum: 2n, offset: 20n };
    const catalog = {
      listings: { pair: { game: 'GAME.G', lcu: 'LCU.L' } },
      source: { locale: 'zh_CN', metadata_locale: 'zh_CN' },
    };
    return [
      proof,
      { catalog, files: { unique: () => ({ name: wad, entry }) } },
      { ...target },
      { skins: [23] },
      [0, 23],
      new Map([[sfx, []]]),
    ];
  }
  assert.equal(selectCandidates(...example())[0].copies[0].path, base);
  for (const change of [
    ([p]) => (p.format = 'supplement-v0'),
    ([p]) => (p.scope.game.sha256 = 'other'),
    ([p]) => (p.scope.lcu.id = 'previous'),
    ([, b]) => (b.catalog.source.locale = 'en_US'),
    ([, b]) => (b.catalog.source.metadata_locale = 'en_US'),
    ([, , t]) => (t.prime = { alias: 'Urgot', id: 6 }),
    ([, , t]) => t.id++,
    ([, , , g]) => (g.skins = [24]),
    ([, , , , ids]) => ids.push(32),
    ([p]) => p.media[0].id++,
    ([p]) => (p.containers[source].entryHash = '0000000000000003'),
    ([p]) => p.containers[source].declaredBy.push(23),
  ]) {
    const args = example();
    change(args);
    assert.equal(selectCandidates(...args), undefined, String(change));
  }
});
