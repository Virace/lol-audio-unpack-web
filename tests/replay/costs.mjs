import assert from 'node:assert/strict';
import { after } from 'node:test';
import { Manifest } from 'riotmanifest';
import { ids } from './inputs.mjs';
import { fixture, measure, record } from './host.mjs';

// 仅限录制的 16.24 双清单、简中、相应操作顺序。依次为请求、传输字节、逻辑次数和字节、
// 预取次数、涉及的不同整片及其压缩字节。命中的整片也计入范围，不能视作本次传输。
const direct = [0, 0, 34, 49131, 3, 8, 1318797];
const reopened = [19, 3356096, 62, 467315, 3, 20, 3356039];
const bounds = {
  // 重开试听只涉及当前声明、媒体目录、16526306 的三份副本及原件。
  'reopen.preview': [10, 1380613, 44, 175379, 3, 11, 1380556],
  'repeat.preview': direct,
  'direct.23': direct,
  'after.preview': direct,
  'switch.24': [0, 0, 28, 31998, 3, 8, 1318797],
  'reopen.direct': reopened,
  'reopen.24': [20, 3366550, 57, 460626, 3, 21, 3366493],
  'zip.23': [18, 11637791, 471, 13295461, 5, 35, 14932071],
  'map.direct.11': [1, 390919, 6, 48479, 0, 2, 593652],
  'map.direct.22': [1, 271990, 6, 10551, 0, 1, 271990],
  'trial.23': [20, 3366495, 57, 460571, 3, 21, 3366438],
  'trial.direct': direct,
  'trial.reopen.direct': reopened,
  'trial.zip': [18, 11637791, 422, 12925792, 2, 35, 14932071],
};

let game;
after(() => game?.close());

export async function measuredSample(label, operation) {
  const result = await measure(label, operation);
  const { cost, calls } = result;
  const id = ids['16.24'][0];
  game ??= await Manifest.open(fixture(id + '.manifest'), { expectedId: BigInt('0x' + id) });
  const chunks = new Map();
  for (const [path, group] of Map.groupBy(calls, (r) => r.path)) {
    const file = game.openFile(path);
    try {
      const ranges = group
        .flatMap((r) => r.ranges ?? [r])
        .map((r) => ({ offset: BigInt(r.offset), length: BigInt(r.length) }));
      for (const { chunk } of file.plan(ranges).parts) chunks.set(chunk.id, Number(chunk.compressedSize));
    } finally {
      file.close();
    }
  }
  const actual = {
    ranges: cost.ranges,
    bytes: cost.bytes,
    reads: cost.reads,
    logical: cost.logical,
    prefetches: cost.prefetches,
    chunks: chunks.size,
    compressed: [...chunks.values()].reduce((x, y) => x + y, 0),
  };
  record(label + ' footprint', actual);
  for (const [i, [key, value]] of Object.entries(actual).entries()) {
    const max = bounds[label][i];
    assert.ok(value <= max, label + ' ' + key + ' 超过录制样本上限 ' + value + ' > ' + max);
  }
  return result;
}
