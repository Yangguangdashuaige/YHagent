import { createHash } from 'node:crypto';
import { packet, packets } from './bilibili.mjs';
import { webLiveEvent } from './bilibili-web.mjs';
import { biliRoomURL } from './live-sources.mjs';

const LIVE = 'https://live.bilibili.com';
const API = 'https://api.bilibili.com';
const ROOM_API = 'https://api.live.bilibili.com';
const LOGIN_HINT = '请在「登录 B 站」窗口正常登录，再连接弹幕。';
export const BILI_WEB_PARTITION = 'persist:yhagent-bili-web';
// Bilibili's WBI key permutation. Protocol reference: Pal-AI-Lab/Cortico,
// src/worlds/bilibili/client.ts (web room bootstrap).
const WBI_ORDER = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
];
const positiveInt = n => Number.isSafeInteger(Number(n)) && Number(n) > 0 ? Number(n) : 0;
const deviceId = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,100}$/.test(value) ? value : '';

class RoomError extends Error {
  constructor(message, retry = false) {
    super(message);
    this.retry = retry;
  }
}

export function signRoomQuery(params, keys, now = Date.now()) {
  const key = url => /\/([a-f0-9]{32})\.[a-z0-9]+(?:\?.*)?$/i.exec(url ?? '')?.[1] ?? '';
  const img = key(keys?.img_url);
  const sub = key(keys?.sub_url);
  if (!img || !sub) throw new RoomError(`B 站未返回网页签名信息。${LOGIN_HINT}`);
  const seed = img + sub;
  const mixin = WBI_ORDER.map(index => seed[index]).join('');
  const entries = { ...params, wts: Math.floor(now / 1000) };
  const query = Object.keys(entries).sort().map(name =>
    `${encodeURIComponent(name)}=${encodeURIComponent(String(entries[name]).replace(/[!'()*]/g, ''))}`).join('&');
  return `${query}&w_rid=${createHash('md5').update(query + mixin).digest('hex')}`;
}

function socketURL(entry) {
  const host = entry?.host;
  if (typeof host !== 'string' || !/^(?:[a-z0-9-]+\.)+(?:bilibili\.com|biliapi\.(?:net|com))$/i.test(host)) return null;
  const port = positiveInt(entry.wss_port ?? 443);
  if (!port || port > 65535) return null;
  return new URL(`wss://${host}:${port}/sub`).href;
}

export function roomWebSocket(url) {
  return new WebSocket(url, { headers: { Origin: LIVE } });
}

export function biliWebSession(session) {
  const url = `${API}/`;
  return {
    request: (target, init) => session.fetch(target, init),
    device: {
      get: async () => (await session.cookies.get({ url, name: 'buvid3' }))[0]?.value,
      set: value => session.cookies.set({ url, domain: '.bilibili.com', path: '/', name: 'buvid3', value, secure: true }),
    },
  };
}

export class BilibiliDirectLive {
  #active;
  #request;
  #device;
  #socket;
  #status;
  #events;
  #timing;

  constructor({ status, events, request = fetch, device, socket = roomWebSocket, timing = {} }) {
    this.#request = request;
    this.#device = device;
    this.#socket = socket;
    this.#status = status;
    this.#events = events;
    this.#timing = { http: 15_000, auth: 12_000, beat: 25_000, backoff: 2000, ...timing };
  }

  async start(input) {
    const room = positiveInt(new URL(biliRoomURL(input?.room)).pathname.slice(1));
    if (!room) throw new Error('B 站房间号超出有效范围。');
    await this.stop();
    const active = { room, controller: new AbortController(), attempt: 0 };
    this.#active = active;
    this.#status('connecting', `正在连接 B 站直播间 ${room}…`);
    void this.#connect(active);
  }

  async stop() {
    const active = this.#active;
    if (!active) return;
    this.#dispose(active);
    this.#status('stopped', '弹幕连接已停止');
  }

  #dispose(active) {
    this.#active = undefined;
    active.controller.abort();
    clearTimeout(active.retry);
    active.drop?.();
  }

  async #json(url, step, signal, accepted = [0]) {
    let response;
    try {
      response = await this.#request(url, { signal, credentials: 'include', redirect: 'error',
        headers: { Accept: 'application/json', Referer: `${LIVE}/`, Origin: LIVE } });
    } catch {
      throw new RoomError(`B 站${step}网络连接失败`, true);
    }
    if ([401, 403, 412, 429].includes(response.status)) {
      throw new RoomError(`B 站限制了${step}请求（HTTP ${response.status}）。请稍后重试，或先登录 B 站。`);
    }
    if (!response.ok) throw new RoomError(`B 站${step}请求失败（HTTP ${response.status}）`, response.status >= 500);
    let payload;
    try { payload = await response.json(); } catch { throw new RoomError(`B 站${step}返回的不是有效 JSON。`, true); }
    if (!accepted.includes(payload?.code)) {
      const code = typeof payload?.code === 'number' ? payload.code : '未知';
      const hint = [-101, -111, -400, -403, -412, -352].includes(code) ? LOGIN_HINT : '请核对房间号或稍后重试。';
      throw new RoomError(`B 站${step}未通过（${code}）。${hint}`);
    }
    return payload.data;
  }

  async #bootstrap(active) {
    const signal = AbortSignal.any([active.controller.signal, AbortSignal.timeout(this.#timing.http)]);
    let buvid = deviceId(await this.#device?.get());
    if (!buvid) {
      const value = await this.#json(`${API}/x/frontend/finger/spi`, '设备信息', signal);
      buvid = deviceId(value?.b_3);
      if (!buvid) throw new RoomError('B 站未返回网页设备信息。');
      signal.throwIfAborted();
      await this.#device?.set(buvid);
    }
    const [nav, room] = await Promise.all([
      this.#json(`${API}/x/web-interface/nav`, '网页登录状态', signal, [0, -101]),
      this.#json(`${ROOM_API}/room/v1/Room/get_info?room_id=${active.room}`, '直播间信息', signal),
    ]);
    const roomId = positiveInt(room?.room_id);
    if (!roomId) throw new RoomError('B 站未返回有效房间号。');
    const uid = nav?.isLogin === false ? 0 : positiveInt(nav?.mid);
    const query = signRoomQuery({ id: roomId, type: 0 }, nav?.wbi_img);
    const config = await this.#json(`${ROOM_API}/xlive/web-room/v1/index/getDanmuInfo?${query}`, '弹幕服务器', signal);
    const urls = [...new Set((Array.isArray(config?.host_list) ? config.host_list : []).map(socketURL).filter(Boolean))];
    if (!urls.length || typeof config?.token !== 'string' || !config.token || config.token.length > 4096) {
      throw new RoomError(`B 站未返回可用的弹幕服务器或令牌。${LOGIN_HINT}`);
    }
    return { urls, roomId, uid, live: room.live_status === 1,
      auth: JSON.stringify({ uid, roomid: roomId, protover: 3, platform: 'web', type: 2, buvid, key: config.token }) };
  }

  async #connect(active) {
    try {
      const plan = await this.#bootstrap(active);
      if (this.#active !== active) return;
      this.#listen(active, plan, active.attempt % plan.urls.length);
    } catch (error) {
      if (this.#active !== active) return;
      if (error instanceof RoomError && !error.retry) this.#fail(active, error.message);
      else this.#retry(active, error instanceof RoomError ? error.message : '网页弹幕连接暂不可用');
    }
  }

  #fail(active, message) {
    if (this.#active !== active) return;
    this.#dispose(active);
    this.#status('error', message);
  }

  #retry(active, reason) {
    if (this.#active !== active) return;
    const delay = Math.min(30_000, this.#timing.backoff * 2 ** Math.min(5, active.attempt++));
    this.#status('reconnecting', `${reason}，${Math.ceil(delay / 1000)} 秒后重连。`);
    active.retry = setTimeout(() => { if (this.#active === active) void this.#connect(active); }, delay);
  }

  #listen(active, plan, index) {
    const ws = this.#socket(plan.urls[index]);
    ws.binaryType = 'arraybuffer';
    let ready = false;
    let beat;
    let lastAck = 0;
    let authTimer;
    const current = () => this.#active === active && active.drop === drop;
    const drop = () => {
      active.drop = undefined;
      clearTimeout(authTimer);
      clearInterval(beat);
      if (ws.readyState < 2) ws.close();
    };
    const retry = reason => { if (current()) { drop(); this.#retry(active, reason); } };
    const send = (op, body) => {
      try { ws.send(packet(op, body)); } catch { retry('B 站弹幕连接发送失败'); }
    };
    active.drop = drop;
    authTimer = setTimeout(() => retry('B 站弹幕握手超时'), this.#timing.auth);
    ws.addEventListener('open', () => { if (current()) send(7, plan.auth); });
    ws.addEventListener('close', () => retry('B 站弹幕连接已断开'));
    ws.addEventListener('error', () => retry('B 站弹幕连接暂不可用'));
    ws.addEventListener('message', ({ data }) => {
      if (!current()) return;
      try {
        for (const { op, body } of packets(data)) {
          if (!current()) return;
          if (op === 8 && !ready) {
            if (JSON.parse(body.toString()).code !== 0) {
              this.#fail(active, `B 站弹幕服务器拒绝了连接。${LOGIN_HINT}`);
              return;
            }
            clearTimeout(authTimer);
            ready = true;
            lastAck = Date.now();
            active.attempt = 0;
            this.#status('live', `房间 ${plan.roomId} 已连接${plan.uid ? '' : '（未登录）'}${plan.live ? '' : ' · 房间未开播'}，等待新弹幕。`);
            beat = setInterval(() => {
              if (Date.now() - lastAck >= 3 * this.#timing.beat) retry('B 站弹幕心跳超时');
              else if (current()) send(2);
            }, this.#timing.beat);
            send(2);
          } else if (op === 3 && ready) {
            lastAck = Date.now();
          } else if (op === 5) {
            const message = JSON.parse(body.toString());
            if (/^LOG_IN_NOTICE(?::|$)/.test(message?.cmd)) {
              this.#fail(active, `B 站要求登录后接收弹幕。${LOGIN_HINT}`);
              return;
            }
            if (!ready) continue;
            const event = webLiveEvent(message);
            if (event) this.#events(event);
          }
        }
      } catch { if (current() && !ready) retry('B 站弹幕握手响应异常'); }
    });
  }
}
