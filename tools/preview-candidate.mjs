import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repository = 'Virace/lol-audio-unpack-web';
const { workflow_run: run } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH));
const temp = process.env.RUNNER_TEMP;
const id = (value) => Number.isSafeInteger(value) && value > 0;
const limits = { maxBuffer: 64 * 1024 * 1024 };
const api = (path) => execFileSync('gh', ['api', `repos/${repository}/actions/${path}`], limits);

assert(id(run.id) && /^[a-f0-9]{40}$/.test(run.head_sha));
const current = JSON.parse(api(`runs/${run.id}`));
assert.equal(current.run_attempt, run.run_attempt, '来源已重跑，请使用新运行对应的通知');
assert.equal(current.head_sha, run.head_sha);
assert.equal(current.status, 'completed');
assert.equal(current.conclusion, 'success');
const result = JSON.parse(api(`runs/${run.id}/artifacts?name=web-release`));
assert.equal(result.total_count, 1, '需要唯一的 web-release');
const [artifact] = result.artifacts;
assert(id(artifact.id) && artifact.name === 'web-release' && artifact.expired === false);
assert.equal(artifact.workflow_run.id, run.id);
assert.equal(artifact.workflow_run.head_sha, run.head_sha);
assert.equal(artifact.workflow_run.head_branch, 'main');

// 仅按来源清单检查本次上传，避免重试旧通知时套用后来 main 的版本和资源。
const archive = join(temp, 'web-release.zip');
writeFileSync(archive, api(`artifacts/${artifact.id}/zip`), { flag: 'wx' });
const names = execFileSync('unzip', ['-Z1', archive], limits).toString().trimEnd().split(/\r?\n/);
const manifestName = names.find((name) => /^lol-audio-unpack-web-[\w.-]+-manifest\.json$/.test(name));
assert(manifestName, '缺少候选清单');
const read = (name) => execFileSync('unzip', ['-p', archive, name], limits);
const manifest = JSON.parse(read(manifestName));
assert.equal(manifest.repository, repository);
assert.equal(manifest.commit, run.head_sha);
assert.equal(manifestName, `lol-audio-unpack-web-${manifest.backend}-manifest.json`);
assert.equal(manifest.bundle.name, manifestName.replace(/-manifest\.json$/, '-backend.zip'));
assert.equal(manifest.resources.name, 'lau-resources-v1.json');
assert.deepEqual(names.sort(), [manifestName, manifest.bundle.name, manifest.resources.name].sort());
for (const { name, size, sha256 } of [manifest.bundle, manifest.resources]) {
  const data = read(name);
  assert.equal(data.length, size, name);
  assert.equal(hash('sha256', data), sha256, name);
}

const inputs = {
  web_sha: run.head_sha,
  web_run_id: String(run.id),
  web_artifact_id: String(artifact.id),
};
console.log('web-release', inputs);
writeFileSync(join(temp, 'preview.json'), JSON.stringify({ ref: 'main', inputs }), { flag: 'wx' });
