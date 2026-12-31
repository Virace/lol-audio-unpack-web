import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backend, ctx, vite } from './backend.mjs';

const { Catalog } = await vite.ssrLoadModule('/src/game/catalog.ts');
const { Listing } = await vite.ssrLoadModule('/src/game/listing.ts');
const prime = { alias: 'Akali', id: 84 };
const classic = { alias: 'Jade_Akali', id: 60084, prime };
const other = { alias: 'Urgot', id: 6 };
const lobby = ({ alias }) => ({ champion: alias, lobby: true, category: 'Lobby' });

function fixture(t) {
  // 只控制 LCU 目录的返回时机。16.24 简中经典台词取自普通英雄，选人音效各有原件。
  const gate = Promise.withResolvers();
  const catalog = new Catalog({}, { remote: true, open() {} });
  t.after(() => catalog.close());
  catalog.source = { source_stamp: crypto.randomUUID(), locale: 'zh_CN' };
  catalog.target = ({ champion }) => [prime, classic, other].find((hero) => hero.alias === champion);
  catalog.variant = async () => classic;
  catalog.packages = async (locale) => {
    await gate.promise;
    return {
      find(path) {
        if (!path.includes('/' + locale + '/')) return [];
        if (path.endsWith('/60084.ogg') && !path.includes('/champion-sfx-audios/')) return [];
        return [{ name: locale + '-assets.wad', entry: { size: 1 } }];
      },
    };
  };
  // 局内用空目录，保留大厅定位、两侧凭据签发、取消及重查的真实路径。
  const open = Listing.open;
  t.mock.method(Listing, 'open', async (client, target, scope, ...args) => {
    if (scope.lobby) return open(client, target, scope, ...args);
    const listing = new Listing();
    listing.directory.events = [];
    return listing;
  });
  const b = backend(t, catalog);
  const family = (a, c) =>
    b.extensions.familyMedia(
      { champion: prime.alias, classic: classic.alias, champion_skins: [a], classic_skins: [c] },
      ctx(),
    );
  const both = () => Promise.allSettled([b.media(lobby(prime), ctx()), b.media(lobby(classic), ctx())]);
  return { b, both, family, release: gate.resolve, catalog };
}

function checkLobbies(results) {
  assert.deepEqual(
    results.map((r) => r.reason?.name ?? r.value.tracks.length),
    [3, 3],
  );
  const tracks = results.flatMap((r) => r.value.tracks);
  assert.deepEqual(
    tracks.map(({ id, lobby, asset_id }) => [id, lobby, asset_id]),
    [
      [84, 'choose', 84],
      [84, 'ban', 84],
      [84, 'sfx', 84],
      [60084, 'choose', 84],
      [60084, 'ban', 84],
      [60084, 'sfx', 60084],
    ],
  );
  assert.equal(new Set(tracks.map((track) => track.position)).size, 4);
  assert.equal(new Set(tracks.map((track) => track.source)).size, 4);
}

for (const skins of [null, [0, 301], [102, 0], [102, 301], [0, 0]]) {
  test('阿卡丽两厅并发 · ' + (skins ? '同轮查询 ' + skins.join('/') : '只查大厅'), async (t) => {
    const f = fixture(t);
    const pending = f.both();
    if (skins) await f.family(...skins);
    f.release();
    checkLobbies(await pending);
  });
}

test('单侧查询及串行换肤保留同英雄两厅的目录凭据', async (t) => {
  const f = fixture(t);
  const pending = f.both();
  await f.b.media({ champion: prime.alias, skin_ids: [102] }, ctx());
  f.release();
  const results = await pending;
  checkLobbies(results);
  await f.family(102, 301);
  for (const [i, hero] of [prime, classic].entries()) {
    const stamp = results[i].value.stamp;
    assert.deepEqual(await f.b.media({ ...lobby(hero), known_stamp: stamp }, ctx()), { unchanged: true, stamp });
  }
});

test('联合查询先发也可并查两厅，精勾经典选用只预览一份共用原件', async (t) => {
  const f = fixture(t);
  const family = f.family(102, 301);
  const pending = f.both();
  await family;
  f.release();
  const results = await pending;
  checkLobbies(results);
  const { stamp, tracks } = results[1].value;
  const { id, source } = tracks.find((track) => track.lobby === 'choose');
  const item = { scope: lobby(classic), stamp, id, source };
  const plan = await f.b.previewDelivery(
    { target: 'download', items: [item], format: 'wem', naming_language: 'zh', allowPartial: true },
    ctx(),
  );
  assert.equal(plan.skipped, 0);
  assert.deepEqual(
    plan.files.map((file) => file.suffix),
    ['.ogg'],
  );
});

test('取消普通、重查经典都只影响相应大厅的旧请求', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  const cancelled = assert.rejects(f.b.media(lobby(prime), ctx(abort.signal)), { name: 'AbortError' });
  const replaced = assert.rejects(f.b.media(lobby(classic), ctx()), { name: 'AbortError' });
  const current = f.b.media(lobby(classic), ctx());
  abort.abort();
  f.release();
  await Promise.all([cancelled, replaced]);
  checkLobbies(await Promise.allSettled([f.b.media(lobby(prime), ctx()), current]));
});

for (const change of ['切换英雄', '来源失效']) {
  test(change + '后拒绝两个大厅的迟到结果', async (t) => {
    const f = fixture(t);
    const pending = f.both();
    if (change === '切换英雄') await f.b.media({ champion: other.alias, skin_ids: [0] }, ctx());
    else f.catalog.close();
    f.release();
    assert.deepEqual(
      (await pending).map((r) => r.reason?.name),
      ['AbortError', 'AbortError'],
    );
  });
}

test('经典身份返回前换了英雄，旧联合查询不能再切回原英雄', async (t) => {
  const f = fixture(t);
  const late = assert.rejects(f.family(102, 301), { name: 'AbortError' });
  const next = f.b.media(lobby(other), ctx());
  f.release();
  await Promise.all([late, next]);
});
