export function biliRoomURL(input) {
  const value = typeof input === 'string' ? input.trim() : '';
  const match = /^(?:https:\/\/live\.bilibili\.com\/)?([0-9]{1,19})(?:[/?#].*)?$/i.exec(value);
  if (!match || !/[1-9]/.test(match[1])) throw new Error('请输入 B 站房间号或直播间链接。');
  return `https://live.bilibili.com/${match[1]}`;
}

export function cropRect(input) {
  const { x, y, width, height } = input ?? {};
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < .02 || height < .02 ||
      x + width > 1.000001 || y + height > 1.000001) throw new Error('请先在预览里框选弹幕区域。');
  return { x, y, width, height };
}

export function danmakuEvent(name, text) {
  const value = typeof text === 'string' ? text.trim().slice(0, 300) : '';
  if (!value) return null;
  return { kind: 'danmaku', label: '弹幕', name: typeof name === 'string' ? name.trim().slice(0, 60) || '观众' : '观众',
    text: value, time: Date.now() };
}

export class LiveSourceRouter {
  #factories;
  #status;
  #events;
  #current;

  constructor({ factories, status, events }) {
    this.#factories = factories;
    this.#status = status;
    this.#events = events;
  }

  async start(kind, input) {
    if (!Object.hasOwn(this.#factories, kind)) throw new Error('请选择可用的弹幕来源。');
    await this.stop();
    const entry = { kind, running: true };
    this.#current = entry;
    const current = () => this.#current === entry;
    const status = (phase, message) => {
      if (!current()) return;
      if (phase === 'stopped') entry.running = false;
      if (phase === 'error') this.#current = undefined;
      this.#status(phase, message, kind);
    };
    try {
      this.#status('connecting', '正在启动弹幕来源…', kind);
      entry.source = this.#factories[kind]({ status, events: event => { if (current() && entry.running) this.#events(event, kind); } });
      await entry.source.start(input);
    } catch (error) {
      // Some sources emit stopped during cleanup before surfacing startup errors.
      if (current()) this.#current = undefined;
      await entry.source?.stop().catch(() => {});
      if (!this.#current) this.#status('error', error.message, kind);
      throw error;
    }
  }

  async stop() {
    const prior = this.#current;
    this.#current = undefined;
    if (!prior) return;
    this.#status('stopped', '弹幕连接已停止', prior.kind);
    await prior.source?.stop();
  }
}
