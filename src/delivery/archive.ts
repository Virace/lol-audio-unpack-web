import { Zip, ZipPassThrough } from 'fflate';
import type { Filename } from '../../contract/v1';

export function pathOf(file: Filename) {
  return (file.folder ? file.folder + '/' : '') + file.stem + file.suffix;
}

/** 按成品顺序写入。原件和 WAV 均不再压缩，分块计算 CRC，避免拼接整包的连续内存。 */
export async function archive(files: Filename[], contents: Blob[], check: () => void) {
  const parts: Blob[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    if (data.length) parts.push(new Blob([data]));
  });
  // 每写完一个文件便释放相应成品引用，避免到最后同时持有全部输入和全部 ZIP 数据。
  contents.reverse();
  try {
    for (const file of files) {
      check();
      const entry = new ZipPassThrough(pathOf(file));
      zip.add(entry);
      for await (const chunk of contents.pop()!.stream()) {
        check();
        entry.push(chunk);
      }
      entry.push(new Uint8Array(), true);
    }
    zip.end();
    return new Blob(parts, { type: 'application/zip' });
  } catch (error) {
    zip.terminate();
    throw error;
  }
}
