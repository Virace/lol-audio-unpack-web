import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath, type Plugin } from 'vite';

// zstddec 0.3.4 用 fetch(data:...) 读取随包内嵌的 WASM，站点只允许同源连接。
// 只替换这一步，继续使用包内的实例化、内存管理和解压逻辑。
function inlineZstdWasm(): Plugin {
  const entry = normalizePath(fileURLToPath(import.meta.resolve('zstddec')));
  const loader = 'fetch(`data:application/wasm;base64,${wasm}`).then((response) => response.arrayBuffer())';
  return {
    name: 'lau-inline-zstd-wasm',
    enforce: 'pre',
    transform(code, id) {
      if (id !== entry) return;
      if (!code.includes(loader)) this.error('zstddec 加载方式已变化，请复核同源 CSP 下的解压初始化。');
      return code.replace(loader, 'Promise.resolve(Uint8Array.from(atob(wasm), c => c.charCodeAt(0)))');
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [inlineZstdWasm()],
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: 'src/index.ts',
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: 'backend.js' },
    },
  },
});
