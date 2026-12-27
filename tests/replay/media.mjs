import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { ctx } from './inputs.mjs';
import { saved, sha, record } from './host.mjs';

// 固定双清单、简中配音、全部事件、不含大厅。关系按皮肤展开，不去掉重复行。
// 预期来自同版逐声明、容器原件和两端交付对照，不从运行结果刷新。
export const cases = [
  {
    label: 'Urgot 23',
    skins: [23],
    count: 338,
    links: [203, 1263, 'e7b08466aebda00fccffc4666ce30a610bf75b2c215b0dadcec0098c1333c999'],
    originals: [12542907, '814d1e649f8c85fb28063c16b23512d60b0c9f8c42505f1f8da7fd298b18b8d6'],
  },
  {
    label: 'Urgot 0+23',
    skins: [0, 23],
    count: 483,
    links: [409, 2653, 'd155bd782511581806ac9720e4cfa238447716244dbd27559d06ec93694048cd'],
  },
  {
    label: 'Urgot all',
    skins: Array.from({ length: 50 }, (_, i) => i),
    count: 1950,
    links: [11589, 62434, '03e6069e068dd6838bf06f95baede9b0fc352c9a6c0de7d8306129f5683d4b50'],
  },
  {
    label: 'Yasuo 16.24',
    patch: '16.24',
    skins: [0],
    count: 221,
    voices: 91,
    links: [88, 401, 'bfddd042286f41898ed0c38d51e7f28054ad7d8187ca331a8ab7df38f2a27bf1'],
    originals: [5622223, '0728c81a67455c101ddcbeaec0f48509b42a5a4eee9afc9ee7e7df589d2b0d67'],
  },
  {
    label: 'Yasuo 10.11',
    patch: '10.11',
    skins: [0],
    count: 218,
    voices: 88,
    links: [91, 402, 'eed094bfb67a01891483e7487512a9808dd693438177ffefbd4d8c265a22e7b7'],
    originals: [5294795, '4cc01e7c7c8fe445eaddd733cbe34997702d4c897d077ee3001dc888a0c8fb9a'],
  },
];

// 从已核实的 0 至 49 号完整关系中单取 24 号。与 23 号共享目标，仍须区分适用范围。
export const urgot24 = {
  label: 'Urgot 24',
  skins: [24],
  count: 338,
  links: [203, 1263, '69a6ab88fe08c8facf4f159cdb3813d18e5aebd9b4961057a73d5474d89b20e2'],
};
// 由 16.24 卡莎 26 号两组 BIN 声明、播放图和 WPK、BNK 实物目录逐项核对。
export const kaisa26 = {
  label: 'Kaisa 26',
  skins: [26],
  count: 639,
  links: [256, 1540, '1633a21f647b7f89c767093fd79d3c4948449b503b894c42cceb7008b4eb5ba8'],
};

export const sfx = [16526306, 86151865, 124411012, 150681558, 245731839, 249636324, 371592924];
export const oneHash = '9dfd4ebe2ca34c505d8eb9c4f8fb6e3edc1700151392a8f4892674b0d04fdf42';
export const hero = ({ source_ref, source_stamp, locale }, skin_ids, champion = 'Urgot') => ({
  source_ref,
  source_stamp,
  locale,
  champion,
  skin_ids,
  lobby: false,
});
export const query = (b, s, signal) => b.media({ ...s, with_events: true }, ctx(signal));
export const position = (scope, m, id) => ({
  scope,
  stamp: m.stamp,
  id,
  source: m.tracks.find((t) => t.id === id && !t.fragment && !t.issue).source,
});
export const options = (items) => ({
  items,
  submission: crypto.randomUUID(),
  target: 'download',
  format: 'wem',
  naming_language: 'zh',
  sample_format: 'pcm16',
});

function compare(a, b) {
  if (!Array.isArray(a)) return a === b ? 0 : a < b ? -1 : 1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = compare(a[i], b[i]);
    if (diff) return diff;
  }
  return a.length - b.length;
}
const physical = (source) => source.replace(/^Game\/DATA\/FINAL\/Champions\//, '');
const digest = (rows) => sha(JSON.stringify(rows.sort(compare)));

export function checkRelations(m, c) {
  assert.deepEqual(m.warnings, []);
  assert.equal(m.tracks.length, c.count, c.label);
  const positions = new Set(m.tracks.map(({ id, source }) => JSON.stringify([id, source])));
  for (const event of m.events) {
    for (const target of event.targets) assert.ok(positions.has(JSON.stringify(target)), event.name);
  }
  if (c.skins.length === 1) {
    for (const track of m.tracks) assert.deepEqual(track.skins ?? c.skins, c.skins, c.label);
  }
  const rows = m.events.flatMap((e) =>
    (e.skins ?? c.skins).map((skin) => [
      skin,
      e.name,
      e.hash,
      e.targets.map(([id, path]) => [id, physical(path)]).sort(compare),
    ]),
  );
  const result = [rows.length, rows.reduce((n, r) => n + r[3].length, 0), digest(rows)];
  record(c.label + ' relations', { result, rows });
  assert.deepEqual(result, c.links, c.label);
  if (c.voices) {
    const vo = m.tracks.filter((t) => t.type === 'VO');
    assert.equal(vo.length, c.voices);
    const path = c.patch === '10.11' ? '/VO/zh_CN/' : '/VO/en_US/';
    assert.ok(vo.every((t) => t.source.includes('Yasuo.zh_CN.wad.client/') && t.source.includes(path)));
  } else {
    assert.deepEqual(
      m.events.filter((e) => e.missing_media?.length),
      [],
    );
  }
  if (c.skins.includes(23)) {
    const hits = rows.filter(([skin, name]) => skin === 23 && name === 'Play_vo_Urgot_FirstEncounter3DAhri');
    assert.equal(hits.length, 1);
    assert.deepEqual(
      hits[0][3].map((x) => x[0]),
      [46459726, ...sfx].sort((a, b) => a - b),
    );
  }
}

async function download(b, opts) {
  const result = await b.deliver(opts, ctx());
  assert.equal(result.status, 'download_started');
  assert.equal(saved.length, 1);
  return new Uint8Array(await saved.pop().arrayBuffer());
}
export async function direct(b, item, hash = oneHash) {
  const data = await download(b, options([item]));
  assert.equal(sha(data), hash);
  return data.length;
}

export async function checkOriginals(b, scope, m, c) {
  const items = m.tracks.map(({ id, source }) => ({ scope, stamp: m.stamp, id, source }));
  const opts = { ...options(items), zip: true, organized: true, allowPartial: true };
  const pre = await b.previewDelivery(opts, ctx());
  assert.equal(pre.files.length, c.count);
  const files = unzipSync(await download(b, opts));
  assert.equal(Object.keys(files).length, c.count);
  // 按实际交付计划取每一件，不能按 ID 去重或只比较整个 ZIP。
  const rows = pre.files.map(({ folder, stem, suffix }, i) => {
    const name = folder + '/' + stem + suffix,
      data = files[name];
    assert.ok(data, name);
    delete files[name];
    const { id, source } = items[i];
    assert.equal(data.length, m.tracks[i].bytes, name);
    return [id, physical(source), data.length, sha(data)];
  });
  const result = [rows.length, rows.reduce((n, r) => n + r[2], 0), digest(rows)];
  record(c.label + ' originals', { result, rows });
  assert.deepEqual(result, [c.count, ...c.originals], c.label);
}
