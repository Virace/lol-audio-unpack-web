import { openAudio, prepareCodec } from './decode';

// 首次点击前允许并行编译解码器。若预热失败，试听会重新加载并显示具体错误。
void prepareCodec().catch(() => {});

type Command =
  | { op: 'open'; token: number; name: string; bytes: Uint8Array }
  | { op: 'seek'; token: number; seconds: number }
  | { op: 'stop'; token: number }
  | { op: 'next'; token: number };

export type Block = {
  token: number;
  planes: Float32Array<ArrayBuffer>[];
  start: number;
  total: number;
  rate: number;
  end: boolean;
  peaks: number[];
};

let stream: Awaited<ReturnType<typeof openAudio>> | undefined;
let token = 0;
let position = 0;
let peaks: number[] = [];
let queue = Promise.resolve();

function next(first: boolean) {
  if (!stream || position >= stream.frames) return;
  const { channels, rate, frames } = stream;
  const pcm = stream.read(first ? 4096 : 16384);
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
  const block: Block = { token, planes, start, total: frames, rate, end: position === frames, peaks };
  self.postMessage(block, { transfer: planes.map((p) => p.buffer) });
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
    stream.seek(position);
  } else {
    stream?.close();
    stream = undefined;
    if (cmd.op === 'stop') return;
    position = 0;
    peaks = new Array(68).fill(0);
    stream = await openAudio(cmd.bytes, cmd.name);
  }
  // 首块优先送出，此后每播完一块再补一块，长音乐也只在前方排少量缓冲。
  next(true);
  for (let i = 0; i < 4; i++) next(false);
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
