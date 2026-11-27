import { createHash, createHmac, randomUUID } from 'node:crypto';
import { brotliDecompressSync, inflateSync } from 'node:zlib';

const API = 'https://live-open.biliapi.com';
const LIMIT = 2 * 1024 * 1024;
const CHANNELS = {
  LIVE_OPEN_PLATFORM_DM: ['弹幕', 'msg'],
  LIVE_OPEN_PLATFORM_SEND_GIFT: ['礼物', 'gift_name'],
  LIVE_OPEN_PLATFORM_SUPER_CHAT: ['醒目留言', 'message'],
  LIVE_OPEN_PLATFORM_GUARD: ['大航海', 'guard_level'],
  LIVE_OPEN_PLATFORM_LIKE: ['点赞', 'like_count'],
};

export function credentials(input) {
  const appId = Number(input?.appId);
  const fields = ['key', 'secret', 'code'];
  if (!Number.isSafeInteger(appId) || appId <= 0 ||
      fields.some(name => typeof input[name] !== 'string' || !input[name].trim() || input[name].length > 512)) {
    throw new Error('请填写 B 站项目 ID、Access Key、Secret 和主播身份码。');
  }
  return { appId, ...Object.fromEntries(fields.map(name => [name, input[name].trim()])) };
}

export function signedHeaders(body, { key, secret }, timestamp = Date.now(), nonce = randomUUID()) {
  const fields = {
    'x-bili-accesskeyid': key,
    'x-bili-content-md5': createHash('md5').update(body).digest('hex'),
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': nonce,
    'x-bili-signature-version': '1.0',
    'x-bili-timestamp': String(Math.floor(timestamp / 1000)),
  };
  const canonical = Object.keys(fields).sort().map(name => `${name}:${fields[name]}`).join('\n');
  return { ...fields, 'Content-Type': 'application/json', Accept: 'application/json',
    Authorization: createHmac('sha256', secret).update(canonical).digest('hex') };
}

export function packet(op, body = '', version = 1) {
  const content = Buffer.from(body);
  const data = Buffer.alloc(16 + content.length);
  data.writeUInt32BE(data.length, 0);
  data.writeUInt16BE(16, 4);
  data.writeUInt16BE(version, 6);
  data.writeUInt32BE(op, 8);
  data.writeUInt32BE(1, 12);
  content.copy(data, 16);
  return data;
}

export function* packets(input, depth = 0) {
  const bytes = Buffer.from(input);
  if (bytes.length > LIMIT || depth >= 3) throw new Error('直播消息超出大小限制。');
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 16 > bytes.length) throw new Error('直播消息头不完整。');
    const length = bytes.readUInt32BE(offset);
    const header = bytes.readUInt16BE(offset + 4);
    const version = bytes.readUInt16BE(offset + 6);
    const op = bytes.readUInt32BE(offset + 8);
    if (header < 16 || length < header || offset + length > bytes.length) throw new Error('直播消息长度无效。');
    const body = bytes.subarray(offset + header, offset + length);
    if (version === 2 || version === 3) {
      const decode = version === 2 ? inflateSync : brotliDecompressSync;
      yield* packets(decode(body, { maxOutputLength: LIMIT }), depth + 1);
    } else {
      yield { op, body };
    }
    offset += length;
  }
}

export function liveEvent(message) {
  const entry = CHANNELS[message?.cmd];
  if (!entry || !message.data) return null;
  const [label, field] = entry;
  const value = message.data[field];
  return {
    kind: message.cmd,
    label,
    name: typeof message.data.uname === 'string' ? message.data.uname.slice(0, 60) : '观众',
    text: (typeof value === 'string' || typeof value === 'number') ? String(value).slice(0, 300) : '',
    time: Date.now(),
  };
}

function validSocket(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && !url.username && !url.password &&
      /(^|\.)(bilibili\.com|biliapi\.(net|com))$/i.test(url.hostname);
  } catch { return false; }
}

export class BilibiliLive {
  #fetch;
  #socketFactory;
  #status;
  #events;
  #session;

  constructor({ status, events, request = fetch, socket = url => new WebSocket(url) }) {
    this.#status = status;
    this.#events = events;
    this.#fetch = request;
    this.#socketFactory = socket;
  }

  async start(input) {
    const params = credentials(input);
    if (this.#session) await this.stop();
    const session = { params, controller: new AbortController(), attempt: 0, index: 0 };
    this.#session = session;
    this.#status('connecting', '正在连接 B 站开放平台');
    try {
      const data = await this.#post('start', { code: params.code, app_id: params.appId }, session, session.controller.signal);
      session.gameId = data.game_info?.game_id;
      session.links = Array.isArray(data.websocket_info?.wss_link) ? data.websocket_info.wss_link.filter(validSocket) : [];
      session.auth = data.websocket_info?.auth_body;
      session.room = data.anchor_info?.room_id;
      if (!session.gameId || !session.links.length || typeof session.auth !== 'string' || !session.auth) {
        throw new Error('开放平台未返回完整的直播场次或长连信息。');
      }
      this.#connect(session);
      session.heartbeat = setInterval(() => { void this.#heartbeat(session); }, 20_000);
    } catch (error) {
      const owned = this.#session === session;
      if (owned) {
        await this.stop().catch(() => {});
        this.#status('error', error.message);
        throw error;
      }
    }
  }

  async stop() {
    const session = this.#session;
    this.#session = undefined;
    if (!session) return;
    session.controller.abort();
    clearInterval(session.heartbeat);
    clearInterval(session.socketHeartbeat);
    clearTimeout(session.reconnect);
    clearTimeout(session.authTimeout);
    session.ws?.close();
    try {
      if (session.gameId) await this.#post('end', { game_id: session.gameId, app_id: session.params.appId }, session);
    } finally {
      this.#status('stopped', '直播连接已停止');
    }
  }

  async #post(operation, value, session, signal) {
    const body = JSON.stringify(value);
    const timeout = AbortSignal.timeout(6000);
    const response = await this.#fetch(`${API}/v2/app/${operation}`, {
      method: 'POST', headers: signedHeaders(body, session.params), body, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`B 站开放平台 HTTP ${response.status}`);
    const json = await response.json();
    if (json.code !== 0) throw new Error(`B 站开放平台拒绝了请求（${json.code}）。`);
    return json.data ?? {};
  }

  async #heartbeat(session) {
    try {
      await this.#post('heartbeat', { game_id: session.gameId }, session, session.controller.signal);
      session.failures = 0;
    } catch {
      if (this.#session !== session) return;
      session.failures = (session.failures ?? 0) + 1;
      if (session.failures < 3) return;
      await this.stop().catch(() => {});
      this.#status('error', '直播场次心跳已失效，请重新连接。');
    }
  }

  #connect(session) {
    const ws = this.#socketFactory(session.links[session.index++ % session.links.length]);
    session.ws = ws;
    ws.binaryType = 'arraybuffer';
    const current = () => this.#session === session && session.ws === ws;
    const heartbeat = () => {
      if (current() && ws.readyState === 1) ws.send(packet(2));
    };
    session.authTimeout = setTimeout(() => ws.close(), 10_000);
    ws.addEventListener('open', () => {
      if (current()) ws.send(packet(7, session.auth));
    });
    ws.addEventListener('message', ({ data }) => {
      if (!current()) return;
      try {
        for (const { op, body } of packets(data)) {
          if (op === 8) {
            if (JSON.parse(body.toString()).code !== 0) { ws.close(); return; }
            clearTimeout(session.authTimeout);
            clearInterval(session.socketHeartbeat);
            session.attempt = 0;
            this.#status('live', session.room ? `直播间 ${session.room} 已连接` : '直播已连接');
            heartbeat();
            session.socketHeartbeat = setInterval(heartbeat, 20_000);
          } else if (op === 5) {
            const message = JSON.parse(body.toString());
            if (message.cmd === 'LIVE_OPEN_PLATFORM_GAME_END') {
              void this.stop().catch(() => {});
              return;
            }
            const event = liveEvent(message);
            if (event) this.#events(event);
          }
        }
      } catch { ws.close(); }
    });
    ws.addEventListener('error', () => { if (current()) ws.close(); });
    ws.addEventListener('close', () => {
      if (!current()) return;
      if (session.ws === ws) session.ws = undefined;
      clearTimeout(session.authTimeout);
      clearInterval(session.socketHeartbeat);
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(6, session.attempt++));
      this.#status('reconnecting', '直播长连已断开，正在重连');
      session.reconnect = setTimeout(() => {
        if (this.#session === session) this.#connect(session);
      }, wait);
    });
  }
}
