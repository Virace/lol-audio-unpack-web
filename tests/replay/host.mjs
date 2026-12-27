import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { hash } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';

export const sha = (data) => hash('sha256', data);
export const root = process.env.LAU_REPLAY;
assert.ok(root, '请设置 LAU_REPLAY，指向本地清单与分片目录');
export const fixture = (name) => readFileSync(join(root, name));
export const saved = [],
  reads = [],
  transfers = [],
  missing = [];
export function record(label, data) {
  if (process.env.LAU_TRACE)
    appendFileSync(
      process.env.LAU_TRACE,
      JSON.stringify({ label, data }, (_, x) => (typeof x === 'bigint' ? String(x) : x)) + '\n',
    );
}

// 按请求区间返回录制的真实压缩字节，允许合并或拆分已有区间。缺口不得联网补齐。
const bundles = new Map();
for (const file of readdirSync(root)) {
  const match = /^([A-F0-9]{16}\.bundle)_(\d+)-(\d+)$/.exec(file);
  if (!match) continue;
  const [, name, a, b] = match;
  if (!bundles.has(name)) bundles.set(name, []);
  bundles.get(name).push({ file, a: +a, b: +b });
}
for (const parts of bundles.values()) parts.sort((x, y) => x.a - y.a);

function range(name, span) {
  let [start, end] = span.split('-').map(Number);
  const out = [];
  for (const { file, a, b } of bundles.get(name) ?? []) {
    if (a > start) break;
    if (b < start) continue;
    const bytes = fixture(file);
    assert.equal(bytes.length, b - a + 1, file);
    out.push(bytes.subarray(start - a, end - a + 1));
    if (b >= end) return Buffer.concat(out);
    start = b + 1;
  }
  throw Error('缺少区间 ' + name + '_' + span);
}
const native = globalThis.fetch;
let blocked = false;
let offline;
const workers = new Set();
const trace = (data) => (parentPort ? parentPort.postMessage({ trace: data }) : accept(data));
function accept(data) {
  transfers.push(data);
  if (data.error) missing.push(data);
}
export function blockRanges(value) {
  for (const w of workers) w.postMessage({ block: value });
}
export function failRange(key) {
  for (const w of workers) w.postMessage({ offline: key });
}
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(url);
  if (u.protocol === 'file:')
    return new Response(readFileSync(u), { headers: { 'Content-Type': 'application/wasm' } });
  if (u.protocol === 'data:') return native(url, options);
  const name = u.pathname.split('/').at(-1);
  const span = new Headers(options.headers).get('Range')?.slice(6);
  const key = span ? name + '_' + span : name;
  if (key === offline) {
    trace({ key, offline: true });
    throw new TypeError('网络中断');
  }
  try {
    assert.match(name, /^[A-F0-9]{16}\.(bundle|manifest)$/);
    if (span) assert.match(span, /^\d+-\d+$/);
    else assert.ok(name.endsWith('.manifest'));
    if (blocked && span) {
      trace({ key, blocked: true });
      return new Promise((_, reject) =>
        options.signal.addEventListener(
          'abort',
          () => {
            trace({ key, cancelled: true });
            reject(options.signal.reason);
          },
          { once: true },
        ),
      );
    }
    const bytes = span ? range(name, span) : fixture(name);
    const headers = { 'Content-Length': String(bytes.length) };
    if (span) headers['Content-Range'] = 'bytes ' + span + '/*';
    trace({ key, bytes: bytes.length });
    return new Response(bytes, { headers, status: span ? 206 : 200 });
  } catch (e) {
    trace({ key, error: e.message });
    throw e;
  }
};

// 让打包后的 Emscripten 模块在两端均选择 Web 加载器。
process.type = 'renderer';
if (parentPort) {
  globalThis.WorkerGlobalScope = Worker;
  globalThis.self = globalThis;
  globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
  await import(workerData.url);
  parentPort.on('message', (data) => {
    if ('block' in data) blocked = data.block;
    else if ('offline' in data) offline = data.offline;
    else self.onmessage({ data });
  });
} else {
  globalThis.window = globalThis.self = globalThis;
  globalThis.document = {
    head: { appendChild() {} },
    querySelector: () => null,
    getElementsByTagName: () => [],
    createElement: () => ({
      click() {
        saved.push(resolveObjectURL(this.href));
      },
    }),
  };
  // 仅让下载链接的延迟释放不阻塞测试进程退出。
  const schedule = setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = schedule(fn, ms, ...args);
    return ms === 60000 ? timer.unref() : timer;
  };
  globalThis.Worker = class {
    constructor(url) {
      const w = (this.worker = new Worker(import.meta.filename, { workerData: { url }, execArgv: [] }));
      workers.add(w);
      w.on('message', (data) => (data.trace ? accept(data.trace) : this.onmessage?.({ data })));
      w.on('error', (error) => {
        console.error(error);
        this.onerror?.(error);
      });
    }
    postMessage(data, transfer) {
      if (data.read) reads.push(data.read);
      this.worker.postMessage(data, transfer);
    }
    terminate() {
      workers.delete(this.worker);
      this.worker.terminate();
    }
  };
}

// 只计实际返回的 Range 字节。Worker 的预取计划不算第二次逻辑读取。
export async function measure(label, operation) {
  const first = transfers.length,
    index = reads.length,
    start = performance.now();
  const value = await operation();
  const elapsed = performance.now() - start;
  const requests = transfers.slice(first),
    calls = reads.slice(index);
  const ranges = requests.filter((r) => r.key.includes('.bundle_') && r.bytes);
  const logical = calls.filter((r) => r.length !== undefined);
  const cost = {
    ms: Math.round(elapsed),
    ranges: ranges.length,
    bytes: ranges.reduce((s, x) => s + x.bytes, 0),
    manifests: requests.reduce((s, x) => s + (x.key.endsWith('.manifest') ? x.bytes : 0), 0),
    reads: logical.length,
    logical: logical.reduce((s, x) => s + Number(x.length), 0),
    prefetches: calls.length - logical.length,
  };
  console.log(label, JSON.stringify(cost));
  record(label, { cost, requests, calls });
  return { value, cost, calls };
}
