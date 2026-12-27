import { IDBFactory } from 'fake-indexeddb';

export function freshTab(t) {
  globalThis.indexedDB = new IDBFactory();
  const pins = new Map();
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: (key) => pins.get(key) ?? null, setItem: (key, value) => pins.set(key, value) },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'sessionStorage', storage);
    else delete globalThis.sessionStorage;
  });
  return pins;
}
