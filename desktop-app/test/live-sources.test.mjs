import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import { packet } from '../src/bilibili.mjs';
import { BilibiliWebLive, isBilibiliWebURL, webLiveEvent } from '../src/bilibili-web.mjs';
import { WEB_PANEL_READER } from '../src/bilibili-web-panel.mjs';
import { biliRoomURL, LiveSourceRouter } from '../src/live-sources.mjs';
import { OcrChatTracker, parseWindowComments, pixelCrop, WindowOcrLive } from '../src/window-live.mjs';

test('a live source switch closes the old source and discards its late events', async () => {
  const seen = [];
  const order = [];
  const callbacks = {};
  const fake = kind => fn => {
    callbacks[kind] = fn;
    return { async start() { order.push(`start ${kind}`); fn.status('live', kind); },
      async stop() { order.push(`stop ${kind}`); fn.events('late during stop'); } };
  };
  const router = new LiveSourceRouter({ factories: { official: fake('official'), web: fake('web'), window: fake('window') },
    status() {}, events: (event, kind) => seen.push({ event, kind }) });
  await router.start('official', {});
  callbacks.official.events('one');
  await router.start('web', {});
  callbacks.official.events('late official');
  callbacks.web.events('two');
  await router.start('window', {});
  callbacks.web.events('late web');
  callbacks.window.events('three');
  await router.stop();
  callbacks.window.events('late window');
  assert.deepEqual(order, ['start official', 'stop official', 'start web', 'stop web', 'start window', 'stop window']);
  assert.deepEqual(seen, [{ event: 'one', kind: 'official' }, { event: 'two', kind: 'web' }, { event: 'three', kind: 'window' }]);
});

test('web mode accepts Bilibili room URLs and decodes only incoming chat frames from the page', async () => {
  assert.equal(biliRoomURL('https://live.bilibili.com/321?x=1'), 'https://live.bilibili.com/321');
  assert.throws(() => biliRoomURL('https://live.bilibili.com.evil.test/321'));
  assert.throws(() => biliRoomURL('0'));
  assert.ok(isBilibiliWebURL('https://passport.bilibili.com/login'));
  assert.ok(!isBilibiliWebURL('https://live.bilibili.com.evil.test/321'));
  const debug = new EventEmitter();
  let attached = false;
  debug.attach = () => { attached = true; };
  debug.isAttached = () => attached;
  debug.detach = () => { attached = false; debug.emit('detach'); };
  const commands = [];
  debug.sendCommand = async (...args) => { commands.push(args); };
  const window = new EventEmitter();
  window.webContents = { debugger: debug };
  let destroyed = false;
  window.isDestroyed = () => destroyed;
  window.destroy = () => { destroyed = true; window.emit('closed'); };
  window.loadURL = async url => assert.equal(url, 'https://live.bilibili.com/321');
  const statuses = [];
  const events = [];
  const live = new BilibiliWebLive({ createWindow: () => window, status: phase => statuses.push(phase), events: event => events.push(event) });
  await live.start({ room: '321' });
  const frame = (id, op, message, method = 'Network.webSocketFrameReceived') => debug.emit('message', null,
    method, { requestId: id, response: { opcode: 2, payloadData: packet(op, JSON.stringify(message)).toString('base64') } });
  const chat = { cmd: 'DANMU_MSG:4:0:2', info: [[], '怎么开启夜视仪？', [42, '阿甲']] };
  debug.emit('message', null, 'Network.webSocketCreated', { requestId: 'wrong', url: 'wss://bilibili.com.evil.test/sub' });
  debug.emit('message', null, 'Network.webSocketCreated', { requestId: 'chat', url: 'wss://broadcastlv.chat.bilibili.com/sub' });
  frame('wrong', 5, chat);
  frame('chat', 7, chat, 'Network.webSocketFrameSent');
  frame('chat', 8, { code: 0 });
  frame('chat', 5, { cmd: 'LOG_IN_NOTICE' });
  frame('chat', 5, chat);
  assert.deepEqual(statuses, ['connecting', 'live', 'connecting', 'live']);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], time: 0 }, { kind: 'danmaku', label: '弹幕', name: '阿甲', text: '怎么开启夜视仪？', time: 0 });
  assert.equal(webLiveEvent({ cmd: 'SUPER_CHAT_MESSAGE', data: { user_info: { uname: '乙' }, message: '你好' } }).label, '醒目留言');
  assert.equal(commands[0][0], 'Network.enable');
  await live.stop();
  frame('chat', 5, chat);
  assert.equal(events.length, 1);
  assert.equal(destroyed, true);
});

test('pending debugger and page load promises do not block opening or disconnecting the live window', async () => {
  const debug = new EventEmitter();
  debug.attach = () => {};
  debug.isAttached = () => true;
  debug.detach = () => {};
  debug.sendCommand = () => new Promise(() => {});
  const window = new EventEmitter();
  window.webContents = { debugger: debug };
  let opening = false;
  let closed = false;
  window.loadURL = () => { opening = true; return new Promise(() => {}); };
  window.destroy = () => { closed = true; };
  window.isDestroyed = () => closed;
  const live = new BilibiliWebLive({ createWindow: () => window, status() {}, events() {} });
  await live.start({ room: '123' });
  assert.equal(opening, true);
  await live.stop();
  assert.equal(closed, true);
});

test('visible chat stays available without the debugger and suppresses duplicates from the socket', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const debug = new EventEmitter();
  debug.attach = () => {};
  debug.isAttached = () => false;
  debug.sendCommand = async () => {};
  const window = new EventEmitter();
  let page = '';
  let closed = false;
  let sample = { panel: true, login: false, rows: [] };
  window.webContents = Object.assign(new EventEmitter(), { debugger: debug, getURL: () => page,
    executeJavaScriptInIsolatedWorld: async (_world, [{ code }]) => { assert.equal(code, WEB_PANEL_READER); return sample; } });
  window.loadURL = async url => { page = url; };
  window.destroy = () => { closed = true; };
  window.isDestroyed = () => closed;
  const events = [];
  const statuses = [];
  const live = new BilibiliWebLive({ createWindow: () => window, status: (...values) => statuses.push(values), events: row => events.push(row) });
  try {
    await live.start({ room: '321' });
    await Promise.resolve();
    assert.match(statuses.at(-1)[1], /找到网页聊天栏/);
    debug.emit('message', null, 'Network.webSocketCreated', { requestId: 'chat', url: 'wss://broadcastlv.chat.bilibili.com/sub' });
    const frame = (...info) => debug.emit('message', null, 'Network.webSocketFrameReceived', { requestId: 'chat',
      response: { opcode: 2, payloadData: packet(5, JSON.stringify({ cmd: 'DANMU_MSG', info })).toString('base64') } });
    frame([], '怎么开夜视仪？', [1, '甲']);
    sample = { panel: true, login: false, rows: [{ name: '甲', text: '怎么开夜视仪？' }] };
    t.mock.timers.tick(750);
    await Promise.resolve();
    assert.deepEqual(events.map(event => event.text), ['怎么开夜视仪？']);
    debug.emit('detach');
    sample = { panel: true, login: false, rows: [{ name: '乙', text: '预算 5 万够吗？' }] };
    t.mock.timers.tick(750);
    await Promise.resolve();
    assert.deepEqual(events.map(event => event.text), ['怎么开夜视仪？', '预算 5 万够吗？']);
  } finally { await live.stop(); }
});

test('the page reader ignores initial chat history and only emits new or recycled rows', () => {
  const row = (name, text) => ({ style: {}, matches: () => false, querySelector: () => null,
    getAttribute: key => key === 'data-uname' ? name : key === 'data-danmaku' ? text : null });
  const messages = [row('甲', '旧弹幕')];
  const panel = { innerText: '', querySelectorAll: () => messages };
  const page = vm.createContext({ document: { querySelector: selector => selector.includes('history') ? panel : null } });
  const sample = () => JSON.parse(JSON.stringify(vm.runInContext(WEB_PANEL_READER, page)));
  assert.deepEqual(sample(), { panel: true, login: false, rows: [] });
  messages.push(row('乙', '有新弹幕了'));
  assert.deepEqual(sample().rows, [{ name: '乙', text: '有新弹幕了' }]);
  assert.deepEqual(sample().rows, []);
  messages[0].getAttribute = row('甲', '同一个 DOM 节点的新弹幕').getAttribute;
  assert.deepEqual(sample().rows, [{ name: '甲', text: '同一个 DOM 节点的新弹幕' }]);
  panel.innerText = '登录后查看弹幕';
  assert.equal(sample().login, true);
});

test('OCR crop uses normalized coordinates and stable comment rows, ignoring the first frame', () => {
  assert.deepEqual(pixelCrop({ width: 1200, height: 800 }, { x: .5, y: .25, width: .5, height: .5 }),
    { x: 600, y: 200, width: 600, height: 400 });
  assert.throws(() => pixelCrop({ width: 12, height: 8 }, { x: .9, y: 0, width: .2, height: 1 }));
  const tracker = new OcrChatTracker();
  const before = ['弹幕', '旧观众：旧消息'];
  const next = [...before, '系统：等待', '新观众:', '如何撤离？'];
  assert.deepEqual(tracker.update(parseWindowComments(before), 0), []);
  assert.deepEqual(tracker.update(parseWindowComments(next), 1100), []);
  assert.deepEqual(tracker.update(parseWindowComments(next), 2200).map(({ name, text }) => [name, text]), [['新观众', '如何撤离？']]);
  assert.deepEqual(tracker.update(parseWindowComments(next), 3300), []);
});

test('window mode uses the selected crop, emits a stable new OCR comment, and stops its worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events = [];
  const statuses = [];
  const region = { x: .5, y: .25, width: .5, height: .5 };
  let captured = 0;
  let stopped = false;
  const live = new WindowOcrLive({ status: (phase, message) => statuses.push([phase, message]), events: event => events.push(event),
    capture: async (id, crop) => { assert.equal(id, 'window:1:0'); assert.deepEqual(crop, region); return ++captured; },
    makeOcr: () => ({
      recognize: async frame => ({ lines: frame === 1 ? ['老朋友：旧弹幕'] : ['老朋友：旧弹幕', '观众甲：夜视仪怎么开？'], language: 'zh-Hans' }),
      stop: () => { stopped = true; },
    }),
  });
  await live.start({ windowId: 'window:1:0', region });
  assert.equal(statuses[0][0], 'live');
  t.mock.timers.tick(1100);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(events.length, 0);
  t.mock.timers.tick(1100);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(events[0].text, '夜视仪怎么开？');
  await live.stop();
  assert.equal(stopped, true);
  t.mock.timers.tick(10_000);
  assert.equal(captured, 3);
});
