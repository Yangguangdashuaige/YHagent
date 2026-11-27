import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const required = {
  asr: ['model.int8.onnx', 'tokens.txt'],
  tts: ['model.int8.onnx', 'tokens.txt', 'lexicon.txt'],
};

export function availableSpeech(root) {
  return Object.fromEntries(Object.entries(required).map(([type, files]) => [
    type, files.every(file => existsSync(join(root, type, file))),
  ]));
}

export class OfflineSpeech {
  #root;
  #worker;
  #current = new Map();
  #sequence = 0;

  constructor(root) {
    this.#root = root;
  }

  async recognize(samples) {
    if (!(samples instanceof Float32Array) || samples.length < 1600 || samples.length > 16_000 * 26) {
      throw new Error('录音长度应在 0.1 到 25 秒之间。');
    }
    return this.#run('asr', samples);
  }

  async speak(text) {
    const normalized = Array.from(text.replace(/https?:\/\/\S+/gi, '').replace(/[*_`]/g, '').trim()).slice(0, 180).join('');
    if (!normalized) return null;
    return this.#run('tts', normalized);
  }

  async dispose() {
    const worker = this.#worker;
    this.#worker = undefined;
    for (const entry of this.#current.values()) entry.reject(new Error('语音服务已停止。'));
    this.#current.clear();
    await worker?.terminate();
  }

  #run(type, value) {
    if (!availableSpeech(this.#root)[type]) throw new Error('本机尚未安装离线语音模型。');
    if ([...this.#current.values()].some(task => task.type === type)) {
      throw new Error('上一段语音仍在处理中。');
    }
    // Packaged workers and native ONNX libraries are available as ordinary files.
    const worker = this.#worker ??= this.#start();
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      this.#current.set(id, { type, resolve, reject });
      try {
        worker.postMessage({ id, type, value });
      } catch (error) {
        this.#current.delete(id);
        reject(error);
      }
    });
  }

  #start() {
    const worker = new Worker(new URL('./speech-worker.cjs', import.meta.url), {
      workerData: { root: this.#root },
      execArgv: [],
    });
    worker.on('message', ({ id, value, error }) => {
      const task = this.#current.get(id);
      if (!task) return;
      this.#current.delete(id);
      if (error) task.reject(new Error(error));
      else task.resolve(value);
    });
    const ended = () => {
      if (this.#worker === worker) void this.dispose();
    };
    worker.on('error', ended);
    worker.on('exit', ended);
    return worker;
  }
}
