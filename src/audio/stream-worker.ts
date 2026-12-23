import { openAudio, prepareCodec } from './decode';
import type { PreviewRegion } from '../../contract/v1';

// 首次点击前允许并行编译解码器。若预热失败，试听会重新加载并显示具体错误。
void prepareCodec().catch(() => {});

type Command =
  | { op: 'open'; token: number; name: string; bytes: Uint8Array; region?: PreviewRegion }
  | { op: 'seek'; token: number; seconds: number; region?: PreviewRegion }
  | { op: 'stop'; token: number }
  | { op: 'next'; token: number };

export type Block = {
  token: number;
  planes: Float32Array<ArrayBuffer>[];
  start: number;
  total: number;
  rate: number;
  end: boolean;
  loopOffset?: number;
  peaks: number[];
};

let stream: Awaited<ReturnType<typeof openAudio>> | undefined;
let token = 0;
let position = 0;
let region: { start: number; end: number } | undefined;
let peaks: number[] = [];
let queue = Promise.resolve();

function next(first: boolean) {
  if (!stream) return;
  const { channels, rate, frames } = stream;
  const limit = region?.end ?? frames;
  // 短区间用一个可循环的缓冲区，避免逐帧向主线程发送极短的片段。
  const loopOffset = region && limit - region.start <= 16384 ? position - region.start : undefined;
  if (region && (loopOffset !== undefined || position === limit)) position = region.start;
  if (position >= limit) return;
  stream.seek(position);
  const size = first && loopOffset === undefined ? 4096 : 16384;
  const pcm = stream.read(Math.min(size, limit - position));
  const count = pcm.length / channels;
  const planes = Array.from({ length: channels }, () => new Float32Array(count));
  for (let i = 0; i < count; i++) {
    const bin = Math.floor(((position + i) * peaks.length) / frames);
    for (let c = 0; c < channels; c++) {
      const value = pcm[i * channels + c] / 32768;
      planes[c][i] = value;
      peaks[bin] = Math.max(peaks[bin], Math.abs(value));
    }
  }
  const start = position;
  position += count;
  const block: Block = {
    token,
    planes,
    start,
    total: frames,
    rate,
    end: !region && position === frames,
    loopOffset,
    peaks,
  };
  self.postMessage(block, { transfer: planes.map((p) => p.buffer) });
  return !block.end && loopOffset === undefined;
}

async function run(cmd: Command) {
  if (cmd.op === 'next') {
    if (cmd.token === token) next(false);
    return;
  }
  token = cmd.token;
  if (cmd.op === 'seek') {
    if (!stream) throw new Error('音频已关闭，重新选择即可试听。');
    position = Math.max(0, Math.min(stream.frames - 1, Math.round(cmd.seconds * stream.rate)));
  } else {
    stream?.close();
    stream = undefined;
    if (cmd.op === 'stop') return;
    position = 0;
    peaks = new Array(68).fill(0);
    stream = await openAudio(cmd.bytes, cmd.name);
  }
  region = undefined;
  if (cmd.region) {
    // 用左闭右开的帧范围截断最后一块，B 恰好等于文件末尾时也要回到 A。
    const start = Math.min(stream.frames - 1, Math.round(cmd.region.start * stream.rate));
    const end = Math.min(stream.frames, Math.max(start + 1, Math.round(cmd.region.end * stream.rate)));
    region = { start, end };
    if (position < start || position >= end) position = start;
  }
  // 首块优先送出，此后每播完一块再补一块，长音乐也只在前方排少量缓冲。
  for (let i = 0; i < 5; i++) if (!next(i === 0)) break;
}

self.onmessage = ({ data }: MessageEvent<Command>) => {
  queue = queue
    .then(() => run(data))
    .catch((e) => {
      stream?.close();
      stream = undefined;
      self.postMessage({ token: data.token, error: e.message });
    });
};
