import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import resources from './resources.json' with { type: 'json' };

const repository = 'Virace/lol-audio-unpack-web';
const api = (...args) => execFileSync('gh', ['api', ...args], { maxBuffer: 16 * 1024 * 1024 });

function download() {
  for (let page = 1; ; page++) {
    const releases = JSON.parse(api(`repos/${repository}/releases?per_page=100&page=${page}`));
    for (const release of releases) {
      if (release.draft !== false) continue;
      const asset = release.assets.find(
        ({ name, digest }) => name === resources.name && digest === 'sha256:' + resources.sha256,
      );
      if (asset) {
        assert(Number.isSafeInteger(asset.id) && asset.id > 0);
        return api('-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${asset.id}`);
      }
    }
    if (releases.length < 100) throw new Error(`没有匹配的公开附件 ${resources.name} ${resources.sha256}`);
  }
}

let data;
try {
  data = download();
} catch (error) {
  // 新资源可能尚未随组件发行。标签仍可生成待补件的草稿。
  if (process.env.GITHUB_REF_TYPE !== 'tag') throw error;
  console.warn('::warning::未取得公开资源，公开草稿前请核对原件。');
}
if (data) {
  assert.equal(data.length, resources.size);
  assert.equal(hash('sha256', data), resources.sha256);
  const path = join(process.env.RUNNER_TEMP, resources.name);
  writeFileSync(path, data, { flag: 'wx' });
  appendFileSync(process.env.GITHUB_ENV, `LAU_RESOURCES=${path}\n`);
}
