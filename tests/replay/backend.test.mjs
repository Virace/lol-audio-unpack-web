import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { freshTab } from '../tab.mjs';
import { sha, measure, missing, record, saved, blockRanges, transfers } from './host.mjs';
import { ctx, open, fromGame, sona, seedLegacy } from './inputs.mjs';
import {
  cases,
  kaisa26,
  urgot24,
  hero,
  query,
  checkRelations,
  checkOriginals,
  direct,
  position,
  sfx,
  options,
} from './media.mjs';

assert.ok(process.env.LAU_RESOURCES, '请用 LAU_RESOURCES 指定配套的完整资源 JSON');
const data = readFileSync(process.env.LAU_RESOURCES);
const resources = JSON.parse(data);
const { createBackend } = await import('../../dist/backend.js');
function backend(t) {
  const b = createBackend(resources);
  t.after(() => b.close());
  return b;
}
beforeEach((t) => {
  freshTab(t);
  missing.length = saved.length = 0;
});
afterEach(() => {
  assert.deepEqual(missing, [], '存在缺失的回放输入 ' + missing[0]?.key);
  assert.equal(saved.length, 0);
});

test('空库厄加特 23 号冷查、原件直存、热查、同页换肤和重开', async (t) => {
  const b = backend(t);
  record('build', {
    resources: sha(data),
    backend: sha(readFileSync(new URL('../../dist/backend.js', import.meta.url))),
    description: await b.describe(ctx()),
  });
  const start = performance.now();
  const { value: s, cost: opening } = await measure('cold.open', async () => {
    const o = await open(b);
    const scope = hero(o, [23]);
    await b.details(scope, ctx());
    return scope;
  });
  const { value: m, cost } = await measure('cold.23', () => query(b, s));
  const total = { ...cost, ms: Math.round(performance.now() - start) };
  for (const field of Object.keys(opening)) if (field !== 'ms') total[field] += opening[field];
  record('cold.total', total);
  console.log('cold.total', JSON.stringify(total));
  checkRelations(m, cases[0]);
  assert.ok(cost.ranges > 0 && cost.reads > 0);
  assert.ok(
    cost.ranges <= 71 && cost.bytes <= 7695171 && cost.logical <= 1117607,
    '冷查超出完整基线 ' + JSON.stringify(cost),
  );
  const item = position(s, m, sfx[0]);
  const first = await measure('direct.23', () => direct(b, item));
  assert.equal(first.value, 15245);
  assert.ok(first.cost.logical >= 15245);
  assert.ok(first.cost.logical < 426910 && first.cost.ranges === 0, '同会话直存重复核查全部副本');
  const hot = await measure('hot.23', () => query(b, { ...s, known_stamp: m.stamp }));
  assert.equal(hot.value.unchanged, true);
  assert.equal(hot.cost.ranges + hot.cost.reads, 0);
  const next = await measure('switch.24', () => query(b, { ...hero(s, [24]), known_stamp: m.stamp }));
  assert.notEqual(next.value.stamp, m.stamp);
  checkRelations(next.value, urgot24);
  assert.ok(next.cost.logical < 409777 && next.cost.ranges === 0, '同声明换肤重复核查全部副本');
  const prior = await measure('return.23', () => query(b, s));
  checkRelations(prior.value, cases[0]);
  assert.equal(prior.cost.reads + prior.cost.ranges, 0);
  b.close();
  const again = backend(t);
  const reopened = await measure('reopen.source', () => open(again));
  const scope = hero(reopened.value, [23]);
  const restored = await measure('reopen.23', () => query(again, scope));
  checkRelations(restored.value, cases[0]);
  assert.equal(restored.cost.reads + restored.cost.ranges, 0);
  const picked = position(scope, restored.value, sfx[0]);
  const after = await measure('reopen.direct', () => direct(again, picked));
  assert.ok(after.cost.logical >= 15245);
  assert.ok(
    after.cost.ranges > 0 && after.cost.ranges < 71 && after.cost.bytes < 7695171,
    '刷新直存未复用核查范围',
  );
});

test('原皮冷查、合选已有位置和全选的每条原名关联，保留 32 号真实缺失', async (t) => {
  const b = backend(t),
    o = await open(b),
    base = hero(o, [0]);
  await b.details(base, ctx());
  const first = await measure('cold.0', () => query(b, base));
  assert.equal(first.value.tracks.length, 414);
  for (const c of cases.slice(1, 3)) {
    const { value } = await measure(c.label, () => query(b, hero(o, c.skins)));
    checkRelations(value, c);
  }
  const m = await query(b, hero(o, [32]));
  assert.equal(m.tracks.length, 349);
  const absent = m.events.filter((e) => e.play_status === 'missing_event');
  assert.deepEqual(absent.map((e) => e.hash).sort(), [2810717619, 3168435591]);
  assert.deepEqual(
    absent.flatMap((e) => e.targets),
    [],
  );
});

test('独立空库合选', async (t) => {
  const first = backend(t),
    o = await open(first),
    scope = hero(o, [0, 23]);
  await first.details(scope, ctx());
  const combined = await measure('cold.0+23', () => query(first, scope));
  checkRelations(combined.value, cases[1]);
});

test('试听解码、试听后保存与跨会话首次换肤', async (t) => {
  const first = backend(t),
    o = await open(first),
    scope = hero(o, [23]);
  const m = await query(first, scope),
    item = position(scope, m, sfx[0]);
  const blocks = [];
  // 解码和排队沿用发行 Worker，只在输出端观察送入 Web Audio 的浮点样本。
  globalThis.AudioContext = class {
    currentTime = 0;
    async resume() {}
    async suspend() {}
    async close() {}
    createGain() {
      return { gain: {}, connect() {}, disconnect() {} };
    }
    createBufferSource() {
      return { playbackRate: {}, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    createBuffer(channels, frames, rate) {
      return {
        duration: frames / rate,
        copyToChannel(samples) {
          blocks.push({ channels, frames, rate, nonzero: samples.some((x) => Number.isFinite(x) && x !== 0) });
        },
      };
    }
  };
  t.after(() => {
    delete globalThis.AudioContext;
  });
  await measure('preview.23', async () => {
    const session = first.openPreview({ item }, ctx());
    try {
      await session.play();
      await until(() => {
        const state = session.snapshot();
        if (state.phase === 'failed') throw state.error;
        return state.phase === 'playing' && blocks.some((x) => x.nonzero);
      });
      record('decoded', blocks);
    } finally {
      session.release();
    }
  });
  assert.equal((await measure('after.preview', () => direct(first, item))).value, 15245);
  first.close();
  const b = backend(t),
    s = hero(await open(b), [24]);
  await b.details(s, ctx());
  const changed = await measure('reopen.24', () => query(b, s));
  checkRelations(changed.value, urgot24);
  assert.ok(
    changed.cost.ranges > 0 && changed.cost.ranges < 72 && changed.cost.bytes < 7676210,
    '刷新换肤未复用核查范围',
  );
});

async function until(ready) {
  const start = performance.now();
  while (!ready()) {
    assert.ok(performance.now() - start < 10000, '未收到预期的异步事件');
    await delay(5);
  }
}

test('取消在途区间可以重试，切换来源让旧请求和旧位置失效', async (t) => {
  const b = backend(t),
    o = await open(b),
    s = hero(o, [23]);
  await b.details(s, ctx());
  const abort = new AbortController();
  let start = transfers.length;
  blockRanges(true);
  const cancelled = assert.rejects(query(b, s, abort.signal), { name: 'AbortError' });
  await until(() => transfers.slice(start).some((x) => x.blocked));
  abort.abort();
  await cancelled;
  await until(() => {
    const batch = transfers.slice(start);
    return batch.filter((x) => x.blocked).length === batch.filter((x) => x.cancelled).length;
  });
  record('abort', transfers.slice(start));
  blockRanges(false);
  const m = await query(b, s);
  checkRelations(m, cases[0]);
  const item = position(s, m, sfx[0]);
  start = transfers.length;
  blockRanges(true);
  const late = assert.rejects(query(b, hero(o, [0], 'Yasuo')), { name: 'AbortError' });
  await until(() => transfers.slice(start).some((x) => x.blocked));
  const current = await open(b, '10.11');
  await late;
  record('switch.source', transfers.slice(start));
  blockRanges(false);
  await assert.rejects(b.deliver(options([item]), ctx()));
  assert.throws(() => b.openPreview({ item }, ctx()));
  checkRelations(await query(b, hero(current, [0], 'Yasuo')), cases[4]);
});

test('厄加特 23 号的物理来源、原始声明和换肤后完整交付', async (t) => {
  const b = backend(t),
    o = await open(b),
    s = hero(o, [23]),
    m = await query(b, s);
  checkRelations(m, cases[0]);
  const item = position(s, m, sfx[0]);
  const owner = (await b.extensions.ownership(s, ctx())).find((x) => x.wad + '/' + x.path === item.source);
  assert.equal(owner.owner, 6000);
  assert.ok(!owner.declared_by.includes(6023));
  const copies = await b.extensions.locate({ scope: s, id: item.id }, ctx());
  assert.equal(copies.length, 3);
  assert.ok(copies.every((x) => !x.skins.includes(23)));
  await query(b, hero(o, [0]));
  await assert.rejects(b.deliver(options([{ ...item, scope: hero(o, [0]) }]), ctx()));
  const { cost } = await measure('zip.23', () => checkOriginals(b, s, m, cases[0]));
  assert.ok(cost.ranges <= 18 && cost.bytes <= 11637791, '批量交付重复读取了已核的分片');
});

for (const c of cases.slice(3)) {
  test(c.label + ' 目录与双清单原名、配音路径和逐件交付', async (t) => {
    const b = backend(t);
    const folder = await fromGame(t, b, c.patch);
    checkRelations(await query(b, hero(folder, [0], 'Yasuo')), c);
    const o = await open(b, c.patch),
      s = hero(o, [0], 'Yasuo');
    const m = await query(b, s);
    checkRelations(m, c);
    await measure('zip.' + c.label, () => checkOriginals(b, s, m, c));
  });
}

test('真实旧库先重算卡莎 26 号和厄加特 23 号，重开两者均命中', async (t) => {
  for (const phase of ['upgrade', 'hit']) {
    const b = backend(t),
      o = await open(b);
    if (phase === 'upgrade') {
      assert.equal(
        sha(data),
        'ab7002cde3c4930be04e16469d9b7d935b78b745d6e9b89d9a73d72fe6a13f12',
        '升级验证须与旧目录使用相同资源',
      );
      await seedLegacy();
    }
    for (const [name, skin] of [
      ['Kaisa', 26],
      ['Urgot', 23],
    ]) {
      const s = hero(o, [skin], name);
      await b.details(s, ctx());
      const { value: m, cost } = await measure(phase + '.' + name, () => query(b, s));
      if (name === 'Kaisa') {
        checkRelations(m, kaisa26);
        assert.equal(m.events.length, 256);
        assert.equal(
          m.events.filter((e) => e.missing_ids?.includes(42838284) || e.missing_media?.length).length,
          0,
        );
      } else checkRelations(m, cases[0]);
      if (phase === 'upgrade') assert.ok(cost.reads > 0);
      else assert.equal(cost.reads + cost.ranges, 0);
    }
    b.close();
  }
});

test('娑娜 06 的空播放分支、未支持项和移除一个 WEM 的正反对照', async (t) => {
  const b = backend(t);
  for (const removed of [false, true]) {
    const o = await sona(b, removed),
      m = await query(b, hero(o, [6], 'Sona'));
    const rows = m.events.filter((e) => e.category === 'Sona_Skin06_VO');
    record('Sona.' + removed, rows);
    assert.deepEqual(m.warnings, []);
    assert.equal(rows.filter((e) => e.play_status === 'empty').length, 9);
    assert.deepEqual(
      rows
        .filter((e) => e.play_status === 'unsupported' || e.status === 'unsupported')
        .map((e) => e.name)
        .sort(),
      ['Play_vo_SonaSkin06Genre02_Attack2D', 'Play_vo_SonaSkin06Genre02_Move2D'],
    );
    assert.deepEqual(
      m.events.flatMap((e) => e.missing_media ?? []),
      removed ? [1065024544] : [],
    );
    assert.equal(
      m.tracks.filter((t) => t.type === 'VO' && t.source.endsWith('.wpk') && t.source.includes('Skin06')).length,
      removed ? 31 : 32,
    );
  }
});

for (const [map, count, id, expected] of [
  [11, 5179, 708532228, '29c03caeaa42221870d64056438b29faf2b2e7efc4cc79288460dab78fa21354'],
  [22, 31183, 77970986, '5b3a240c65c5402c7d7b3dbbe4b1722b6fbc3bc683d131e7668637de0ab58fb5'],
]) {
  test('地图 ' + map + ' 仅同会话已完整解析的目录能省去交付时的大范围重开', async (t) => {
    const b = backend(t),
      { source_ref, source_stamp, locale } = await open(b);
    const s = { source_ref, source_stamp, locale, map };
    const { value: m } = await measure('map.' + map, () => query(b, s));
    assert.equal(m.tracks.length, count);
    assert.deepEqual(m.warnings, []);
    const { cost } = await measure('map.direct.' + map, () => direct(b, position(s, m, id), expected));
    assert.ok(cost.reads > 0 && cost.ranges <= 1);
    b.close();
    const next = backend(t),
      o = await open(next);
    const restored = { source_ref: o.source_ref, source_stamp: o.source_stamp, locale: o.locale, map };
    const hit = await measure('map.reopen.' + map, () => query(next, restored));
    assert.equal(hit.value.tracks.length, count);
    assert.equal(hit.cost.reads + hit.cost.ranges, 0);
    const fresh = await measure('map.reopen.direct.' + map, () =>
      direct(next, position(restored, hit.value, id), expected),
    );
    assert.ok(fresh.cost.reads > 0 && fresh.cost.ranges > 0);
  });
}
