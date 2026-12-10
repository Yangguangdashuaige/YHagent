import { projectReply, replyIncludesSummary } from './reply.mjs';
import { petPositionCommand } from './pet-station.mjs';
import { TurnTiming } from './telemetry.mjs';
import { LiveDanmakuBuffer, LIVE_TURN_GAP_MS, LIVE_WINDOW_MS, liveTurnText } from './live-danmaku.mjs';

const MAX_MESSAGES = 60;
const MAX_EVENTS = 40;
const TOUCH_SETTLE_MS = 2500;
const TOUCH_WAKE_DELAY_MS = 2500;

export class PetRuntime {
  #adapter;
  #notify;
  #active;
  #touchTimer;
  #touchWakeTimer;
  #gesture;
  #queuedTouches = { tap: 0, drag: 0 };
  #readScreen;
  #motion;
  #liveBuffer = new LiveDanmakuBuffer();
  #liveWindowMs;
  #liveTimer;
  #liveReady = false;
  #voicePriority = false;
  #nextLiveAt = 0;
  #liveHistory = [];
  #sequence = 0;
  #messages = [];
  #events = [];
  #history = [];
  #timings = new Map();

  constructor(adapter, notify, saved = {}, options = {}) {
    this.#adapter = adapter;
    this.#notify = notify;
    this.#readScreen = options.readScreen;
    this.#motion = options.motion;
    this.#liveWindowMs = options.liveWindowMs ?? LIVE_WINDOW_MS;
    this.#messages = restoredRows(saved.messages, row => {
      if (!Number.isSafeInteger(row.id) || !['user', 'assistant'].includes(row.role) || typeof row.text !== 'string') return null;
      const result = { id: row.id, role: row.role, text: row.text.slice(0, 16000) };
      if (row.role === 'assistant') {
        if (row.source === 'live') result.source = 'live';
        result.status = ['done', 'error'].includes(row.status) ? row.status : 'cancelled';
        if (typeof row.details === 'string') result.details = row.details.slice(0, 16000);
        if (row.status === 'error' && typeof row.error === 'string') result.error = row.error.slice(0, 300);
        if (result.status === 'done' && Array.isArray(row.options)) {
          result.options = row.options.filter(option => typeof option === 'string').slice(0, 4).map(option => option.slice(0, 80));
        }
        Object.assign(result, replyMetadata(row));
      }
      return result;
    }, MAX_MESSAGES);
    this.#sequence = Math.max(0, ...this.#messages.map(row => Math.abs(row.id)));
    this.#events = restoredRows(saved.events, event => {
      if (typeof event.text !== 'string' || typeof event.kind !== 'string' ||
          !Number.isFinite(event.time) || event.time < 0 || event.time > Date.now() + 60_000) return null;
      return { time: event.time, text: event.text.slice(0, 300), kind: event.kind.slice(0, 20) };
    }, MAX_EVENTS, true);
    this.#history = restoredRows(saved.history, item =>
      ['user', 'assistant'].includes(item.role) && typeof item.content === 'string' ?
        { role: item.role, content: item.content.slice(0, 16000) } : null, 16);
  }

  snapshot() {
    return structuredClone({
      active: Boolean(this.#active),
      messages: this.#messages,
      events: this.#events,
    });
  }

  archive() {
    const { messages, events } = this.snapshot();
    return { messages, events, history: this.#history };
  }

  markFeedback(id, rating) {
    const message = this.#messages.find(row => row.id === id && row.status === 'done');
    if (!message) return;
    message.rating = rating;
    this.#emit();
  }

  noteVoice(stage, elapsed) {
    this.#log('voice', `${stage} · ${elapsed} ms`);
    this.#emit();
  }

  submit(value, image, { spoken = false, timing } = {}) {
    const input = typeof value === 'string' ? value.trim().slice(0, 4000) : '';
    const text = input || (image ? '请识别这张截图。' : '');
    if (!text) return;
    this.cancel();
    for (const message of this.#messages) delete message.options;
    this.#start(text, 'user', { image, spoken, timing });
  }

  markRendered(id) {
    if (Number.isSafeInteger(id)) this.#timings.get(id)?.mark('first_render');
  }

  touch(kind = 'tap') {
    if (kind !== 'tap' && kind !== 'drag') return;
    if (this.#gesture && this.#gesture.kind !== kind) this.#settleGesture();
    this.#gesture ??= { kind, count: 0, canWake: false };
    this.#gesture.count++;
    if (kind === 'tap' && !this.#active) this.#gesture.canWake = true;
    clearTimeout(this.#touchTimer);
    this.#touchTimer = setTimeout(() => this.#settleGesture(), TOUCH_SETTLE_MS);
  }

  #takeGesture() {
    clearTimeout(this.#touchTimer);
    this.#touchTimer = undefined;
    const gesture = this.#gesture;
    this.#gesture = undefined;
    return gesture;
  }

  #drainTouches() {
    clearTimeout(this.#touchWakeTimer);
    this.#touchWakeTimer = undefined;
    const gesture = this.#takeGesture();
    if (gesture) this.#queuedTouches[gesture.kind] += gesture.count;
    const touches = this.#queuedTouches;
    this.#queuedTouches = { tap: 0, drag: 0 };
    return touches;
  }

  #settleGesture() {
    const gesture = this.#takeGesture();
    if (!gesture) return;
    this.#queuedTouches[gesture.kind] += gesture.count;
    if (gesture.canWake && !this.#active && !this.#touchWakeTimer) {
      this.#touchWakeTimer = setTimeout(() => this.#wakeFromTouch(), TOUCH_WAKE_DELAY_MS);
      return;
    }
    this.#log('queued', `互动待投递 · ${describeTouches({ [gesture.kind]: gesture.count })}`);
    this.#emit();
  }

  #wakeFromTouch() {
    this.#touchWakeTimer = undefined;
    if (this.#active) return;
    const interactions = this.#drainTouches();
    this.#start(`用户和桌宠互动：${describeTouches(interactions)}。请简短回应这些动作。`, 'touch', { interactions });
  }

  observeLive(event) {
    const now = Date.now();
    if (!this.#liveBuffer.offer(event, now) || this.#liveTimer !== undefined || this.#liveReady) return;
    this.#liveTimer = setTimeout(() => {
      this.#liveTimer = undefined;
      this.#liveReady = true;
      this.#flushLive();
    }, Math.max(this.#liveWindowMs, this.#nextLiveAt - now));
  }

  setVoicePriority(active) {
    if (this.#voicePriority === active) return;
    this.#voicePriority = active;
    // A voice submission and the release can occur in the same event handler.
    if (!active && this.#liveReady) queueMicrotask(() => this.#flushLive());
  }

  #flushLive() {
    if (this.#active || this.#voicePriority || !this.#liveReady) return;
    this.#liveReady = false;
    const now = Date.now();
    const { chosen, candidates } = this.#liveBuffer.take(now);
    if (!chosen.length) return;
    this.#nextLiveAt = now + LIVE_TURN_GAP_MS;
    const { text, displayText } = liveTurnText(chosen);
    this.#log('live', `弹幕聚合 · ${candidates} 条候选，选取 ${chosen.length} 条`);
    this.#start(text, 'live', { displayText });
  }

  stopLive() {
    clearTimeout(this.#liveTimer);
    this.#liveTimer = undefined;
    this.#liveReady = false;
    this.#nextLiveAt = 0;
    this.#liveBuffer.clear();
    this.#liveHistory = [];
    if (this.#active?.source === 'live') this.cancel();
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
    if (this.#liveReady) queueMicrotask(() => this.#flushLive());
  }

  setAdapter(adapter, { clearConversation = false } = {}) {
    this.stopLive();
    this.cancel();
    this.#adapter = adapter;
    this.#history = [];
    if (clearConversation) {
      this.#messages = [];
      this.#events = [];
      this.#drainTouches();
    }
  }

  dispose() {
    this.#drainTouches();
    this.stopLive();
    this.cancel();
  }

  #start(text, source, { interactions, image, displayText, spoken = false, timing = new TurnTiming() }) {
    const id = ++this.#sequence;
    const input = displayText ?? (source === 'touch' ? describeTouches(interactions) : (image ? text + '［已附截图］' : text));
    const reply = { id, role: 'assistant', text: '', status: 'running', ...(source === 'live' ? { source } : {}) };
    const turn = { id, source, reply, timing, controller: new AbortController(), receipts: new Map(), presented: false, raw: '', screenUsed: false };
    this.#timings.set(id, timing);
    if (this.#timings.size > MAX_MESSAGES) this.#timings.delete(this.#timings.keys().next().value);
    const touchContext = source === 'live' ? '' : describeTouches(this.#drainTouches());
    const context = touchContext ? `本轮前的互动：${touchContext}。` : '';
    this.#active = turn;
    this.#messages.push({ id: -id, role: 'user', text: input }, reply);
    this.#messages.splice(0, Math.max(0, this.#messages.length - MAX_MESSAGES));
    const label = source === 'live' ? '直播互动' : '用户输入';
    this.#log('started', source === 'touch' ? `互动合并 · ${input}` : `${label} · 回合 #${id}`);
    this.#emit();
    void this.#run(turn, text, context, image, source, spoken, interactions);
  }

  async #run(turn, text, context, image, source, spoken, interactions) {
    const history = source === 'live' ? this.#liveHistory : this.#history;
    try {
      const position = source === 'user' && !image && this.#motion ? petPositionCommand(text) : null;
      const result = position ? motionReply(await this.#motion(position)) : await this.#adapter({
        text,
        image,
        source,
        spoken,
        timing: turn.timing,
        interactions,
        history: history.slice(),
        context,
        signal: turn.controller.signal,
        onText: delta => {
          if (this.#active !== turn || turn.presented) return;
          turn.raw += delta;
          Object.assign(turn.reply, projectReply(turn.raw));
          this.#emit();
        },
        onReset: () => {
          if (this.#active !== turn || turn.presented || !turn.raw) return;
          turn.raw = '';
          Object.assign(turn.reply, { text: '', details: '' });
          this.#emit();
        },
        onTool: call => this.#applyTool(turn, call),
        onMetadata: metadata => {
          if (this.#active !== turn) return;
          Object.assign(turn.reply, replyMetadata(metadata));
          this.#emit();
        },
      });
      if (this.#active !== turn) return;
      if (!turn.presented) Object.assign(turn.reply, projectReply(turn.raw || result || '这条没收到，重说一遍？', true));
      turn.reply.status = 'done';
      history.push({ role: 'user', content: text });
      const { text: summary, details } = turn.reply;
      const complete = !details ? summary : replyIncludesSummary(summary, details) ? details : summary + '\n' + details;
      history.push({ role: 'assistant', content: complete });
      history.splice(0, Math.max(0, history.length - 16));
      const usage = turn.reply.usage?.total ? ` · ${turn.reply.usage.total} token` : '';
      const trace = turn.reply.traceId ? ` · ${turn.reply.traceId}` : '';
      this.#log('done', `回合 #${turn.id} 完成${usage}${trace}`);
    } catch (error) {
      if (this.#active !== turn) return;
      turn.reply.status = 'error';
      turn.reply.error = error instanceof Error ? error.message : '连接失败';
      this.#log('error', `回合 #${turn.id} 失败`);
    }
    if (this.#active === turn) {
      this.#active = undefined;
      this.#emit();
      this.#flushLive();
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
    if (call.name === 'pet_read_screen') {
      const attempt = this.#captureForTurn(turn);
      turn.receipts.set(call.id, attempt);
      return attempt;
    }
    let args;
    try { args = JSON.parse(call.arguments); } catch { args = null; }
    let receipt = '未执行，工具名称或参数无效。';
    if (args && turn.source === 'user' && (call.name === 'pet_act' || call.name === 'pet_move_to')) {
      const action = call.name === 'pet_act' ? { type: 'act', actions: args.actions } :
        { type: args.stay === true ? 'stay' : 'move', to: args.to, mode: args.mode };
      const result = this.#motion?.(action);
      if (result?.then) {
        const pending = result.then(value => this.#toolReceipt(turn, call, motionReply(value)));
        turn.receipts.set(call.id, pending);
        return pending;
      }
      receipt = motionReply(result);
    }
    if (call.name === 'pet_say' && typeof args?.script === 'string') {
      const text = args.script.replace(/【[^】\n]*】|<[a-z][a-z0-9_, -]*>/gi, '').trim().slice(0, 12000);
      const details = typeof args.details === 'string' ? args.details.trim().slice(0, 16000) : '';
      if (text || details) {
        if (text && details && text !== details) Object.assign(turn.reply, { text, details });
        else Object.assign(turn.reply, projectReply(text || details, true));
        delete turn.reply.options;
        turn.presented = true;
        receipt = '已开始显示，内容已送达桌宠会话。';
      }
    }
    if (turn.source !== 'live' && call.name === 'pet_ask' && typeof args?.question === 'string' && Array.isArray(args.options)) {
      const options = [...new Set(args.options.filter(option => typeof option === 'string')
        .map(option => option.trim().slice(0, 80)).filter(Boolean))].slice(0, 4);
      if (args.question.trim() && options.length) {
        turn.reply.text = args.question.trim().slice(0, 300);
        turn.reply.details = '';
        turn.reply.options = options;
        turn.presented = true;
        receipt = '选项已显示，等待用户下一轮选择。';
      }
    }
    return this.#toolReceipt(turn, call, receipt);
  }

  #toolReceipt(turn, call, receipt) {
    turn.receipts.set(call.id, receipt);
    if (this.#active === turn) {
      this.#log('tool', `${call.name} · ${receipt}`);
      this.#emit();
    }
    return receipt;
  }

  async #captureForTurn(turn) {
    if (!this.#readScreen || turn.source !== 'user' || turn.screenUsed) return '未读取屏幕。';
    turn.screenUsed = true;
    try {
      const image = await this.#readScreen(turn.controller.signal);
      if (this.#active !== turn || !image) return '未读取屏幕。';
      this.#log('tool', '已读取一次当前屏幕');
      this.#emit();
      return { image };
    } catch (error) {
      if (this.#active !== turn) return '已停止读取屏幕。';
      return error instanceof Error ? error.message : '读取屏幕失败。';
    }
  }

  #emit() {
    this.#notify(this.snapshot());
  }

  #log(kind, text) {
    this.#events.unshift({ kind, text, time: Date.now() });
    this.#events.length = Math.min(this.#events.length, MAX_EVENTS);
  }
}

function describeTouches({ tap, drag }) {
  return [tap ? `触碰了小小轩 ${tap} 次` : '', drag ? `拖动了小小轩 ${drag} 次` : ''].filter(Boolean).join('、');
}

function motionReply(result) {
  return result?.message || (result === true || result?.ok ? '桌宠已接到动作指令。' : '桌宠现在无法执行这个动作。');
}

function replyMetadata(row) {
  const result = {};
  if (typeof row.traceId === 'string' && /^[a-z0-9_-]{8,80}$/i.test(row.traceId)) result.traceId = row.traceId;
  if (typeof row.sessionId === 'string' && /^sess_[a-f0-9]{32}$/.test(row.sessionId)) result.sessionId = row.sessionId;
  if (row.usage && ['prompt', 'completion', 'total'].every(field => Number.isSafeInteger(row.usage[field]) && row.usage[field] >= 0)) {
    result.usage = { prompt: row.usage.prompt, completion: row.usage.completion, total: row.usage.total };
  }
  if (Array.isArray(row.sources)) result.sources = row.sources.slice(0, 8).filter(source => typeof source?.title === 'string').map(source => ({
    title: source.title.slice(0, 240), url: typeof source.url === 'string' ? source.url.slice(0, 2000) : '',
    updated_at: typeof source.updated_at === 'string' ? source.updated_at.slice(0, 30) : '',
    source: typeof source.source === 'string' ? source.source.slice(0, 240) : '',
    season: typeof source.season === 'string' ? source.season.slice(0, 12) : '',
    stale: source.stale === true,
  }));
  if (row.rating === 1 || row.rating === -1) result.rating = row.rating;
  return result;
}

function restoredRows(value, convert, limit, newestFirst = false) {
  if (!Array.isArray(value)) return [];
  return (newestFirst ? value.slice(0, limit) : value.slice(-limit))
    .filter(row => row && typeof row === 'object').map(convert).filter(Boolean);
}
