import type { Cancellation, PreviewRegion, PreviewSession, PreviewState } from '../../contract/v1';
import type { Block } from './stream-worker';
import AudioWorker from './stream-worker.ts?worker';

export function preview(
  name: string,
  read: (signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>,
  signal: Cancellation,
  onRelease: () => void,
): PreviewSession {
  const context = new AudioContext({ latencyHint: 'interactive' });
  const gain = context.createGain();
  gain.connect(context.destination);
  const worker = new AudioWorker();
  const listeners = new Set<() => void>();
  const queue = new Map<AudioBufferSourceNode, { when: number; start: number; offset: number }>();
  let state: PreviewState = { phase: 'idle', duration: null, position: 0 };
  let region: PreviewRegion | undefined;
  let token = 0;
  let until = 0;
  let speed = 1;
  let released = false;
  let paused = false;
  let reading: AbortController | undefined;
  let original: Promise<Uint8Array<ArrayBuffer>> | undefined;
  let restart: number | undefined;
  let attempt = 0;
  let cancelStart: (() => void) | undefined;

  // 部分浏览器在缺少用户手势时既不启动也不拒绝 resume。只限制起播许可的等待，
  // 不缩短网络读取预算。迟到的许可不能自行播放，下一次点击仍在同一会话尝试。
  async function activate() {
    let timer: number | undefined;
    const bounded = new Promise<boolean>((resolve) => {
      cancelStart = () => resolve(false);
      timer = window.setTimeout(() => resolve(context.state === 'running'), 1500);
    });
    const cancel = cancelStart;
    try {
      return await Promise.race([context.resume().then(() => true), bounded]);
    } catch (error) {
      if ((error as Error)?.name === 'NotAllowedError') return false;
      throw error;
    } finally {
      clearTimeout(timer);
      if (cancelStart === cancel) cancelStart = undefined;
    }
  }

  function cancelActivation() {
    attempt++;
    cancelStart?.();
    cancelStart = undefined;
  }

  function change(patch: Partial<PreviewState>) {
    if (released) return;
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  }
  function clock() {
    let at = state.position;
    const now = context.currentTime;
    for (const [node, { when, start, offset }] of queue) {
      if (when > now) break;
      const elapsed = offset + (now - when) * speed;
      at = start + (node.loop ? elapsed % node.buffer!.duration : elapsed);
    }
    if (region && at >= region.end) return region.start;
    return Math.min(state.duration ?? 0, at);
  }
  function clear() {
    token++;
    cancelActivation();
    reading?.abort();
    reading = undefined;
    original = undefined;
    restart = undefined;
    for (const node of queue.keys()) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    queue.clear();
    until = 0;
  }
  function fail(error: Error) {
    clear();
    worker.postMessage({ op: 'stop', token });
    change({ phase: 'failed', error });
  }
  function schedule(block: Block) {
    const { planes, rate, start, total, end, peaks } = block;
    const buffer = context.createBuffer(planes.length, planes[0].length, rate);
    planes.forEach((channel, i) => buffer.copyToChannel(channel, i));
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.loop = block.loopOffset !== undefined;
    node.playbackRate.value = speed;
    node.connect(gain);
    const when = Math.max(until, context.currentTime);
    const offset = (block.loopOffset ?? 0) / rate;
    queue.set(node, { when, start: start / rate, offset });
    until = when + buffer.duration / speed;
    node.onended = () => {
      queue.delete(node);
      node.disconnect();
      if (block.token !== token) return;
      if (end) change({ phase: 'ended', position: total / rate });
      else worker.postMessage({ op: 'next', token });
    };
    node.start(when, offset);
    const phase = paused ? 'paused' : cancelStart ? 'loading' : 'playing';
    change({ phase, channels: planes.length, rate, duration: total / rate, peaks });
  }
  worker.onmessage = ({ data }: MessageEvent<Block | { token: number; error: string }>) => {
    if (data.token !== token || released) return;
    try {
      if ('error' in data) throw new Error(data.error);
      schedule(data);
    } catch (error) {
      fail(error as Error);
    }
  };
  worker.onerror = (e) => fail(new Error(e.message || '启动试听解码器失败。'));

  function seek(seconds: number) {
    if (!state.duration || released || !['playing', 'paused', 'loading'].includes(state.phase)) return;
    clear();
    const position =
      region && (seconds < region.start || seconds >= region.end)
        ? region.start
        : Math.max(0, Math.min(seconds, state.duration));
    // 工作台设置 B 后还会跳到 A，只解码同一轮操作的最终位置。
    const current = token;
    queueMicrotask(() => {
      if (token === current) worker.postMessage({ op: 'seek', token, seconds: position, region });
    });
    change({ phase: paused ? 'paused' : 'loading', position });
  }
  function release() {
    if (released) return;
    released = true;
    signal.removeEventListener('abort', release);
    listeners.clear();
    clear();
    worker.terminate();
    void context.close();
    onRelease();
  }
  signal.addEventListener('abort', release, { once: true });
  return {
    snapshot: () => ({ ...state, position: clock() }),
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    async play() {
      if (released || state.phase === 'playing' || state.phase === 'loading') return;
      const current = ++attempt;
      const resume = state.phase === 'paused' || state.phase === 'blocked';
      paused = false;
      change({ phase: 'loading', error: undefined });
      if (current !== attempt) return;
      try {
        const started = activate();
        if (!resume) {
          const controller = new AbortController();
          reading = controller;
          original = Promise.resolve().then(() => read(controller.signal));
        }
        // 暂停或待手动继续时保留同一份在途或已读原件。交给 Worker 后复用该解码流。
        const [running, bytes] = await Promise.all([started, original]);
        if (current !== attempt) return;
        if (!running) {
          const position = clock();
          if (!bytes) {
            // 暂停后继续也可能受阻。撤去已排队的帧，防止旧许可迟到时声音自行恢复。
            // Worker 保留解码流，下次点击从同一位置补帧。
            clear();
            restart = position;
          }
          change({ phase: 'blocked', position });
          return;
        }
        if (bytes) {
          original = undefined;
          reading = undefined;
          worker.postMessage({ op: 'open', token, name, bytes, region }, [bytes.buffer]);
        } else if (restart !== undefined) {
          const seconds = restart;
          restart = undefined;
          worker.postMessage({ op: 'seek', token, seconds, region });
        } else if (queue.size) change({ phase: 'playing' });
      } catch (error) {
        if (current === attempt) fail(error as Error);
      }
    },
    pause() {
      if (released || !['playing', 'loading'].includes(state.phase)) return;
      paused = true;
      cancelActivation();
      void context.suspend();
      change({ position: clock(), phase: 'paused' });
    },
    stop() {
      if (released) return;
      clear();
      region = undefined;
      worker.postMessage({ op: 'stop', token });
      change({ phase: 'stopped', position: 0, duration: null, peaks: undefined });
    },
    setVolume(value, muted) {
      gain.gain.value = muted ? 0 : value;
    },
    setRate(rate) {
      if (rate === speed) return;
      const at = clock();
      speed = rate;
      if (queue.size) seek(at);
    },
    setRegion(value) {
      if (!state.duration || released || (!value && !region)) return;
      if (value && !(value.start >= 0 && value.start < value.end && value.end <= state.duration)) return;
      const at = clock();
      region = value && { ...value };
      seek(at);
    },
    seek,
    release,
  };
}
