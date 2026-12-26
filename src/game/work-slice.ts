// 连续完成的缓存读取和 WASM 调用不会让浏览器处理输入。并发读者共用同一次让步。
export function workSlice(signal?: AbortSignal) {
  let deadline = performance.now() + 12;
  let pending: Promise<void> | undefined;
  return () => {
    if (performance.now() < deadline) return;
    pending ??= (globalThis.scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0))).then(
      () => {
        pending = undefined;
        deadline = performance.now() + 12;
        signal?.throwIfAborted();
      },
    );
    return pending;
  };
}

// 目录由后端持有，工作台可独立修改返回值。分段复制避免一次克隆数万条记录。
export async function copyRows<T>(rows: T[], signal: AbortSignal) {
  const checkpoint = workSlice(signal);
  const output: T[] = [];
  for (let start = 0; start < rows.length; start += 1024) {
    const pause = checkpoint();
    if (pause) await pause;
    output.push(...structuredClone(rows.slice(start, start + 1024)));
  }
  return output;
}
