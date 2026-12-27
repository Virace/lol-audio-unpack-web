import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

// 每个构建单独处理完整轨迹。先从实测行重新计算，再和运行时记录及共同样本各对一次。
const [samplePath, tracePath, entry, run_revision, commit] = process.argv.slice(2);
assert.ok(
  samplePath && tracePath && entry && run_revision && /^[a-f0-9]{40}$/.test(commit),
  '需要共同样本、单次 JSONL、被测 backend.js、任务修订和被测提交完整 SHA',
);
const sha = (bytes) => hash('sha256', bytes);
const input = readFileSync(samplePath);
const sample = JSON.parse(input);
assert.ok(sample.revision);
const raw = readFileSync(tracePath);
const trace = raw
  .toString('utf8')
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));
const entries = (label) => trace.filter((row) => row.label === label).map((row) => row.data);
const builds = entries('build');
assert.equal(builds.length, 1, '每个报告只接受一次构建');
const [build] = builds;
assert.equal(build.backend, sha(readFileSync(entry)), '模块与实测构建不符');
const sources = entries('opened');
for (const [patch, { GAME, LCU }] of Object.entries(sample.input.manifests)) {
  const runs = sources.filter((row) => row.patch === patch);
  assert.ok(runs.length, patch);
  for (const row of runs) {
    assert.deepEqual([row.game, row.lcu, row.locale], [GAME, LCU, sample.input.voice]);
    assert.ok(row.build.startsWith(patch + '.'));
  }
}
function measure(rows, type) {
  assert.ok(rows.length);
  const count = rows.reduce((n, row) => n + (type === 'relations' ? row[3].length : row[2]), 0);
  assert.ok(Number.isSafeInteger(count));
  // media.mjs 在落盘前已按共同约定排好顺序，保留重复行。交换、删除或增补均须被发现。
  return [rows.length, count, sha(JSON.stringify(rows))];
}
const checks = [];
for (const c of sample.cases) {
  const label =
    c.hero === 'Yasuo' ? 'Yasuo ' + c.patch : 'Urgot ' + (c.skins.length === 50 ? 'all' : c.skins.join('+'));
  for (const type of ['relations', 'originals']) {
    const expected = c[type];
    if (!expected) continue;
    const name = label + ' ' + type;
    const groups = entries(name);
    assert.ok(groups.length, '缺少实测组 ' + name);
    const results = groups.map((group) => {
      const actual = measure(group.rows, type);
      assert.deepEqual(actual, group.result, name + ' 轨迹与实测行不符');
      assert.deepEqual(
        actual,
        [expected.rows ?? expected.count, expected.references ?? expected.bytes, expected.sha256],
        name + ' 与共同样本不符',
      );
      return actual;
    });
    checks.push({ label, type, verified: results.length, result: results[0] });
  }
}
assert.equal(checks.length, 8);
const cases = trace.filter((row) => row.data.cost).map((row) => [row.label, row.data.cost]);
const select = (pattern) =>
  Object.fromEntries(trace.filter((row) => pattern.test(row.label)).map((row) => [row.label, row.data]));
const preview = {};
for (const label of [
  'fresh.changed',
  'fresh.unavailable',
  'fresh.retry',
  'restored.changed',
  'restored.unavailable',
  'restored.retry',
]) {
  const [item] = entries(label);
  assert.ok(item, '缺少试听实测 ' + label);
  preview[label] = {
    phase: item.phase,
    error: item.error,
    decoder: item.decoder,
    first: item.first,
    requests: item.transfers.length,
    reads: item.reads.length,
  };
}
const report = {
  revision: sample.revision,
  run_revision,
  input_sha256: sha(input),
  commit,
  checks,
  input: basename(samplePath),
  trace: basename(tracePath),
  trace_sha256: sha(raw),
  build,
  sources: [...new Map(sources.map((s) => [s.patch, s])).values()],
  costs: cases,
  footprints: select(/ footprint$/),
  preview,
  delivery: select(/^(?:partial\.failure|prefetch\.failure|.*\.direct-rejected)$/),
  evidence: select(/(?:\.loads?$|^trial\.rejected$|^cold\.total$)/),
};
console.log(JSON.stringify(report, null, 2));
