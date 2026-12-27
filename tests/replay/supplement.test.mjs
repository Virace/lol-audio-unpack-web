import { measuredSample } from './costs.mjs';
import { stabilityTests } from './stability.mjs';
import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { build } from 'vite';
import { open, ctx, ids } from './inputs.mjs';
import { cases, urgot24, query, hero, checkRelations, position, sfx, direct, checkOriginals } from './media.mjs';
import { fixture, measure, record, missing, saved, sha } from './host.mjs';

// 仅本机装配。固定值来自完整枚举后的独立交接，不从待测文件或旁边的校验文件提取。
const pin = '17690131e99247affd62d9b6a003c0f462518cd6bbfcc563b7ee398df949d85f';
const path = process.env.LAU_PROOF;
assert.ok(
  path && process.env.LAU_TRIAL_DIR && process.env.LAU_RESOURCES,
  '请指定 LAU_PROOF、LAU_TRIAL_DIR、LAU_RESOURCES',
);
const proof = readFileSync(path);
assert.equal(sha(proof), pin);
const outDir = mkdtempSync(join(resolve(process.env.LAU_TRIAL_DIR), 'trial-'));
await build({
  mode: 'supplement',
  define: { 'import.meta.env.LAU_SUPPLEMENT_SHA256': JSON.stringify(pin) },
  build: { outDir, emptyOutDir: false },
});
console.log('试验构建', outDir);
const entry = join(outDir, 'backend.js');
const { createBackend } = await import(pathToFileURL(entry));
const resources = readFileSync(process.env.LAU_RESOURCES);
record('build', { resources: sha(resources), backend: sha(readFileSync(entry)), proof: pin });
globalThis.location = new URL('http://127.0.0.1:8787/');
let respond;
const loads = [];
const replay = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url) !== 'http://127.0.0.1:8787/lau-supplement.json') return replay(url, options);
  const start = performance.now();
  const bytes = await respond(options.signal);
  const response = bytes
    ? new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } })
    : new Response(null, { status: 404 });
  loads.push({
    bytes: bytes?.length ?? 0,
    ms: performance.now() - start,
    credentials: options.credentials,
    redirect: options.redirect,
  });
  return response;
};
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  loads.length = missing.length = saved.length = 0;
  respond = () => readFileSync(path);
});
afterEach(() => {
  assert.deepEqual(missing, []);
  assert.equal(saved.length, 0);
  for (const load of loads) {
    assert.equal(load.credentials, 'omit');
    assert.equal(load.redirect, 'error');
  }
});
async function start(t, skin = 23) {
  const b = createBackend(JSON.parse(resources));
  t.after(() => b.close());
  const s = hero(await open(b), [skin]);
  await b.details(s, ctx());
  return { b, s };
}

test('已核双清单首次补查、命中、实际直存、重开和逐件交付', async (t) => {
  const hash = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'digest', async (algorithm, bytes) => {
    const start = performance.now();
    const result = await hash(algorithm, bytes);
    if (bytes.byteLength === proof.length && Buffer.from(result).toString('hex') === pin)
      loads.at(-1).shaMs = performance.now() - start;
    return result;
  });
  const {
    value: { b, s },
  } = await measure('trial.open', () => start(t));
  const { value: m, cost } = await measuredSample('trial.23', () => query(b, s));
  checkRelations(m, cases[0]);
  record('trial.load', loads);
  assert.deepEqual(
    loads.map((x) => x.bytes),
    [8401],
  );
  assert.ok(cost.ranges > 0 && cost.ranges < 36 && cost.bytes + 8401 < 7695171 / 2, JSON.stringify(cost));
  const item = position(s, m, sfx[0]);
  assert.equal((await measuredSample('trial.direct', () => direct(b, item))).value, 15245);
  const hot = await measure('trial.hot', () => query(b, { ...s, known_stamp: m.stamp }));
  assert.equal(hot.value.unchanged, true);
  assert.equal(hot.cost.ranges + hot.cost.reads, 0);
  assert.equal(loads.length, 1);
  b.close();
  const again = await start(t);
  const hit = await measure('trial.reopen', () => query(again.b, again.s));
  checkRelations(hit.value, cases[0]);
  assert.equal(hit.cost.reads + hit.cost.ranges, 0);
  const after = await measuredSample('trial.reopen.direct', () =>
    direct(again.b, position(again.s, hit.value, sfx[0])),
  );
  assert.equal(after.value, 15245);
  assert.ok(after.cost.ranges > 0 && after.cost.ranges < 36);
  assert.equal(loads.length, 2);
  await measuredSample('trial.zip', () => checkOriginals(again.b, again.s, hit.value, cases[0]));
  record('trial.loads', loads);
});

const tampered = JSON.parse(proof);
tampered.media[0].candidates.pop();
tampered.sha256 = sha(JSON.stringify(tampered));
for (const [label, bytes] of [
  ['missing', null],
  ['partial', proof.subarray(0, 100)],
  ['wrong-digest', Buffer.concat([proof, Buffer.from('\n')])],
  ['self-signed', Buffer.from(JSON.stringify(tampered))],
  ['old', Buffer.from(String(proof).replace('supplement-v1', 'supplement-v0'))],
  ['wrong-pair', Buffer.from(String(proof).replace('71598DE0893FA296', '0B0F3C271A92C902'))],
]) {
  test(label + ' 回到完整读取并核实目标', async (t) => {
    respond = () => bytes;
    const { b, s } = await start(t);
    const { value, cost } = await measure(label, () => query(b, s));
    checkRelations(value, cases[0]);
    assert.deepEqual(
      loads.map((x) => x.bytes),
      [bytes?.length ?? 0],
    );
    record(label + '.load', loads);
    assert.deepEqual([cost.ranges, cost.bytes], [71, 7695171]);
  });
}

test('同声明的 24 号不在授权范围内', async (t) => {
  const { b, s } = await start(t, 24);
  const { value, cost } = await measure('trial.24', () => query(b, s));
  checkRelations(value, urgot24);
  assert.equal(loads.length, 1);
  assert.deepEqual([cost.ranges, cost.bytes], [72, 7676210]);
});

test('证据首次单选后同页改选 24 号仍须补查未覆盖的声明', async (t) => {
  const { b, s } = await start(t);
  const m = await query(b, s);
  checkRelations(m, cases[0]);
  const { value, cost } = await measure('trial.switch24', () =>
    query(b, { ...hero(s, [24]), known_stamp: m.stamp }),
  );
  checkRelations(value, urgot24);
  assert.notEqual(value.stamp, m.stamp);
  assert.deepEqual(
    loads.map((x) => x.bytes),
    [8401, 8401],
  );
  assert.deepEqual([cost.ranges, cost.bytes], [52, 4309715]);
  record('switch24.loads', loads);
});

test('证据只覆盖单选，合选、全选和亚索两版分别按真实来源核对', async (t) => {
  const { b, s } = await start(t, 0);
  for (const c of cases.slice(1, 3)) {
    const { value } = await measure('trial.' + c.label, () => query(b, hero(s, c.skins)));
    checkRelations(value, c);
  }
  for (const c of cases.slice(3)) {
    const current = hero(await open(b, c.patch), c.skins, 'Yasuo');
    const { value } = await measure('trial.' + c.label, () => query(b, current));
    checkRelations(value, c);
    await measure('trial.zip.' + c.label, () => checkOriginals(b, current, value, c));
  }
  assert.equal(loads.length, 0);
});

test('取消读取证据不补查、不发布，可以重试', async (t) => {
  const { b, s } = await start(t);
  const started = Promise.withResolvers(),
    controller = new AbortController();
  respond = (signal) =>
    new Promise((_, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const pending = assert.rejects(query(b, s, controller.signal), { name: 'AbortError' });
  await started.promise;
  controller.abort();
  await pending;
  respond = () => readFileSync(path);
  const retry = await measure('trial.retry', () => query(b, s));
  assert.equal(loads.length, 1);
  checkRelations(retry.value, cases[0]);
});

test('上传同一双清单也不能借用本地证据', async (t) => {
  const b = createBackend(JSON.parse(resources));
  t.after(() => b.close());
  const [game, lcu] = ids['16.24'].map((id) => ({ file: new Uint8Array(fixture(id + '.manifest')) }));
  const { source_ref } = await b.inspectManifest({ game, lcu }, ctx());
  const s = hero(await b.open({ kind: 'cdn', source_ref, locale: 'zh_CN' }, ctx()), [23]);
  await b.details(s, ctx());
  const { value, cost } = await measure('trial.upload', () => query(b, s));
  checkRelations(value, cases[0]);
  assert.equal(loads.length, 0);
  assert.deepEqual([cost.ranges, cost.bytes], [71, 7695171]);
});

test('已核证据中的第三份同号原件发生变化时全查并拒绝补位', async (t) => {
  // 只改内存中返回给 WASM 的 Skin15 原件末字节。两次读取分别对应证据复核和全查。
  const send = Worker.prototype.postMessage;
  let changed = 0;
  t.mock.method(Worker.prototype, 'postMessage', function (command, transfer) {
    if (
      command.read?.path === 'DATA/FINAL/Champions/Urgot.wad.client' &&
      String(command.read.offset) === '30959528' &&
      Number(command.read.length) === 15245
    ) {
      const change = (data) => {
        if (data.id !== command.id || !(data.value instanceof Uint8Array)) return;
        this.worker.off('message', change);
        data.value[15244] ^= 1;
        changed++;
      };
      this.worker.prependListener('message', change);
    }
    return send.call(this, command, transfer);
  });
  const { b, s } = await start(t);
  const { value: m, cost } = await measure('trial.conflict', () => query(b, s));
  assert.equal(changed, 2);
  assert.equal(loads.length, 1);
  assert.ok(cost.bytes >= 7593748);
  assert.equal(m.tracks.length, 337);
  assert.ok(m.warnings.some((w) => w.includes(String(sfx[0]))));
  assert.ok(m.events.some((e) => e.missing_media?.includes(sfx[0])));
  assert.ok(m.events.every((e) => e.targets.every(([id]) => id !== sfx[0])));
  record('trial.rejected', { changed, warnings: m.warnings, missing: m.events.filter((e) => e.missing_media) });
});

stabilityTests((t) => {
  const b = createBackend(JSON.parse(resources));
  t.after(() => b.close());
  return b;
});
