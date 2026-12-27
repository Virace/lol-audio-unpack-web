import { after } from 'node:test';
import { createServer } from 'vite';

// 沿用项目对 TS 和 WASM 资源的解析，不启动 HTTP 服务。
export const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { createBackend } = await vite.ssrLoadModule('/src/index.ts');
const { Sources } = await vite.ssrLoadModule('/src/sources.ts');

export const ctx = (signal = new AbortController().signal) => ({
  signal,
  language: 'zh',
  request_id: crypto.randomUUID(),
});

export function backend(t, catalog) {
  t.mock.getter(Sources.prototype, 'catalog', () => catalog);
  const b = createBackend({ format: 1, revision: 'test', labels: { classic_rift: { zh: '经典' } } });
  t.after(() => b.close());
  return b;
}
