import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, lstatSync } from 'node:fs';
import { zipSync, unzipSync } from 'fflate';
import project from '../package.json' with { type: 'json' };
import resources from './resources.json' with { type: 'json' };
import { createBackend } from '../dist/backend.js';

const repository = 'Virace/lol-audio-unpack-web';
const version = project.version;
const api = { major: 1, minor: 3 };
const prefix = 'lol-audio-unpack-web-' + version;
const sha256 = (data) => hash('sha256', data);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const commit = git('status', '--porcelain') ? null : git('rev-parse', 'HEAD');
assert(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version));
if (
  process.env.GITHUB_REPOSITORY === repository &&
  process.env.GITHUB_EVENT_NAME === 'push' &&
  process.env.GITHUB_REF === 'refs/heads/main'
) {
  assert(commit && /^[a-f0-9]{40}$/.test(commit) && commit === process.env.GITHUB_SHA, '候选提交与推送不符');
  assert(process.env.LAU_RESOURCES, '主分支候选缺少配套资源');
}
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert(commit && commit === process.env.GITHUB_SHA);
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version);
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
}

// 只收集 Vite 生成的浏览器模块、WASM 和许可，保留相对引用。
const entries = {};
const files = [];
function collect(dir) {
  assert(lstatSync(dir).isDirectory());
  for (const name of readdirSync(dir).sort()) {
    const path = dir + '/' + name;
    if (path === 'dist/assets') {
      collect(path);
      continue;
    }
    assert(/^dist\/(backend\.js|NOTICE\.txt|assets\/[\w.-]+\.(js|wasm))$/.test(path), path);
    assert(lstatSync(path).isFile(), path);
    const data = readFileSync(path);
    assert(data.length > 0 && data.length <= 25 * 1024 * 1024, path);
    entries[path] = data;
    files.push({ path, size: data.length, sha256: sha256(data) });
  }
}
collect('dist');
assert(entries['dist/NOTICE.txt'] && entries['dist/backend.js']);
for (const worker of ['reader-worker', 'stream-worker']) {
  assert(
    files.some(({ path }) => path.startsWith('dist/assets/' + worker + '-') && path.endsWith('.js')),
    worker,
  );
}
assert(files.some((f) => f.path.endsWith('.wasm')));
const zip = zipSync(entries, { level: 9, mtime: new Date(2000, 0, 1), os: 3, attrs: 0o100644 << 16 });
const restored = unzipSync(zip);
for (const file of files) assert.equal(sha256(restored[file.path]), file.sha256);

const source = process.env.LAU_RESOURCES;
let data;
if (source) {
  data = readFileSync(source);
  assert.equal(data.length, resources.size);
  assert.equal(sha256(data), resources.sha256);
  const json = JSON.parse(data);
  assert.equal(json.format, resources.format);
  assert.equal(json.revision, resources.revision);
  const provider = createBackend(json);
  try {
    const info = await provider.describe({
      language: 'zh',
      request_id: 'package',
      signal: new AbortController().signal,
    });
    assert.deepEqual(info.api, api);
    const cdn = info.capabilities.riotCdn;
    assert(cdn?.versions === true && typeof provider.manifestVersions === 'function');
    assert(typeof provider.inspectManifest === 'function');
    assert.deepEqual(cdn.manifests, []);
    assert.deepEqual(cdn.pairs, []);
    const delivery = info.capabilities.delivery;
    assert(delivery?.zip && delivery.progress && delivery.partialZip);
    assert.equal(info.backend.version, version);
    assert.equal(info.resources.revision, resources.revision);
  } finally {
    provider.close();
  }
}
const manifest = {
  schema: 1,
  repository,
  commit,
  backend: version,
  api,
  min_workbench: '1.3.0',
  resources,
  dependencies: project.dependencies,
  module: 'dist/backend.js',
  bundle: { name: prefix + '-backend.zip', size: zip.length, sha256: sha256(zip), files },
};
mkdirSync('release', { recursive: true });
assert(lstatSync('release').isDirectory());
function save(name, bytes) {
  const path = 'release/' + name;
  const old = lstatSync(path, { throwIfNoEntry: false });
  assert(!old || (old.isFile() && old.nlink === 1), path);
  writeFileSync(path, bytes);
}
save(manifest.bundle.name, zip);
save(prefix + '-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
if (data) save(resources.name, data);
else console.warn('未指定 LAU_RESOURCES，仅生成后端和清单。公开前须附上清单指定的完整 JSON。');
console.log(prefix, commit ?? '本地改动', manifest.bundle.sha256);
