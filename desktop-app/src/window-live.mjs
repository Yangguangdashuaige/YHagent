import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { cropRect, danmakuEvent } from './live-sources.mjs';

const OCR_INTERVAL_MS = 1100;

export class WindowsOcr {
  #child;
  #pending;

  recognize(png) {
    if (process.platform !== 'win32') return Promise.reject(new Error('窗口识别仅支持 Windows。'));
    if (!Buffer.isBuffer(png) || !png.length || png.length > 8_000_000) return Promise.reject(new Error('截取的窗口画面无效或过大。'));
    if (this.#pending) return Promise.reject(new Error('上一帧仍在识别。'));
    if (!this.#child) this.#start();
    const child = this.#child;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.#shutdown(child, new Error('Windows OCR 响应超时。')), 15_000);
      this.#pending = { resolve, reject, timeout };
      child.stdin.write(png.toString('base64') + '\n', error => { if (error) this.#shutdown(child, error); });
    });
  }

  #start() {
    const script = readFileSync(new URL('./live-ocr.ps1', import.meta.url), 'utf8');
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.#child = child;
    const output = createInterface({ input: child.stdout });
    output.on('line', line => {
      if (this.#child !== child) return;
      let result;
      try { result = JSON.parse(line); } catch { return; }
      if (result.fatal) { this.#shutdown(child, new Error(result.error)); return; }
      const pending = this.#pending;
      this.#pending = undefined;
      clearTimeout(pending?.timeout);
      if (result.error) pending?.reject(new Error(result.error));
      else pending?.resolve(result);
    });
    child.once('error', () => this.#shutdown(child, new Error('无法启动 Windows OCR。')));
    child.stdin.on('error', () => this.#shutdown(child, new Error('Windows OCR 已断开。')));
    child.once('close', () => this.#shutdown(child, new Error('Windows OCR 已退出。')));
  }

  #shutdown(child, error) {
    if (this.#child !== child) return;
    this.#child = undefined;
    const pending = this.#pending;
    this.#pending = undefined;
    clearTimeout(pending?.timeout);
    pending?.reject(error);
    child?.kill();
  }

  stop() { if (this.#child) this.#shutdown(this.#child, new Error('窗口弹幕识别已停止。')); }
}

export function pixelCrop(size, input) {
  const region = cropRect(input);
  const x = Math.floor(size.width * region.x);
  const y = Math.floor(size.height * region.y);
  const right = Math.min(size.width, Math.ceil(size.width * (region.x + region.width)));
  const bottom = Math.min(size.height, Math.ceil(size.height * (region.y + region.height)));
  return { x, y, width: right - x, height: bottom - y };
}

const IGNORE = /^(?:弹幕|评论|互动|直播|消息|聊天|系统|公告|互动消息|观众列表|观众榜|礼物榜|请输入.{0,18}|说点什么.{0,18}|发送.{0,4}|暂无.{0,12})$/u;

export function parseWindowComments(lines) {
  const result = [];
  let pending;
  for (const row of Array.isArray(lines) ? lines.slice(-80) : []) {
    if (typeof row !== 'string') continue;
    const line = row.trim().replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, '$1').replace(/\s+/gu, ' ');
    if (!line || IGNORE.test(line) || /^\d{1,2}:\d{2}$/u.test(line)) continue;
    const found = /^([^：:]{1,38})[：:]\s*(.*)$/u.exec(line);
    if (found) {
      const [, name, text] = found;
      pending = undefined;
      if (IGNORE.test(name.trim()) || !/[\p{L}\p{N}]/u.test(name)) continue;
      if (text) result.push(danmakuEvent(name, text));
      else pending = name;
    } else if (pending) {
      result.push(danmakuEvent(pending, line));
      pending = undefined;
    }
  }
  return result.filter(Boolean);
}

export class OcrChatTracker {
  #previous;
  #seen = new Map();

  update(events, now = Date.now()) {
    for (const [key, time] of this.#seen) if (now - time > 60_000) this.#seen.delete(key);
    const key = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}]/gu, '');
    const current = new Map(events.map(event => [JSON.stringify([key(event.name), key(event.text)]), event]));
    const emitted = [];
    for (const [key, event] of current) {
      if (!this.#previous || this.#previous.has(key)) {
        if (this.#previous && !this.#seen.has(key)) emitted.push(event);
        this.#seen.set(key, now);
      }
    }
    this.#previous = current;
    return emitted;
  }
}

export class WindowOcrLive {
  #capture;
  #status;
  #events;
  #makeOcr;
  #current;

  constructor({ capture, status, events, makeOcr = () => new WindowsOcr() }) {
    this.#capture = capture;
    this.#status = status;
    this.#events = events;
    this.#makeOcr = makeOcr;
  }

  async start(input) {
    if (typeof input?.windowId !== 'string' || !/^window:[^\s]{1,70}$/u.test(input.windowId)) throw new Error('请选择直播软件窗口。');
    const region = cropRect(input.region);
    await this.stop();
    const state = { id: input.windowId, region, ocr: this.#makeOcr(), tracker: new OcrChatTracker() };
    this.#current = state;
    try {
      await this.#tick(state);
    } catch (error) {
      if (this.#current === state) await this.stop();
      throw error;
    }
  }

  async #tick(state) {
    const png = await this.#capture(state.id, state.region);
    if (this.#current !== state) return;
    const { lines, language } = await state.ocr.recognize(png);
    if (this.#current !== state) return;
    if (!state.started || state.failures) {
      state.started = true;
      const hint = /^zh/i.test(language) ? '' : '，当前 OCR 不是中文语言';
      this.#status('live', `正在读取直播窗口${hint}`);
    }
    state.failures = 0;
    for (const event of state.tracker.update(parseWindowComments(lines))) this.#events(event);
    this.#schedule(state);
  }

  #schedule(state) {
    state.timer = setTimeout(() => {
      void this.#tick(state).catch(async error => {
        if (this.#current !== state) return;
        state.failures = (state.failures ?? 0) + 1;
        if (state.failures >= 3) {
          await this.stop();
          this.#status('error', error.message);
        } else {
          state.tracker = new OcrChatTracker();
          this.#status('reconnecting', error.message);
          this.#schedule(state);
        }
      });
    }, OCR_INTERVAL_MS);
  }

  async stop() {
    const state = this.#current;
    this.#current = undefined;
    if (state) {
      clearTimeout(state.timer);
      state.ocr.stop();
    }
  }
}
