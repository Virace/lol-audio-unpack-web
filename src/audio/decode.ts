import { createVgmstream, type Stream, type VgmstreamLite } from 'vgmstream-lite';

let codecPromise: Promise<VgmstreamLite> | undefined;

export function prepareCodec() {
  return (codecPromise ??= createVgmstream().catch((error) => {
    codecPromise = undefined;
    throw new Error('无法加载音频解码器，请使用支持 WebAssembly 异常处理的浏览器。', { cause: error });
  }));
}

const options = (filenameHint: string) => ({ filenameHint, sampleFormat: 'pcm16' as const });

/** 工作台的 format 表示解码器自动选择的采样格式，试听和 WAV 的配置互不影响。 */
export async function parameters(data: Uint8Array, filenameHint: string) {
  const codec = await prepareCodec();
  const stream = await codec.openStream(data, { filenameHint, sampleFormat: 'auto' });
  try {
    const { sampleRate: rate, channels, playSamples, sampleFormat, partialRiff } = stream.info;
    if (partialRiff || playSamples <= 0 || rate <= 0 || channels <= 0) throw new Error('无法核实完整音频参数。');
    return { rate, channels, duration: playSamples / rate, format: sampleFormat.toUpperCase() };
  } finally {
    stream.close();
  }
}

/** 正式下载每次从原件新开解码器流，试听进度和音量不能改变文件。 */
export async function wav(data: Uint8Array, name: string) {
  const codec = await prepareCodec();
  const probe = await openPcm(codec, data, name);
  const { playSamples, channels, sampleSize } = probe.info;
  probe.close();
  const size = playSamples * channels * sampleSize;
  if (size > 512 * 1024 ** 2) throw new Error('解码后的声音超过 512 MiB，请导出原件或使用本机版。');
  const { blob } = await codec.decodeWav(data, options(name));
  if (blob.size !== 44 + size) throw new Error('WAV 长度与声明不符 · ' + name);
  return blob;
}

async function openPcm(codec: VgmstreamLite, data: Uint8Array, name: string) {
  let stream: Stream;
  try {
    stream = await codec.openStream(data, options(name));
  } catch (error) {
    throw new Error(`无法解码 ${name}，请检查原件是否完整或尝试导出原件。`, { cause: error });
  }
  const info = stream.info;
  if (info.partialRiff) {
    stream.close();
    throw new Error(`${name} 的长度短于文件头声明，可能是预加载片段。可保存原件或另选完整来源。`);
  }
  if (
    info.sampleFormat !== 'pcm16' ||
    info.sampleSize !== 2 ||
    info.channels < 1 ||
    info.sampleRate < 1 ||
    !Number.isSafeInteger(info.playSamples) ||
    info.playSamples <= 0
  ) {
    stream.close();
    throw new Error(`音频格式或帧数异常（${name}）。`);
  }
  return stream;
}

/** 只供试听。播放器按实际取得的帧数计时，解码器的位置可能包含预读。 */
export async function openAudio(data: Uint8Array, name: string) {
  const stream = await openPcm(await prepareCodec(), data, name);
  const { channels, sampleRate: rate, playSamples: frames } = stream.info;
  let position = 0;
  return {
    channels,
    rate,
    frames,
    read(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('读取帧数无效');
      const requested = Math.min(count, 16384, frames - position);
      if (!requested) return new Int16Array(0);
      const bytes = stream.readFrames(requested);
      position += requested;
      if (bytes.byteLength !== requested * channels * 2 || stream.done !== (position === frames)) {
        throw new Error(`音频帧数与声明不符（${name}）`);
      }
      return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    },
    seek(frame: number) {
      if (frame === position) return;
      stream.seekSamples(frame);
      if (stream.tellSamples() !== frame) throw new Error(`无法定位音频（${name}）`);
      position = frame;
    },
    close: () => stream.close(),
  };
}
