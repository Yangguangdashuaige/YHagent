import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync } from 'node:zlib';
import { packet, packets } from '../src/bilibili.mjs';
import { BilibiliDirectLive, roomWebSocket, signRoomQuery } from '../src/bilibili-direct.mjs';
import { LiveSourceRouter } from '../src/live-sources.mjs';
import { PetRuntime } from '../src/runtime.mjs';

const keys = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
};
const room = 1786264053;
const buvid = 'ABC12345-50D3';
const token = 'fixture-token';
const msg = (text, name = '观众') => packet(5, JSON.stringify({ cmd: 'DANMU_MSG:4:0:2:2:2:0', info: [[], text, [10, name]] }));
const ack = packet(8, '{"code":0}');
const loginNotice = packet(5, '{"cmd":"LOG_IN_NOTICE"}');

test('WBI vector matches the documented deterministic room signature algorithm', () => {
  assert.equal(signRoomQuery({ foo: '114', bar: '514', baz: 1919810 }, keys, 1702204169000),
    'bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=6149fdadf571698ca7e6a567265cd0ee');
});

function fixture(t, options = {}) {
  const sockets = [];
  const states = [];
  const events = [];
  const calls = [];
  let cookie;
  const request = async (url, init) => {
    const target = new URL(url);
    calls.push(target);
    assert.equal(target.protocol, 'https:');
    assert.equal(init.credentials, 'include');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Origin, 'https://live.bilibili.com');
    assert.equal(init.headers.Referer, 'https://live.bilibili.com/');
    assert.ok(init.signal instanceof AbortSignal);
    const values = {
      '/x/frontend/finger/spi': { code: 0, data: { b_3: buvid } },
      '/x/web-interface/nav': { code: 0, data: { wbi_img: keys, isLogin: true, mid: 99 } },
      '/room/v1/Room/get_info': { code: 0, data: { room_id: room, live_status: 1 } },
      '/xlive/web-room/v1/index/getDanmuInfo': { code: 0, data: { token, host_list: [
        { host: 'wrong.bilibili.com.evil.example', wss_port: 443 },
        { host: 'wrong.bilibili.com/evil', wss_port: 443 },
        { host: 'ws-one.bilibili.com', wss_port: 443 },
        { host: 'ws-two.biliapi.net', wss_port: 2245 },
      ] } },
    };
    assert.ok(Object.hasOwn(values, target.pathname), 'unexpected request');
    if (target.pathname === '/xlive/web-room/v1/index/getDanmuInfo') {
      assert.equal(cookie, buvid);
      assert.equal(target.searchParams.get('id'), String(room));
      assert.match(target.searchParams.get('w_rid'), /^[0-9a-f]{32}$/);
      if (options.block) return Response.json({ code: -352, message: 'token must not be printed' });
    }
    return Response.json(values[target.pathname]);
  };
  class Socket extends EventTarget {
    readyState = 0;
    sent = [];
    constructor(url) { super(); this.url = url; }
    send(data) { this.sent.push([...packets(data)][0]); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    inject(bytes) { this.dispatchEvent(new MessageEvent('message', { data: bytes })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const config = {
    request,
    device: { get: () => cookie, set: value => { cookie = value; } },
    socket: options.socket || (url => { const ws = new Socket(url); sockets.push(ws); return ws; }),
    timing: { auth: 200, backoff: 10, beat: 70, ...options.timing },
  };
  const router = new LiveSourceRouter({
    factories: { web: callbacks => new BilibiliDirectLive({ ...config, ...callbacks }) },
    status: (phase, message, mode) => states.push({ phase, message, mode }),
    events: event => { events.push(event); options.onEvent?.(event); },
  });
  t.after(() => router.stop());
  return { router, sockets, states, events, calls };
}

async function until(predicate) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('timed out waiting for test condition');
}

test('resolves a short ID, sends room authentication, then delivers live data and reconnects', async t => {
  const { router, sockets, states, events, calls } = fixture(t);
  await router.start('web', { room: 'https://live.bilibili.com/1234' });
  await until(() => sockets.length === 1);
  assert.equal(calls.find(url => url.pathname.endsWith('get_info')).searchParams.get('room_id'), '1234');
  const first = sockets[0];
  assert.equal(first.url, 'wss://ws-one.bilibili.com/sub');
  first.open();
  assert.equal(first.sent[0].op, 7);
  assert.deepEqual(JSON.parse(first.sent[0].body), { uid: 99, roomid: room, protover: 3, platform: 'web', type: 2, buvid, key: token });
  first.inject(msg('pre-auth'));
  assert.equal(events.length, 0);
  first.inject(ack);
  assert.equal(first.sent[1].op, 2);
  first.inject(packet(3, Buffer.alloc(4)));
  assert.equal(states.at(-1).phase, 'live');
  first.inject(packet(5, brotliCompressSync(Buffer.concat([msg('你好', '甲'), msg('什么时候开播？', '乙')])), 3));
  assert.deepEqual(events.map(e => [e.name, e.text]), [['甲', '你好'], ['乙', '什么时候开播？']]);
  first.close();
  await until(() => sockets.length === 2);
  assert.equal(states.at(-1).phase, 'reconnecting');
  assert.equal(sockets[1].url, 'wss://ws-two.biliapi.net:2245/sub');
  assert.equal(calls.filter(url => url.pathname.endsWith('getDanmuInfo')).length, 2);
  await router.stop();
  first.inject(msg('stale'));
  assert.equal(events.length, 2);
  assert.equal(states.at(-1).phase, 'stopped');
});

test('platform limits and a login notice stop with a practical prompt rather than retrying', async t => {
  const blocked = fixture(t, { block: true });
  await blocked.router.start('web', { room: String(room) });
  await until(() => blocked.states.at(-1).phase === 'error');
  assert.match(blocked.states.at(-1).message, /-352.*登录 B 站/);
  assert.doesNotMatch(blocked.states.at(-1).message, /token/);
  assert.equal(blocked.sockets.length, 0);
  const unauthenticated = fixture(t);
  await unauthenticated.router.start('web', { room: String(room) });
  await until(() => unauthenticated.sockets.length === 1);
  const socket = unauthenticated.sockets[0];
  socket.open();
  socket.inject(ack);
  socket.inject(Buffer.concat([loginNotice, msg('ignored')]));
  assert.equal(unauthenticated.states.at(-1).phase, 'error');
  assert.match(unauthenticated.states.at(-1).message, /登录后/);
  assert.equal(socket.readyState, 3);
  assert.equal(unauthenticated.events.length, 0);
});

test('a silent socket reconnects and stopping aborts in-flight HTTP without publishing a later error', async t => {
  const { router, sockets, states } = fixture(t, { timing: { beat: 15 } });
  await router.start('web', { room: String(room) });
  await until(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].inject(ack);
  await until(() => sockets.length === 2);
  assert.ok(states.some(state => /心跳超时/.test(state.message)));
  await router.stop();

  let started;
  const httpStarted = new Promise(resolve => { started = resolve; });
  const networkStates = [];
  const source = new BilibiliDirectLive({
    status: phase => networkStates.push(phase),
    events: () => assert.fail('no socket should have connected'),
    request: (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started(signal);
    }),
  });
  await source.start({ room: String(room) });
  const signal = await httpStarted;
  await source.stop();
  assert.equal(signal.aborted, true);
  await delay(10);
  assert.deepEqual(networkStates, ['connecting', 'stopped']);
});

function wsFrame(body) {
  const head = Buffer.alloc(body.length < 126 ? 2 : 4);
  head[0] = 0x82;
  if (body.length < 126) head[1] = body.length;
  else { head[1] = 126; head.writeUInt16BE(body.length, 2); }
  return Buffer.concat([head, body]);
}

test('real WebSocket handles 1,000 compressed messages in one burst, replies once after voice releases', { timeout: 3000 }, async t => {
  const selected = ['什么时候可以看小小轩演示怎样从仓库打开这一张新地图？',
    '夜视仪怎么装到新手默认的头盔上并且保存这个装备预设？', '没有高倍镜时可以用哪把枪来完成今天最后一个任务？'];
  const rows = Array.from({ length: 1000 }, (_, i) => msg(
    i >= 997 ? selected[i - 997] : i % 4 ? '6666' : '怎么开始？', `观众${i}`));
  const payload = packet(5, brotliCompressSync(Buffer.concat(rows)), 3);
  let upgradeOrigin;
  let wireAuth;
  let peer;
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    peer = socket;
    upgradeOrigin = req.headers.origin;
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.once('data', frame => {
      const length = frame[1] & 127;
      const offset = length === 126 ? 4 : 2;
      const mask = frame.subarray(offset, offset + 4);
      const size = length === 126 ? frame.readUInt16BE(2) : length;
      wireAuth = [...packets(frame.subarray(offset + 4, offset + 4 + size).map((byte, i) => byte ^ mask[i % 4]))][0];
      socket.write(Buffer.concat([wsFrame(ack), wsFrame(payload)]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { peer?.destroy(); server.close(); });
  const turns = [];
  const runtime = new PetRuntime(async request => {
    turns.push(request);
    return '这轮有三个具体问题。';
  }, () => {}, {}, { liveWindowMs: 10 });
  runtime.setVoicePriority(true);
  t.after(() => runtime.dispose());
  const { router, events } = fixture(t, {
    socket: () => roomWebSocket(`ws://127.0.0.1:${server.address().port}/sub`),
    onEvent: event => runtime.observeLive(event),
  });
  await router.start('web', { room: String(room) });
  await until(() => events.length === 1000);
  assert.equal(upgradeOrigin, 'https://live.bilibili.com');
  assert.equal(wireAuth.op, 7);
  await delay(25);
  assert.equal(turns.length, 0);
  runtime.setVoicePriority(false);
  await until(() => runtime.snapshot().messages.at(-1)?.status === 'done');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].source, 'live');
  const last = runtime.snapshot().messages.at(-1);
  assert.equal(last.text, '这轮有三个具体问题。');
  assert.match(turns[0].text, /夜视仪/);
  const chosen = JSON.parse(turns[0].text.split('\n').at(-1));
  assert.equal(chosen.length, 3);
  assert.deepEqual(new Set(chosen.map(i => i.text)), new Set(selected));
});
