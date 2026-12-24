import { Zip, ZipPassThrough } from 'fflate';
import type { Filename } from '../../contract/v1';
import type { Feedback } from './feedback';

export function pathOf(file: Filename) {
  return (file.folder ? file.folder + '/' : '') + file.stem + file.suffix;
}

// 报告独立命名，不参与音频的路径避让、计数或进度。
export function reportName(files: Filename[]) {
  const used = new Set(files.map((file) => pathOf(file).toLowerCase()));
  let name = 'LAU-failures.json';
  for (let n = 2; used.has(name.toLowerCase()); n++) name = 'LAU-failures (' + n + ').json';
  return name;
}

/** 按成品顺序写入。原件和 WAV 均不再压缩，分块计算 CRC，避免拼接整包的连续内存。 */
export async function archive(
  files: Filename[],
  contents: Blob[],
  check: () => void,
  feedback: Feedback,
  report?: { name: string; content: Blob },
) {
  const entries = files.map(pathOf);
  if (report) {
    entries.push(report.name);
    contents.push(report.content);
  }
  if (entries.length >= 65535) throw new Error('ZIP 文件数量超出范围。');
  const parts: BlobPart[] = [];
  // 直存条目计算 CRC 后会原样回传传入的字节。复用对应的不可变 Blob，
  // 避免反复复制音频。若库改用新的缓冲，仍以实际回传的字节写入。
  const original = new WeakMap<Uint8Array, Blob>();
  let bytes = 0;
  let complete = false;
  const zip = new Zip((error, data, final) => {
    if (error) throw error;
    bytes += data.length;
    if (bytes >= 0xffffffff) throw new Error('ZIP 超过 4 GiB。');
    if (data.length) parts.push(original.get(data) ?? (data.length <= 1024 ? data : new Blob([data])));
    complete = final;
  });
  // 只保留归档使用的部分。小文件一次计算 CRC，大文件仍按块读取，随时可取消。
  contents.reverse();
  try {
    feedback.start('packing', files.length);
    for (const [index, path] of entries.entries()) {
      check();
      const entry = new ZipPassThrough(path);
      zip.add(entry);
      const content = contents.pop()!;
      if (content.size <= 1024 * 1024) {
        const data = new Uint8Array(await content.arrayBuffer());
        check();
        original.set(data, content);
        entry.push(data, true);
      } else {
        for await (const chunk of content.stream()) {
          check();
          entry.push(chunk);
        }
        entry.push(new Uint8Array(), true);
      }
      if (index < files.length) await feedback.advance();
    }
    feedback.start('finalizing', files.length);
    check();
    zip.end();
    if (!complete) throw new Error('ZIP 未能写入完整目录。');
    check();
    return new Blob(parts, { type: 'application/zip' });
  } catch (error) {
    zip.terminate();
    throw error;
  } finally {
    contents.length = 0;
    parts.length = 0;
  }
}
