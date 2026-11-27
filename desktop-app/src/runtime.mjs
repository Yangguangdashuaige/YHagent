const MAX_MESSAGES = 60;
const MAX_EVENTS = 40;
const TOUCH_WINDOW_MS = 450;

export class PetRuntime {
  #adapter;
  #notify;
  #active;
  #touchTimer;
  #touches = 0;
  #queuedTouches = 0;
  #sequence = 0;
  #messages = [];
  #events = [];
  #history = [];

  constructor(adapter, notify) {
    this.#adapter = adapter;
    this.#notify = notify;
  }

  snapshot() {
    return structuredClone({
      active: Boolean(this.#active),
      messages: this.#messages,
      events: this.#events,
    });
  }

  submit(value, image) {
    const input = typeof value === 'string' ? value.trim().slice(0, 4000) : '';
    const text = input || (image ? '请识别这张截图。' : '');
    if (!text) return;
    this.cancel();
    for (const message of this.#messages) delete message.options;
    this.#start(text, 'user', { image });
  }

  touch() {
    this.#touches++;
    clearTimeout(this.#touchTimer);
    this.#touchTimer = setTimeout(() => {
      const count = this.#touches;
      this.#touches = 0;
      if (this.#active) {
        this.#queuedTouches += count;
        this.#log('queued', `合并了 ${count} 次触碰，等待下轮输入`);
        this.#emit();
        return;
      }
      this.#start(`用户连续触碰桌宠 ${count} 次。请简短回应这个动作。`, 'touch', { count });
    }, TOUCH_WINDOW_MS);
  }

  choose(messageId, option) {
    const message = this.#messages.findLast(item => item.options?.length);
    if (message?.id === messageId && message.options.includes(option)) this.submit(option);
  }

  cancel() {
    if (!this.#active) return;
    const turn = this.#active;
    this.#active = undefined;
    turn.controller.abort();
    turn.reply.status = 'cancelled';
    delete turn.reply.options;
    this.#log('cancelled', `停止回合 #${turn.id}`);
    this.#emit();
  }

  setAdapter(adapter) {
    this.cancel();
    this.#adapter = adapter;
    this.#history = [];
  }

  dispose() {
    clearTimeout(this.#touchTimer);
    this.cancel();
  }

  #start(text, source, { count = 0, image }) {
    const id = ++this.#sequence;
    const input = source === 'user' ? (image ? text + '［已附截图］' : text) : `触碰了小小轩 ${count} 次`;
    const reply = { id, role: 'assistant', text: '', status: 'running' };
    const turn = { id, reply, controller: new AbortController(), receipts: new Map(), presented: false };
    const queuedCount = this.#queuedTouches;
    this.#queuedTouches = 0;
    this.#active = turn;
    this.#messages.push({ id: -id, role: 'user', text: input }, reply);
    this.#messages.splice(0, Math.max(0, this.#messages.length - MAX_MESSAGES));
    this.#log('started', source === 'touch' ? `触碰合并 · ${count} 次` : `用户输入 · 回合 #${id}`);
    this.#emit();
    void this.#run(turn, text, queuedCount, image, source);
  }

  async #run(turn, text, queuedCount, image, source) {
    try {
      const result = await this.#adapter({
        text,
        image,
        source,
        history: this.#history.slice(),
        context: queuedCount ? `上轮期间用户触碰了桌宠 ${queuedCount} 次。` : '',
        signal: turn.controller.signal,
        onText: delta => {
          if (this.#active !== turn || turn.presented) return;
          turn.reply.text += delta;
          this.#emit();
        },
        onTool: call => this.#applyTool(turn, call),
      });
      if (this.#active !== turn) return;
      turn.reply.text ||= result || '这一轮没有收到可展示的内容。';
      turn.reply.status = 'done';
      this.#history.push({ role: 'user', content: text });
      this.#history.push({ role: 'assistant', content: turn.reply.details || turn.reply.text });
      this.#history.splice(0, Math.max(0, this.#history.length - 16));
      this.#log('done', `回合 #${turn.id} 完成`);
    } catch (error) {
      if (this.#active !== turn) return;
      turn.reply.status = 'error';
      turn.reply.error = error instanceof Error ? error.message : '连接失败';
      this.#log('error', `回合 #${turn.id} 失败`);
    }
    if (this.#active === turn) {
      this.#active = undefined;
      this.#emit();
    }
  }

  #applyTool(turn, call) {
    if (this.#active !== turn) return '未执行，回合已经停止。';
    const previous = turn.receipts.get(call.id);
    if (previous) {
      this.#log('duplicate', `复用 ${call.name} 的回执`);
      this.#emit();
      return previous;
    }
    let args;
    try { args = JSON.parse(call.arguments); } catch { args = null; }
    let receipt = '未执行，工具名称或参数无效。';
    if (call.name === 'pet_say' && typeof args?.script === 'string') {
      const text = args.script.replace(/【[^】\n]*】|<[a-z][a-z0-9_, -]*>/gi, '').trim().slice(0, 12000);
      const details = typeof args.details === 'string' ? args.details.trim().slice(0, 16000) : '';
      if (text || details) {
        turn.reply.text = text || details;
        turn.reply.details = text && details !== text ? details : '';
        delete turn.reply.options;
        turn.presented = true;
        receipt = '已开始显示，内容已送达桌宠会话。';
      }
    }
    if (call.name === 'pet_ask' && typeof args?.question === 'string' && Array.isArray(args.options)) {
      const options = [...new Set(args.options.filter(option => typeof option === 'string')
        .map(option => option.trim().slice(0, 80)).filter(Boolean))].slice(0, 3);
      if (args.question.trim() && options.length) {
        turn.reply.text = args.question.trim().slice(0, 300);
        turn.reply.details = '';
        turn.reply.options = options;
        turn.presented = true;
        receipt = '选项已显示，等待用户下一轮选择。';
      }
    }
    turn.receipts.set(call.id, receipt);
    this.#log('tool', `${call.name} · ${receipt}`);
    this.#emit();
    return receipt;
  }

  #emit() {
    this.#notify(this.snapshot());
  }

  #log(kind, text) {
    this.#events.unshift({ kind, text, time: Date.now() });
    this.#events.length = Math.min(this.#events.length, MAX_EVENTS);
  }
}
