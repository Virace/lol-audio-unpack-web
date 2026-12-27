import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { backend, ctx, vite } from './backend.mjs';

const { Catalog } = await vite.ssrLoadModule('/src/game/catalog.ts');
const { champs, plugin } = await vite.ssrLoadModule('/src/game/files.ts');

// 缩减 16.24 的两对身份。悟空的普通别名不能从经典别名推断。
const urgot = [60006, 'Jade_Urgot', 6, 'Urgot'];
const wukong = [60062, 'Jade_Wukong', 62, 'MonkeyKing'];
const identity = ({ number, id, prime_id, prime_alias }) => [number, id, prime_id, prime_alias];
const hero = (id, alias) => ({ id, alias, name: alias, contentId: 'content-' + id });

async function fixture(t, { extra, mismatch, noVoice, gameOnly, foreign, pause } = {}) {
  const summary = [
    hero(6, 'Urgot'),
    hero(62, 'MonkeyKing'),
    hero(60006, 'Jade_Urgot'),
    hero(60062, 'Jade_Wukong'),
  ];
  if (extra) summary.push(extra);
  const reads = [];
  const files = {
    remote: true,
    assets: plugin,
    versions: () => ({ content: '16.24' }),
    locales: () => ['zh_CN'],
    list: (dir) => (dir === champs ? ['Urgot.wad.client', 'MonkeyKing.wad.client'] : []),
    has: (path) =>
      (!gameOnly && path === plugin + '/zh_CN-assets.wad') ||
      (path.startsWith(champs + '/') && !(noVoice && path.endsWith('/Urgot.zh_CN.wad.client'))),
  };
  const catalog = new Catalog({}, files);
  t.after(() => catalog.close());
  // 只替代 LCU 文件和 GAME 主包目录。名单、候选、详情与发布均由实际来源会话处理。
  catalog.packages = async () => ({ find: () => [{}] });
  catalog.metadata = async (_language, path, signal) => {
    if (path === 'champion-summary') return summary;
    if (!path.startsWith('champions/')) return [];
    const id = Number(path.split('/')[1]);
    reads.push(id);
    await pause?.(id, signal);
    const prime = id === 60006 ? summary[0] : summary[1];
    return {
      ...summary.find((row) => row.id === id),
      skins: [{ id: id * 1000, name: '原皮' }],
      relatedPrimeItemId: prime.id,
      relatedPrimeContentId: prime.contentId,
      ...(id === 60006 && mismatch),
    };
  };
  catalog.archive = async (path) => {
    assert.equal(path, champs + '/Urgot.wad.client');
    return {
      find(bin) {
        if (bin === 'data/characters/jade_urgot/skins/skin1.bin') return [{}];
        if (foreign && bin === 'data/characters/jade_wukong/skins/skin0.bin') return [{}];
        return [];
      },
      close() {},
    };
  };
  catalog.archives = () => assert.fail('未核实的双侧查询不能打开音频包');
  const { source_ref, source_stamp, locale, entries } = await catalog.connect('test', 'zh_CN', '经典');
  const scope = { source_ref, source_stamp, locale };
  const b = backend(t, catalog);
  return {
    entries,
    reads,
    published: () => catalog.source.entries.filter((e) => e.special).map(identity),
    query: (input, signal) => b.extensions.classicChampions({ scope, ...input }, ctx(signal)),
    details: (champion) => b.details({ ...scope, champion }, ctx()),
    family: (champion, classic) => b.extensions.skinFamily({ ...scope, champion, classic }, ctx()),
  };
}

function check(result, expected, missing = []) {
  assert.equal(result.metadata, true);
  assert.deepEqual(result.entries.map(identity), expected);
  assert.deepEqual(result.missing, missing);
}

const one = { champion: 'Urgot' };
const all = { all: true };

test('经典单查只核本英雄主包的非零款候选，全查补齐其他主款', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    f.entries.map((e) => e.id),
    ['MonkeyKing', 'Urgot'],
  );
  assert.deepEqual(f.reads, []);
  await assert.rejects(f.query({ ...one, ...all }), { error_code: 'invalid' });
  check(await f.query(one), [urgot]);
  assert.deepEqual(f.reads, [60006]);
  assert.deepEqual(f.published(), [urgot]);
  await assert.rejects(f.details('Jade_Wukong'));
  await assert.rejects(f.family('MonkeyKing', 'Jade_Urgot'), { name: 'Error' });
  check(await f.query(all), [urgot, wukong]);
  assert.deepEqual(f.published(), [urgot, wukong]);
  assert.equal((await f.details('Jade_Wukong')).skins[0].id, 60062000);
  check(await f.query(one), [urgot]);
});

test('主包出现其他英雄的经典声明也不能扩大单查范围', async (t) => {
  const f = await fixture(t, { foreign: true });
  check(await f.query(one), [urgot], ['Jade_Wukong']);
  assert.deepEqual(f.published(), [urgot]);
  await assert.rejects(f.details('Jade_Wukong'));
  check(await f.query(all), [urgot, wukong]);
});

test('单 GAME 不按经典别名推断关联', async (t) => {
  const f = await fixture(t, { gameOnly: true });
  for (const input of [one, all]) {
    assert.deepEqual(await f.query(input), { metadata: false, entries: [], missing: [] });
  }
  await assert.rejects(f.family('Urgot', 'Jade_Urgot'), { name: 'Error' });
  assert.deepEqual(f.published(), []);
});

for (const [name, options, missing = ['Jade_Urgot']] of [
  ['经典同名异号', { extra: hero(60007, 'Jade_Urgot') }],
  ['经典别名大小写冲突', { extra: hero(60007, 'jade_urgot') }, ['Jade_Urgot', 'jade_urgot']],
  ['经典重号', { extra: hero(60006, 'Jade_Other') }, ['Jade_Urgot', 'Jade_Other']],
  ['主款别名大小写冲突', { extra: hero(7, 'urgot') }],
  ['主款重号', { extra: hero(6, 'Other') }],
  ['经典详情错配', { mismatch: { contentId: 'other' } }],
  ['主款内容错配', { mismatch: { relatedPrimeContentId: 'other' } }],
  ['主款缺配音包', { noVoice: true }],
]) {
  test(name + '时保留正常悟空，缺项不能进入选择', async (t) => {
    const f = await fixture(t, options);
    if (options.noVoice || options.extra?.id === 6) {
      await assert.rejects(f.query(one), { error_code: 'invalid' });
    } else {
      check(
        await f.query(one),
        [],
        missing.filter((id) => id.toLowerCase() === 'jade_urgot'),
      );
      await assert.rejects(f.family('Urgot', 'Jade_Urgot'), { name: 'Error' });
      assert.deepEqual(f.published(), []);
    }
    check(await f.query(all), [wukong], missing);
    assert.deepEqual(f.published(), [wukong]);
    for (const alias of missing) await assert.rejects(f.details(alias));
    assert.equal((await f.details('Jade_Wukong')).skins[0].id, 60062000);
  });
}

test('经典全查有一项仍在读时取消，不发布先完成的条目，原会话可重试', async (t) => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const f = await fixture(t, {
    pause(id, signal) {
      if (id !== 60062) return;
      started.resolve(signal);
      return gate.promise;
    },
  });
  const ac = new AbortController();
  const cancelled = assert.rejects(f.query(all, ac.signal), { name: 'AbortError' });
  const reading = await started.promise;
  // 让未挂起的详情跑完，另一项仍由测试控制。
  await setImmediate();
  assert.ok(f.reads.includes(60006));
  assert.deepEqual(f.published(), []);
  ac.abort();
  gate.resolve();
  await cancelled;
  assert.ok(reading.aborted);
  assert.deepEqual(f.published(), []);
  await assert.rejects(f.details('Jade_Urgot'));
  check(await f.query(all), [urgot, wukong]);
  assert.deepEqual(f.published(), [urgot, wukong]);
});
