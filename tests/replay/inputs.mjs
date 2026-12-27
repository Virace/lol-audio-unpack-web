import assert from 'node:assert/strict';
import { openAsBlob, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Manifest, fetchBundles } from 'riotmanifest';
import { fixture, sha, root, record } from './host.mjs';

export const ids = {
  16.24: ['71598DE0893FA296', '02E01938AE89B069'],
  10.11: ['0B0F3C271A92C902', 'B7BB62282C6C68D2'],
};
export const ctx = (signal = new AbortController().signal) => ({
  request_id: crypto.randomUUID(),
  signal,
  language: 'zh',
});

export async function open(b, patch = '16.24') {
  const [game, lcu] = ids[patch];
  const input = { game: { manifest_id: game }, lcu: { manifest_id: lcu } };
  const { source_ref } = await b.inspectManifest(input, ctx());
  const o = await b.open({ kind: 'cdn', source_ref, locale: 'zh_CN' }, ctx());
  assert.ok(o.builds.content.startsWith(patch + '.'));
  assert.equal(o.locale, 'zh_CN');
  record('opened', { patch, game, lcu, locale: o.locale, build: o.builds.content });
  return o;
}

// 由同一清单提供真实 WAD 字节，文件句柄只实现目录读取，不申请系统权限。
function directory(files, prefix = '') {
  return {
    kind: 'directory',
    name: 'replay',
    getDirectoryHandle(name) {
      const path = prefix + name + '/';
      if (![...files.keys()].some((k) => k.startsWith(path))) throw new DOMException('missing', 'NotFoundError');
      return directory(files, path);
    },
    async *values() {
      for (const [path, getFile] of files) {
        const name = path.slice(prefix.length);
        if (path.startsWith(prefix) && !name.includes('/')) yield { kind: 'file', name, getFile };
      }
    },
  };
}

async function drop(b, files, locale) {
  const handle = Promise.resolve(directory(files));
  const choice = await b.chooseSource({ kind: 'drop', handle }, ctx());
  assert.equal(choice.status, 'chosen');
  return b.open({ source_ref: choice.source_ref, locale }, ctx());
}
export async function fromGame(t, b, patch) {
  const [game] = ids[patch];
  const source = fetchBundles('https://lol.secure.dyn.riotcdn.net/channels/public/bundles/', {
    rangeCheck: 'content',
    fetch: globalThis.fetch,
  });
  const manifest = await Manifest.open(fixture(game + '.manifest'), { source, expectedId: BigInt('0x' + game) });
  t.after(() => manifest.close());
  const files = new Map();
  for (const { name, size } of manifest.files()) {
    if (!/^(DATA\/FINAL\/Champions\/Yasuo(\.zh_CN)?\.wad\.client|content-metadata\.json)$/i.test(name)) continue;
    const file = manifest.openFile(name);
    const slice = (a, z) => ({
      async arrayBuffer() {
        return new Uint8Array(await file.readAt(BigInt(a), BigInt(z - a))).buffer;
      },
    });
    files.set('Game/' + name, () => ({
      size: Number(size),
      lastModified: 1,
      slice,
      text: async () => new TextDecoder().decode(await slice(0, Number(size)).arrayBuffer()),
    }));
  }
  return drop(b, files, 'zh_CN');
}

export async function sona(b, removed) {
  const game = process.env.LAU_GAME;
  assert.ok(game, '请用 LAU_GAME 指定 16.22 en_US 的 Game 目录');
  const path = 'DATA/FINAL/Champions/';
  const files = new Map();
  for (const name of ['content-metadata.json', path + 'Sona.wad.client', path + 'Sona.en_US.wad.client']) {
    const src = removed && name.endsWith('.en_US.wad.client') ? join(root, 'control.wad') : join(game, name);
    if (name.endsWith('.en_US.wad.client')) {
      assert.equal(
        sha(readFileSync(src)),
        removed
          ? 'e040e26135560c41893a864fe4622e0f80318bd6f06132867a38c33e481998d1'
          : 'cfcf89a3d2aebcf7c758f98b003fc75fe3bca9532a9f1c608958bbedd03f36e6',
      );
    }
    files.set('Game/' + name, () => openAsBlob(src));
  }
  for (const file of ['default-assets.wad', 'default-assets2.wad']) {
    const plugin = 'Plugins/rcp-be-lol-game-data/' + file;
    files.set(plugin, () => openAsBlob(join(game, '..', plugin)));
  }
  const source = await drop(b, files, 'en_US');
  assert.ok(source.builds.content.startsWith('16.22.8348910'));
  return source;
}

// 只接收旧目录的结构化数据，不执行历史代码。先确认旧记录完整且含有两种历史故障。
export async function seedLegacy() {
  const rows = JSON.parse(fixture('legacy.json'));
  const expected = [
    '61e2e4b46c84825be8475bc11c48b0426faf4273133da9b7616f24207569eb68',
    '1fb981e0030e84d4e2646edede4d0c24c1f393a1970a7b972a22c9029419d2a1',
  ];
  assert.deepEqual(
    rows.map((x) => x.digest),
    expected,
  );
  for (const row of rows) {
    const bytes = Buffer.from(row.content, 'base64');
    assert.equal(sha(Buffer.concat([Buffer.from('listing|' + row.key + '\0'), bytes])), row.digest);
    row.content = Uint8Array.from(bytes).buffer;
    // 让旧库处于有效期内，否则过期淘汰会掩盖版本判定错误。
    row.time = Date.now();
    const { tracks, events } = JSON.parse(gunzipSync(bytes));
    if (row.key.includes('"Kaisa"'))
      assert.equal(events.filter((e) => e.missing_media?.includes(42838284)).length, 88);
    else assert.equal(tracks.length, 331);
  }
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('lau-cdn-resources');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('listing', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      for (const row of rows) tx.objectStore('listing').put(row, row.key);
    });
  } finally {
    db.close();
  }
  record('legacy', expected);
}
