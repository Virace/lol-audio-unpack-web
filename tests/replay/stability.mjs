import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { saved, sha, record, reads, transfers, failRange, blockRanges } from './host.mjs';
import { measuredSample } from './costs.mjs';
import { open, ctx } from './inputs.mjs';
import { hero, query, direct, position, options, sfx, oneHash } from './media.mjs';

export function observeAudio(t) {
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
          blocks.push({
            sha256: sha(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)),
            channels,
            frames,
            rate,
            nonzero: samples.some((x) => Number.isFinite(x) && x !== 0),
          });
        },
      };
    }
  };
  t.after(() => {
    delete globalThis.AudioContext;
  });

  return blocks;
}

export async function until(ready) {
  const start = performance.now();
  while (!ready()) {
    assert.ok(performance.now() - start < 10000, '未收到预期的异步事件');
    await delay(5);
  }
}

// 保持真实分片、WASM、文件解析和解码，只在 Worker 交付一条原件时模拟异常。
function observe(t) {
  const state = { decoder: [], blocks: observeAudio(t), mode: 'original', changed: 0 };
  const send = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, 'postMessage', function (command, transfer) {
    if (command.op === 'open') state.decoder.push(sha(command.bytes));
    const { read } = command;
    const base =
      read?.path === 'DATA/FINAL/Champions/Urgot.wad.client' &&
      String(read.offset) === '65444490' &&
      Number(read.length) === 15245;
    const batch = state.mode === 'prefetch' && read?.ranges?.some((r) => String(r.offset) === '65427818');
    const tail =
      ['tail', 'both'].includes(state.mode) &&
      String(read?.offset) === '31053272' &&
      Number(read.length) === 16657;
    if (batch || tail || (base && ['changed', 'unavailable', 'both'].includes(state.mode))) {
      const mode = state.mode;
      const change = (data) => {
        if (data.id !== command.id || !('value' in data)) return;
        this.worker.off('message', change);
        if (!batch) assert.equal(sha(data.value), tail ? secondHash : oneHash);
        state.changed++;
        if (tail || mode === 'changed' || mode === 'both') data.value[data.value.length - 1] ^= 1;
        else Object.assign(data, { error: 'unavailable', detail: { readCode: 'network_error', attempts: 2 } });
      };
      this.worker.prependListener('message', change);
    }
    return send.call(this, command, transfer);
  });
  return state;
}

async function select(b) {
  const s = hero(await open(b), [23]);
  const m = await query(b, s);
  assert.equal(m.tracks.length, 338);
  return [position(s, m, sfx[0]), position(s, m, sfx[1])];
}

async function play(session, obs, label) {
  obs.blocks.length = obs.decoder.length = 0;
  const first = reads.length,
    index = transfers.length;
  await session.play();
  await until(() => ['playing', 'failed'].includes(session.snapshot().phase));
  const { phase, error } = session.snapshot();
  record(label, {
    phase,
    error: error?.message,
    decoder: obs.decoder,
    first: obs.blocks.slice(0, 2),
    reads: reads.slice(first),
    transfers: transfers.slice(index),
  });
  return { phase, error };
}

const secondHash = 'ccd24084d615a31da4cb0c64375a81a7736d0989ec1008cfc933682efe87e468';

export function stabilityTests(backend) {
  test('重开试听只复核当前目标的全部副本，换到第二件仍能发现第三份冲突', async (t) => {
    const obs = observe(t);
    const first = backend(t);
    await select(first);
    first.close();
    const b = backend(t);
    const [one, two] = await select(b);
    async function listen(item, label) {
      const session = b.openPreview({ item }, ctx());
      try {
        return await play(session, obs, label);
      } finally {
        session.release();
      }
    }
    const start = reads.length;
    for (const label of ['reopen.preview', 'repeat.preview']) {
      const { value } = await measuredSample(label, () => listen(one, label + '.audio'));
      assert.equal(value.phase, 'playing');
      assert.deepEqual(obs.decoder, [oneHash]);
      assert.ok(obs.blocks.some((x) => x.nonzero));
    }
    const copies = reads
      .slice(start)
      .filter((x) => Number(x.length) === 15245)
      .map((x) => Number(x.offset));
    for (const offset of [65444490, 23237680, 30959528]) assert.ok(copies.includes(offset));
    obs.mode = 'tail';
    assert.equal((await listen(two, 'second.conflict')).phase, 'failed');
    assert.deepEqual(obs.decoder, []);
    assert.ok(obs.changed >= 2, '第三份冲突没有回全查');
    obs.mode = 'both';
    assert.equal((await listen(one, 'combined.conflict')).phase, 'failed');
    assert.deepEqual(obs.decoder, []);
    obs.mode = 'original';
    assert.equal((await listen(two, 'second.retry')).phase, 'playing');
    assert.deepEqual(obs.decoder, [secondHash]);
  });

  test('重开试听复核期间换源撤销旧位置，不能继续解码或直存', async (t) => {
    const obs = observe(t);
    const first = backend(t);
    await select(first);
    first.close();
    const b = backend(t);
    const [item] = await select(b);
    const start = transfers.length;
    blockRanges(true);
    const session = b.openPreview({ item }, ctx());
    try {
      const pending = session.play();
      await until(() => transfers.slice(start).some((r) => r.blocked));
      await open(b, '10.11');
      await pending;
      assert.deepEqual(obs.decoder, []);
      assert.throws(() => b.openPreview({ item }, ctx()));
      await assert.rejects(b.deliver(options([item]), ctx()));
      record('preview.revoked', transfers.slice(start));
    } finally {
      blockRanges(false);
      session.release();
    }
  });

  test('实样残缺目录在来源恢复后能带旧凭据重查', async (t) => {
    const obs = observe(t);
    const b = backend(t);
    const s = hero(await open(b), [23]);
    obs.mode = 'tail';
    const m = await query(b, s);
    assert.ok(obs.changed);
    assert.equal(m.tracks.length, 337);
    assert.ok(m.events.some((e) => e.missing_media?.includes(sfx[1])));
    assert.ok(m.warnings.some((w) => w.includes(String(sfx[1]))));
    obs.mode = 'original';
    const current = await query(b, { ...s, known_stamp: m.stamp });
    assert.equal(current.tracks?.length, 338);
    assert.equal(current.events.filter((e) => e.targets.some(([id]) => id === sfx[1])).length, 127);
    assert.equal((await query(b, { ...s, known_stamp: current.stamp })).unchanged, true);
    assert.equal((await query(b, s)).tracks.length, 338);
  });

  test('一个物理分片耗尽重试后独立补位仍可交付，事件副本不重复准备', async (t) => {
    const first = backend(t);
    await select(first);
    first.close();
    const b = backend(t);
    const [good, bad] = await select(b);
    const key = 'CB4F67FD691A24EB.bundle_4823256-4903341';
    const start = transfers.length;
    failRange(key);
    const result = await b.deliver(
      { ...options([bad, good]), organized: true, group_event: true, zip: true, allowPartial: true },
      ctx(),
    );
    failRange();
    const attempts = transfers.slice(start).filter((x) => x.offline);
    record('offline.partial', { result, attempts });
    assert.deepEqual(
      attempts.map((x) => x.key),
      [key, key, key],
    );
    assert.equal(result.failures[0].id, bad.id);
    assert.equal(result.failures[0].error_code, 'network_error');
    assert.equal(result.failures[0].attempts, 3);
    assert.equal(result.succeeded, 127);
    const files = unzipSync(new Uint8Array(await saved.pop().arrayBuffer()));
    const goodFiles = Object.entries(files).filter(([name]) => name.endsWith('.wem'));
    assert.equal(goodFiles.length, 127);
    assert.ok(goodFiles.every(([, bytes]) => sha(bytes) === oneHash));
    assert.deepEqual(JSON.parse(new TextDecoder().decode(files[result.report])).failures, result.failures);
    assert.equal(await direct(b, bad, secondHash), 16657);
  });
  test('合并预取失败后按实际容器核实，保留可读补位原件', async (t) => {
    const obs = observe(t);
    const b = backend(t);
    const [item] = await select(b);
    obs.mode = 'prefetch';
    const result = await b.deliver({ ...options([item]), allowPartial: true }, ctx());
    record('prefetch.failure', result);
    assert.ok(obs.changed > 0);
    assert.equal(result.succeeded, 1);
    assert.equal(saved.length, 1);
    assert.equal(sha(new Uint8Array(await saved.pop().arrayBuffer())), oneHash);
  });
  test('补位试听查询后和重开后都拒绝等长改件，重试解码真实原件', async (t) => {
    const obs = observe(t);
    for (const phase of ['fresh', 'restored']) {
      const b = backend(t);
      const [item] = await select(b);
      obs.mode = 'changed';
      obs.changed = 0;
      const session = b.openPreview({ item }, ctx());
      try {
        const state = await play(session, obs, phase + '.changed');
        assert.deepEqual(obs.decoder, [], phase + ' 把错误原件交给了解码器');
        assert.equal(state.phase, 'failed');
        assert.match(state.error.message, /原件|不完整|不唯一|位置/);
        assert.ok(obs.changed > 0);
        if (phase === 'restored') assert.ok(obs.changed >= 2, '重开后内容冲突没有回到完整补查');
        assert.equal(obs.blocks.length, 0);
        obs.mode = 'unavailable';
        const failed = await play(session, obs, phase + '.unavailable');
        assert.equal(failed.phase, 'failed');
        assert.equal(failed.error.error_code, 'unavailable');
        assert.deepEqual(obs.decoder, []);
        obs.mode = 'original';
        const success = await play(session, obs, phase + '.retry');
        assert.equal(success.phase, 'playing');
        assert.deepEqual(obs.decoder, [oneHash]);
        assert.ok(obs.blocks.some((x) => x.nonzero && x.rate === 44100 && x.channels === 2));
      } finally {
        session.release();
        b.close();
      }
    }
  });

  test('查询后及刷新未试听直存拒绝改件，恢复原件后重试', async (t) => {
    const obs = observe(t);
    for (const phase of ['fresh', 'restored']) {
      const b = backend(t);
      const [item] = await select(b);
      obs.mode = 'changed';
      obs.changed = 0;
      await assert.rejects(b.deliver(options([item]), ctx()), /原件|位置|不完整|不唯一/);
      assert.equal(saved.length, 0);
      assert.ok(obs.changed > 0);
      if (phase === 'restored') assert.ok(obs.changed >= 2);
      record(phase + '.direct-rejected', { changed: obs.changed });
      obs.mode = 'original';
      assert.equal(await direct(b, item), 15245);
      b.close();
    }
  });

  test('允许部分成功时独立原件的读取故障不能抹掉同组正确补位', async (t) => {
    const obs = observe(t);
    const b = backend(t);
    const [bad, good] = await select(b);
    obs.mode = 'unavailable';
    const result = await b.deliver({ ...options([good, bad]), zip: true, allowPartial: true }, ctx());
    record('partial.failure', result);
    assert.ok(obs.changed > 0);
    assert.deepEqual([result.succeeded, result.failed], [1, 1]);
    assert.equal(result.failures[0].id, bad.id);
    assert.equal(result.failures[0].error_code, 'network_error');
    assert.equal(saved.length, 1);
    const files = unzipSync(new Uint8Array(await saved.pop().arrayBuffer()));
    const wem = Object.entries(files).filter(([name]) => name.endsWith('.wem'));
    assert.equal(wem.length, 1);
    assert.equal(sha(wem[0][1]), 'ccd24084d615a31da4cb0c64375a81a7736d0989ec1008cfc933682efe87e468');
    obs.mode = 'original';
    assert.equal(await direct(b, bad), 15245);
  });
}
