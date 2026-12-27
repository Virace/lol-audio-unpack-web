import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { saved, sha, record, reads, transfers } from './host.mjs';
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
    if (batch || (base && ['changed', 'unavailable'].includes(state.mode))) {
      const mode = state.mode;
      const change = (data) => {
        if (data.id !== command.id || !('value' in data)) return;
        this.worker.off('message', change);
        if (!batch) assert.equal(sha(data.value), oneHash);
        state.changed++;
        if (mode === 'changed') data.value[15244] ^= 1;
        if (mode !== 'changed')
          Object.assign(data, { error: 'unavailable', detail: { readCode: 'network_error', attempts: 2 } });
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

export function stabilityTests(backend) {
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
