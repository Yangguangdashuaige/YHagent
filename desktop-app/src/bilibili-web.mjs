import { packets } from './bilibili.mjs';
import { biliRoomURL, danmakuEvent } from './live-sources.mjs';
import { WEB_PANEL_READER } from './bilibili-web-panel.mjs';

const WEB_PANEL_INTERVAL_MS = 750;
const CROSS_SOURCE_DUPLICATE_MS = 4_000;

export function isBilibiliWebURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && /(^|\.)bilibili\.com$/i.test(url.hostname);
  } catch { return false; }
}

function chatSocket(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'wss:' && !url.username && !url.password && /^\/sub\/?$/.test(url.pathname) &&
      /(^|\.)(bilibili\.com|biliapi\.(net|com))$/i.test(url.hostname);
  } catch { return false; }
}

export function webLiveEvent(message) {
  const cmd = typeof message?.cmd === 'string' ? message.cmd.split(':', 1)[0] : '';
  if (cmd === 'DANMU_MSG') return danmakuEvent(message.info?.[2]?.[1], message.info?.[1]);
  const data = message?.data;
  if (!data || typeof data !== 'object') return null;
  const fields = {
    SEND_GIFT: ['礼物', data.giftName],
    SUPER_CHAT_MESSAGE: ['醒目留言', data.message],
    GUARD_BUY: ['大航海', data.gift_name ?? data.role_name],
    LIKE_INFO_V3_CLICK: ['点赞', data.like_text],
  };
  if (!Object.hasOwn(fields, cmd)) return null;
  const [label, text] = fields[cmd];
  const name = data.uname ?? data.username ?? data.user_info?.uname;
  const event = danmakuEvent(name, typeof text === 'string' && text ? text : label);
  return event && { ...event, kind: cmd, label };
}

// Observe only incoming packets on chat sockets opened by the real webpage.
// The browser owns authentication, its cookies, and reconnects.
export class BilibiliWebLive {
  #createWindow;
  #status;
  #events;
  #session;

  constructor({ createWindow, status, events }) {
    this.#createWindow = createWindow;
    this.#status = status;
    this.#events = events;
  }

  async start(input) {
    const url = biliRoomURL(input?.room);
    await this.stop();
    const window = this.#createWindow();
    const contents = window.webContents;
    const debug = contents.debugger;
    const session = { window, debug, sockets: new Set(), connected: new Set(), recent: new Map() };
    this.#session = session;
    const current = () => this.#session === session;
    const update = (phase, message) => {
      if (!current() || (phase === session.phase && message === session.message)) return;
      Object.assign(session, { phase, message });
      this.#status(phase, message);
    };
    const end = error => {
      if (!current()) return;
      this.#dispose(session);
      this.#status(error ? 'error' : 'stopped', error || '网页弹幕窗口已关闭');
    };
    window.once('closed', () => end());
    debug?.on('detach', () => {
      session.sockets.clear();
      session.connected.clear();
      if (!session.panelReady) update('connecting', '网页已打开，正在寻找聊天栏…');
    });
    debug?.on('message', (_event, method, args, target) => {
      if (!current()) return;
      const id = `${target || 'page'}:${args.requestId}`;
      if (method === 'Target.attachedToTarget' && args.sessionId) {
        void debug.sendCommand('Network.enable', {}, args.sessionId).catch(() => {}).finally(() => {
          if (current()) return debug.sendCommand('Runtime.runIfWaitingForDebugger', {}, args.sessionId).catch(() => {});
        });
      } else if (method === 'Target.detachedFromTarget' && args.sessionId) {
        for (const socket of session.sockets) {
          if (socket.startsWith(`${args.sessionId}:`)) {
            session.sockets.delete(socket);
            session.connected.delete(socket);
          }
        }
      } else if (method === 'Network.webSocketCreated' && chatSocket(args.url)) {
        session.sockets.add(id);
      } else if (method === 'Network.webSocketClosed' && session.sockets.delete(id)) {
        if (session.connected.delete(id) && !session.connected.size && !session.panelReady) {
          update('reconnecting', '网页弹幕长连已断开，等待网页重连');
        }
      } else if (method === 'Network.webSocketFrameReceived' && session.sockets.has(id)) {
        const frame = args.response;
        if (frame?.opcode !== 2 || typeof frame.payloadData !== 'string' || frame.payloadData.length > 3_000_000) return;
        try {
          for (const { op, body } of packets(Buffer.from(frame.payloadData, 'base64'))) {
            if (op === 8) {
              if (JSON.parse(body.toString()).code === 0) {
                session.connected.add(id);
                update('live', 'B 站网页弹幕已连接');
              } else {
                update('connecting', '网页弹幕还未授权，请在直播间窗口按提示登录。');
              }
            } else if (op === 5) {
              const message = JSON.parse(body.toString());
              if (message.cmd === 'LOG_IN_NOTICE') {
                session.connected.delete(id);
                update('connecting', 'B 站要求登录，请在直播间窗口扫码登录。');
                continue;
              }
              const event = webLiveEvent(message);
              if (event) {
                if (!session.connected.has(id)) {
                  session.connected.add(id);
                  update('live', 'B 站网页弹幕已连接');
                }
                this.#emit(session, event, 'socket');
              }
            }
          }
        } catch { /* Ignore unsupported or malformed frames; the page manages the connection. */ }
      }
    });
    const scan = async () => {
      if (!current()) return;
      try {
        const onLivePage = () => {
          const url = new URL(contents.getURL());
          return url.protocol === 'https:' && url.hostname === 'live.bilibili.com';
        };
        if (onLivePage() && !contents.isLoadingMainFrame?.()) {
          const sample = await contents.executeJavaScriptInIsolatedWorld(1021, [{ code: WEB_PANEL_READER }]);
          if (!current()) return;
          if (onLivePage() && sample) {
            session.panelReady = sample.panel && !sample.login;
            const rows = Array.isArray(sample.rows) ? sample.rows.slice(0, 120) : [];
            for (const row of rows) {
              const event = danmakuEvent(row?.name, row?.text);
              if (event) this.#emit(session, event, 'panel');
            }
            if (session.panelReady && !session.connected.size) {
              update('live', session.hasMessage ? '正在读取 B 站网页聊天栏' : '已找到网页聊天栏，等待新弹幕');
            } else if (!session.connected.size && sample.login) {
              update('connecting', '网页需要登录，请在弹出的 B 站窗口正常登录。');
            }
          }
        }
      } catch { /* A reload can temporarily remove the document or the isolated world. */ }
      if (current()) session.poll = setTimeout(() => { void scan(); }, WEB_PANEL_INTERVAL_MS);
    };

    update('connecting', '正在打开 B 站直播间网页…');
    contents.on?.('dom-ready', () => {
      if (!current()) return;
      if (!session.connected.size && !session.panelReady) {
        update('connecting', '网页已打开，等待聊天栏或弹幕连接；如提示登录，请在网页窗口操作。');
      }
    });
    contents.on?.('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame && code !== -3) end(`B 站网页加载失败（${description || code}），请检查网络或房间号。`);
    });
    contents.on?.('render-process-gone', () => end('B 站网页窗口异常退出，请重新连接。'));
    session.waitNote = setTimeout(() => {
      if (!session.panelReady && !session.connected.size && session.phase === 'connecting' && !session.hasMessage) {
        update('connecting', '还没有读到网页弹幕。请检查右侧聊天栏是否有消息；如要求登录，请先登录。');
      }
    }, 15_000);
    // Chromium may defer a debugger command until the first navigation. It must
    // never hold up loadURL, and lack of instrumentation must not stop DOM reads.
    if (debug) {
      try {
        debug.attach('1.3');
        void debug.sendCommand('Network.enable').catch(() => {});
        void debug.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
      } catch { /* The browser still works through the visible chat panel. */ }
    }
    void Promise.resolve(window.loadURL(url)).catch(error => {
      if (error?.code !== 'ERR_ABORTED') end(`无法打开 B 站直播间网页${error?.code ? `（${error.code}）` : ''}，请检查网络或房间号。`);
    });
    if (typeof contents.executeJavaScriptInIsolatedWorld === 'function') void scan();
  }

  #emit(session, event, source) {
    if (this.#session !== session) return;
    if (event.kind === 'danmaku') {
      const now = Date.now();
      for (const [key, old] of session.recent) if (now - old.time > CROSS_SOURCE_DUPLICATE_MS) session.recent.delete(key);
      const normalize = value => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
      const key = JSON.stringify([normalize(event.name), normalize(event.text)]);
      const old = session.recent.get(key);
      if (old && old.source !== source) return;
      session.recent.set(key, { source, time: now });
      if (session.recent.size > 256) session.recent.delete(session.recent.keys().next().value);
      session.hasMessage = true;
    }
    this.#events(event);
  }

  #dispose(session) {
    this.#session = undefined;
    clearTimeout(session.poll);
    clearTimeout(session.waitNote);
    if (session.debug?.isAttached()) session.debug.detach();
    if (!session.window.isDestroyed()) session.window.destroy();
  }

  async stop() {
    if (this.#session) this.#dispose(this.#session);
  }
}
