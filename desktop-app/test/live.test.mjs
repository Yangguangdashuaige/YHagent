import assert from 'node:assert/strict';
import { brotliCompressSync, deflateSync } from 'node:zlib';
import test from 'node:test';
import { BilibiliLive, packet, packets, signedHeaders } from '../src/bilibili.mjs';
import { ObsOverlay } from '../src/overlay.mjs';

test('live packets decode batched and compressed frames and reject broken lengths', () => {
  const source = Buffer.concat([packet(5, '{"one":1}'), packet(5, '{"two":2}')]);
  for (const [version, compress] of [[2, deflateSync], [3, brotliCompressSync]]) {
    const decoded = [...packets(packet(5, compress(source), version))];
    assert.deepEqual(decoded.map(({ op, body }) => [op, JSON.parse(body)]), [[5, { one: 1 }], [5, { two: 2 }]]);
  }
  assert.throws(() => [...packets(Buffer.alloc(16))], /长度/);
});

class FakeSocket extends EventTarget {
  readyState = 1;
  sent = [];

  send(frame) { this.sent.push([...packets(frame)][0]); }
  close() { this.dispatchEvent(new Event('close')); }
  message(op, value) { this.dispatchEvent(new MessageEvent('message', { data: packet(op, JSON.stringify(value)) })); }
}

test('Bilibili session signs the REST requests, authenticates the socket and emits normalized messages', async () => {
  const phases = [];
  const calls = [];
  const events = [];
  const ws = new FakeSocket();
  const live = new BilibiliLive({
    status: phase => phases.push(phase),
    events: event => events.push(event),
    socket: url => {
      assert.equal(url, 'wss://chat.bilibili.com/sub');
      return ws;
    },
    request: async (url, options) => {
      calls.push({ url, ...options });
      if (url.endsWith('/start')) return Response.json({ code: 0, data: {
        game_info: { game_id: 'game1' },
        websocket_info: { wss_link: ['ws://invalid.test', 'wss://chat.bilibili.com/sub'], auth_body: 'ticket' },
        anchor_info: { room_id: 123 },
      } });
      return Response.json({ code: 0 });
    },
  });
  const input = { appId: 9876, key: 'test-key', secret: 'test-secret', code: 'test-code' };
  try {
    await live.start(input);
    ws.dispatchEvent(new Event('open'));
    ws.message(8, { code: 0 });
    ws.message(5, { cmd: 'LIVE_OPEN_PLATFORM_DM', data: { uname: '测试用户', msg: '小小轩你好' } });
    assert.deepEqual(phases, ['connecting', 'live']);
    assert.deepEqual(ws.sent.map(item => item.op), [7, 2]);
    assert.equal(ws.sent[0].body.toString(), 'ticket');
    assert.deepEqual(events.map(({ label, name, text }) => [label, name, text]),
      [['弹幕', '测试用户', '小小轩你好']]);
    assert.deepEqual(JSON.parse(calls[0].body), { code: 'test-code', app_id: 9876 });
    const headers = calls[0].headers;
    assert.equal(headers.Authorization, signedHeaders(calls[0].body, input,
      Number(headers['x-bili-timestamp']) * 1000, headers['x-bili-signature-nonce']).Authorization);
    assert.match(headers.Authorization, /^[a-f0-9]{64}$/);
  } finally {
    await live.stop();
  }
  assert.deepEqual(JSON.parse(calls.at(-1).body), { game_id: 'game1', app_id: 9876 });
  assert.equal(phases.at(-1), 'stopped');
});

test('OBS overlay publishes only loopback URLs and streams the latest HTML-safe event', async () => {
  const overlay = new ObsOverlay();
  const address = await overlay.start();
  let reader;
  try {
    assert.equal(new URL(address).hostname, '127.0.0.1');
    const root = await fetch(address);
    assert.match(await root.text(), /OBS|直播浮层/);
    assert.equal((await fetch(new URL('/', address))).status, 404);
    overlay.broadcast({ label: '弹幕', name: '<tag>', text: '你好' });
    const response = await fetch(address + 'feed');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('你好')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      text += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(text, /data: \{"label":"弹幕","name":"<tag>","text":"你好"\}/);
    assert.match(await (await fetch(address + 'client.js')).text(), /row\.textContent/);
  } finally {
    await reader?.cancel();
    await overlay.stop();
  }
});
