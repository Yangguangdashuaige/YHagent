import assert from 'node:assert/strict';
import test from 'node:test';
import { PetRuntime } from '../src/runtime.mjs';
import { LiveDanmakuBuffer, LIVE_TURN_GAP_MS, LIVE_WINDOW_MS } from '../src/live-danmaku.mjs';
import { VoiceTranscript } from '../src/transcript.mjs';
import { checkYHagent, connectYHagent, tracePageURL } from '../src/yhagent.mjs';
import { allowsAudioPermission, voiceTransitions } from '../src/voice-hotkey.mjs';

const say = (id, script, details) => ({ id, name: 'pet_say', arguments: JSON.stringify({ script, details }) });

test('new user input cancels the old turn and rejects late text and tools', async () => {
  const pending = new Map();
  const runtime = new PetRuntime(input => new Promise(resolve => {
    pending.set(input.text, { input, resolve });
  }), () => {});
  runtime.submit('旧请求');
  pending.get('旧请求').input.onText('已经显示');
  runtime.submit('新请求');
  const old = pending.get('旧请求');
  assert.equal(old.input.signal.aborted, true);
  old.input.onText('迟到文本');
  assert.match(old.input.onTool(say('late', '迟到的动作')), /已经停止/);
  old.resolve('迟到答案');
  pending.get('新请求').resolve('新答案');
  await Promise.resolve();
  const state = runtime.snapshot();
  assert.deepEqual(state.messages.filter(item => item.role === 'assistant').map(item => [item.status, item.text]),
    [['cancelled', '已经显示'], ['done', '新答案']]);
});

test('duplicate tool calls reuse their receipt without replacing the shown details', async () => {
  const runtime = new PetRuntime(async ({ onTool }) => {
    const first = onTool(say('same', '有两套成装', '第一套 120000 哈夫币'));
    const second = onTool(say('same', '不该出现'));
    assert.equal(second, first);
    return '重复的补充文本';
  }, () => {});
  runtime.submit('找成装');
  await Promise.resolve();
  const state = runtime.snapshot();
  assert.equal(state.messages.at(-1).text, '有两套成装');
  assert.equal(state.messages.at(-1).details, '第一套 120000 哈夫币');
  assert.equal(state.events.filter(event => event.kind === 'tool').length, 1);
  assert.equal(state.events.filter(event => event.kind === 'duplicate').length, 1);
});

test('desktop gestures execute once in a user turn and never from a live comment', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const actions = [];
  const receipts = [];
  const runtime = new PetRuntime(async ({ onTool }) => {
    const call = { id: 'salute', name: 'pet_act', arguments: '{"actions":["salute"]}' };
    receipts.push(onTool(call), onTool(call));
    return '在。';
  }, () => {}, {}, { motion: action => { actions.push(action); return true; } });
  runtime.submit('敬个礼');
  await Promise.resolve();
  runtime.observeLive({ name: '观众', text: '小小轩敬个礼' });
  t.mock.timers.tick(LIVE_WINDOW_MS);
  await Promise.resolve();
  assert.deepEqual(actions, [{ type: 'act', actions: ['salute'] }]);
  assert.equal(receipts[0], receipts[1]);
  assert.match(receipts[2], /未执行/);
});

const liveCandidates = input => JSON.parse(input.text.split('\n').at(-1));

test('a quiet live room sends speaker names as context and asks for a reply without addressing them by name', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const requests = [];
  const runtime = new PetRuntime(async input => { requests.push(input); return '我在这儿陪你们呢。'; }, () => {});
  const name = '晚上总是吃不饱';
  const lines = ['别忘了带装备', '你在干啥', '小小轩你好矮'];
  for (const text of lines) runtime.observeLive({ name, text });
  t.mock.timers.tick(LIVE_WINDOW_MS);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.match(requests[0].text, /昵称只用来分辨谁说了哪句.*不主动念出昵称或 ID/);
  assert.deepEqual(new Set(liveCandidates(requests[0])), new Set(lines.map(text => ({ name, text }))));
  assert.match(runtime.snapshot().messages.at(-1).text, /陪你们/);
  assert.doesNotMatch(runtime.snapshot().messages.at(-1).text, /晚上总是吃不饱/);
  runtime.dispose();
});

test('Trace links work without feedback and never put credentials in the opened URL', () => {
  const id = 't_0123456789abcdef';
  assert.equal(tracePageURL('https://example.com/yh/v1', id), `https://example.com/yh/trace.html?trace=${id}`);
  assert.equal(tracePageURL('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/trace.html');
  assert.equal(tracePageURL('http://127.0.0.1:8080', 't_not-valid'), null);
  assert.throws(() => tracePageURL('https://example.com/?token=secret'));
});

test('a full live queue still makes space for a specific question', () => {
  const queue = new LiveDanmakuBuffer();
  for (let i = 0; i < 100; i++) {
    queue.offer({ name: `观众${i}`, text: `主播正在直播第 ${i} 场` }, 1);
  }
  queue.offer({ name: '新观众', text: '背包超重时哪个撤离点可以用？' }, 2);
  const { candidates, chosen } = queue.take(3);
  assert.equal(candidates, 48);
  assert.equal(chosen[0].name, '新观众');
});

test('live bursts pick distinct questions and substantive comments without a mention', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const inputs = [];
  const runtime = new PetRuntime(async input => { inputs.push(input); return '统一回复。'; }, () => {});
  try {
    for (let i = 0; i < 60; i++) {
      runtime.observeLive({ name: `观众${i}`, text: '6666' });
      runtime.observeLive({ name: `路人${i}`, text: '夜视仪怎么开？' });
    }
    runtime.observeLive({ name: '重复的人', text: '夜视仪怎么开?' });
    runtime.observeLive({ name: '甲', text: '没有高倍镜时可以用哪把枪？' });
    runtime.observeLive({ name: '甲', text: '跑图怎么走？' });
    runtime.observeLive({ name: '乙', text: '刚才绕后被队友提前发现那段特别精彩' });
    t.mock.timers.tick(LIVE_WINDOW_MS - 1);
    assert.equal(inputs.length, 0);
    t.mock.timers.tick(1);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].source, 'live');
    assert.match(inputs[0].text, /不主动念出昵称或 ID/);
    const selected = liveCandidates(inputs[0]);
    assert.equal(selected.length, 3);
    assert.equal(selected.filter(row => row.text.includes('夜视仪')).length, 1);
    assert.equal(selected.filter(row => /没有高倍镜|跑图怎么走/.test(row.text)).length, 1);
    assert.ok(selected.some(row => row.text.includes('刚才绕后')));
    assert.deepEqual(new Set(selected.map(row => row.name)), new Set(['路人0', '甲', '乙']));
    assert.doesNotMatch(runtime.snapshot().messages[0].text, /JSON|6666/);
    await Promise.resolve();
    assert.equal(runtime.snapshot().messages.at(-1).source, 'live');
    assert.equal(runtime.archive().history.length, 0);

    runtime.observeLive({ name: '丙', text: '撤离点什么时候开放？' });
    t.mock.timers.tick(LIVE_TURN_GAP_MS - 1);
    assert.equal(inputs.length, 1);
    t.mock.timers.tick(1);
    assert.equal(inputs.length, 2);
  } finally { runtime.dispose(); }
});

test('a ready live batch waits for private chat and can be dropped without cancelling it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const inputs = [];
  const pending = [];
  const runtime = new PetRuntime(input => {
    inputs.push(input);
    const waiter = Promise.withResolvers();
    pending.push(waiter);
    return waiter.promise;
  }, () => {});
  try {
    runtime.submit('只在私聊的消息');
    runtime.observeLive({ name: '观众', text: '游戏里怎么开启夜视仪？' });
    t.mock.timers.tick(LIVE_WINDOW_MS);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].signal.aborted, false);
    pending[0].resolve('私聊回复');
    await Promise.resolve();
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1].source, 'live');
    assert.deepEqual(inputs[1].history, []);
    assert.equal(inputs[1].context, '');

    runtime.observeLive({ name: '待清除', text: '今晚什么时候下播？' });
    runtime.submit('继续私聊');
    assert.equal(inputs[1].signal.aborted, true);
    assert.doesNotMatch(inputs[2].context, /夜视仪|下播/);
    runtime.stopLive();
    assert.equal(inputs[2].signal.aborted, false);
    pending[2].resolve('仍在私聊');
    await Promise.resolve();
    t.mock.timers.tick(60_000);
    assert.equal(inputs.length, 3);
  } finally { runtime.dispose(); }
});

test('live messages that waited too long are dropped instead of answered after a long turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const privateReply = Promise.withResolvers();
  const inputs = [];
  const runtime = new PetRuntime(input => { inputs.push(input); return privateReply.promise; }, () => {});
  try {
    runtime.submit('长问题');
    runtime.observeLive({ name: '观众', text: '这张地图怎么撤离？' });
    t.mock.timers.tick(46_000);
    runtime.observeLive({ name: '后来', text: '这把枪多少钱？' });
    privateReply.resolve('长回复');
    await Promise.resolve();
    assert.equal(inputs.length, 2);
    assert.deepEqual(liveCandidates(inputs[1]), [{ name: '后来', text: '这把枪多少钱？' }]);
  } finally { runtime.dispose(); }
});

test('hotkey voice holds ready live batches through recording, recognition and the private turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const inputs = [];
  const replies = [];
  const runtime = new PetRuntime(input => {
    inputs.push(input);
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  }, () => {});
  const recognized = Promise.withResolvers();
  const voice = new VoiceTranscript(() => recognized.promise, () => runtime.setVoicePriority(voice.blocksLive));
  try {
    runtime.observeLive({ name: '甲', text: '夜视仪怎么开？' });
    t.mock.timers.tick(LIVE_WINDOW_MS);
    assert.deepEqual(inputs.map(row => row.source), ['live']);

    const id = voice.begin('shortcut');
    assert.equal(inputs[0].signal.aborted, false);
    assert.equal(voice.cancelPanelInput(), false);
    runtime.observeLive({ name: '乙', text: '这把枪要怎么买？' });
    t.mock.timers.tick(LIVE_TURN_GAP_MS);
    assert.equal(inputs.length, 1);

    const final = voice.finish(id, '录音');
    assert.equal(voice.snapshot().phase, 'recognizing');
    await Promise.resolve();
    assert.equal(inputs.length, 1);
    recognized.resolve('等等，我先说句话。');
    const result = await final;
    await Promise.resolve();
    assert.equal(voice.snapshot().phase, 'ready');
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].signal.aborted, false);

    runtime.submit(result.text, undefined, { spoken: true });
    assert.equal(inputs[0].signal.aborted, true);
    voice.releasePriority(id);
    await Promise.resolve();
    assert.deepEqual(inputs.map(row => row.source), ['live', 'user']);
    replies[1].resolve('听到了。');
    await Promise.resolve();
    assert.deepEqual(inputs.map(row => row.source), ['live', 'user', 'live']);
    assert.deepEqual(liveCandidates(inputs[2]), [{ name: '乙', text: '这把枪要怎么买？' }]);
  } finally { runtime.dispose(); }
});

test('a panel voice draft holds live replies until cleared or the panel is closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const inputs = [];
  const oldReply = Promise.withResolvers();
  const runtime = new PetRuntime(input => {
    inputs.push(input);
    return input.source === 'user' ? oldReply.promise : Promise.resolve('回复');
  }, () => {});
  const voice = new VoiceTranscript(async () => '还没编辑完', () => runtime.setVoicePriority(voice.blocksLive));
  try {
    runtime.submit('上一个问题');
    const oldId = voice.begin('button');
    const id = voice.begin('button');
    runtime.observeLive({ name: '甲', text: '撤离点在哪里？' });
    t.mock.timers.tick(LIVE_WINDOW_MS);
    await voice.finish(id, '录音');
    voice.keepDraft(id);
    voice.releasePriority(oldId);
    voice.cancel(oldId);
    await Promise.resolve();
    assert.equal(voice.snapshot(), null);
    assert.equal(voice.blocksLive, true);
    assert.equal(inputs[0].signal.aborted, false);
    oldReply.resolve('完整回答');
    await Promise.resolve();
    assert.equal(runtime.snapshot().messages.at(-1).status, 'done');
    assert.equal(inputs.length, 1);

    assert.equal(voice.cancelPanelInput(), true);
    await Promise.resolve();
    assert.equal(voice.blocksLive, false);
    assert.deepEqual(inputs.map(row => row.source), ['user', 'live']);
  } finally { runtime.dispose(); }
});

test('recording failure releases live priority while the voice error is still visible', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const inputs = [];
  const oldReply = Promise.withResolvers();
  const runtime = new PetRuntime(input => {
    inputs.push(input);
    return input.source === 'user' ? oldReply.promise : Promise.resolve('回复');
  }, () => {});
  const voice = new VoiceTranscript(async () => '', () => runtime.setVoicePriority(voice.blocksLive));
  try {
    runtime.submit('上一个问题');
    const id = voice.begin('shortcut');
    runtime.observeLive({ name: '观众', text: '你今天打哪张图？' });
    t.mock.timers.tick(LIVE_WINDOW_MS);
    assert.equal(inputs.length, 1);
    voice.fail(id, '没有录到声音。');
    await Promise.resolve();
    assert.equal(voice.snapshot().phase, 'error');
    assert.equal(voice.blocksLive, false);
    assert.equal(inputs[0].signal.aborted, false);
    assert.equal(inputs.length, 1);
    oldReply.resolve('完整回答');
    await Promise.resolve();
    assert.equal(runtime.snapshot().messages.find(row => row.role === 'assistant').text, '完整回答');
    assert.deepEqual(inputs.map(row => row.source), ['user', 'live']);
  } finally { runtime.dispose(); }
});

test('a spoken or typed stay command is handled locally and confirms only after the save', async () => {
  const saved = Promise.withResolvers();
  const actions = [];
  let adapterCalls = 0;
  const runtime = new PetRuntime(async () => { adapterCalls++; }, () => {}, {}, {
    motion: action => { actions.push(action); return saved.promise; },
  });
  runtime.submit('去屏幕最左边呆着', undefined, { spoken: true });
  assert.equal(runtime.snapshot().messages.at(-1).status, 'running');
  assert.equal(adapterCalls, 0);
  assert.deepEqual(actions, [{ type: 'stay', to: 'left' }]);
  saved.resolve({ ok: true, message: '已保存最左侧。' });
  await Promise.resolve();
  assert.equal(runtime.snapshot().messages.at(-1).text, '已保存最左侧。');
});

test('a retried model stay tool shares the same asynchronous save and receipt', async () => {
  const saved = Promise.withResolvers();
  const actions = [];
  let receipts;
  const runtime = new PetRuntime(async ({ onTool }) => {
    const call = { id: 'left', name: 'pet_move_to', arguments: '{"to":"left","stay":true}' };
    const first = onTool(call);
    assert.equal(first, onTool(call));
    receipts = await first;
    return receipts;
  }, () => {}, {}, { motion: action => { actions.push(action); return saved.promise; } });
  runtime.submit('能不能以后在左边等我回来？');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'stay');
  saved.resolve({ ok: true, message: '记下了。' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(receipts, '记下了。');
});

test('voice and live replies get separate delivery guidance and only user turns get motion tools', async () => {
  const requests = [];
  const adapter = connectYHagent({ url: 'http://127.0.0.1:8080', allowMotion: () => true }, async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response('data: {"choices":[{"delta":{"content":"在呢。"},"finish_reason":"stop"}]}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  const common = { text: '小小轩，在吗？', history: [], signal: new AbortController().signal, onText: () => {} };
  await adapter({ ...common, source: 'user', spoken: true });
  await adapter({ ...common, source: 'live' });
  assert.match(requests[0].messages[0].content, /来自语音/);
  assert.match(requests[1].messages[0].content, /陪主播和观众聊天/);
  assert.deepEqual(requests[1].tools, []);
  assert.ok(requests[0].tools.some(tool => tool.function.name === 'pet_act'));
  assert.ok(!requests[1].tools.some(tool => tool.function.name === 'pet_act'));
  assert.equal(requests[0].messages.at(-1).content, common.text);
});

test('clicks and a drag separated by normal pauses still produce one turn', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const runtime = new PetRuntime(async input => {
    inputs.push(input.text);
    return '收到';
  }, () => {});
  try {
    runtime.touch();
    t.mock.timers.tick(800);
    runtime.touch('drag');
    t.mock.timers.tick(900);
    runtime.touch();
    t.mock.timers.tick(1599);
    assert.equal(inputs.length, 0);
    t.mock.timers.tick(1);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0], /触碰了小小轩 2 次、拖动了小小轩 1 次/);
    assert.equal(runtime.snapshot().messages[0].text, '触碰了小小轩 2 次、拖动了小小轩 1 次');
  } finally {
    runtime.dispose();
  }
});

test('continuous same-kind touches do not wake periodically and settle before the wake delay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const runtime = new PetRuntime(async input => {
    inputs.push(input);
    return '收到';
  }, () => {});
  try {
    for (let i = 0; i < 8; i++) {
      runtime.touch();
      t.mock.timers.tick(1000);
    }
    assert.equal(inputs.length, 0);
    t.mock.timers.tick(1500);
    assert.equal(inputs.length, 0);
    t.mock.timers.tick(2499);
    assert.equal(inputs.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(inputs.map(item => item.source), ['touch']);
    assert.match(inputs[0].text, /触碰了小小轩 8 次/);
  } finally {
    runtime.dispose();
  }
});

test('drag-only events piggyback and typed input takes over a scheduled wake', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const runtime = new PetRuntime(async input => {
    inputs.push(input);
    return '收到';
  }, () => {});
  try {
    runtime.touch('drag');
    t.mock.timers.tick(10_000);
    assert.equal(inputs.length, 0);
    runtime.touch();
    t.mock.timers.tick(2500);
    assert.equal(inputs.length, 0);
    runtime.submit('我来提问');
    t.mock.timers.tick(10_000);
    assert.deepEqual(inputs.map(item => item.source), ['user']);
    assert.match(inputs[0].context, /触碰了小小轩 1 次、拖动了小小轩 1 次/);
  } finally {
    runtime.dispose();
  }
});

test('an interaction that happened during a reply only joins a future turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const inputs = [];
  const first = Promise.withResolvers();
  const runtime = new PetRuntime(input => {
    inputs.push(input);
    return inputs.length === 1 ? first.promise : Promise.resolve('收到');
  }, () => {});
  try {
    runtime.submit('正在回复');
    runtime.touch();
    first.resolve('完成');
    await Promise.resolve();
    t.mock.timers.tick(8000);
    assert.equal(inputs.length, 1);
    runtime.submit('下一轮');
    assert.match(inputs[1].context, /触碰了小小轩 1 次/);
  } finally {
    runtime.dispose();
  }
});

test('restored conversations resume at a new event ID and retain only prior completed context', async () => {
  let history;
  const runtime = new PetRuntime(async input => {
    history = input.history;
    return '续答';
  }, () => {}, {
    messages: [{ id: -20, role: 'user', text: '旧问题' }, { id: 20, role: 'assistant', text: '半截', status: 'running' }],
    history: [{ role: 'user', content: '已完成的问题' }, { role: 'assistant', content: '已完成的回答' }],
  });
  assert.equal(runtime.snapshot().messages.at(-1).status, 'cancelled');
  runtime.submit('新问题');
  await Promise.resolve();
  assert.equal(history.length, 2);
  assert.equal(runtime.snapshot().messages.at(-1).id, 21);
  assert.equal(runtime.snapshot().messages.at(-1).text, '续答');
});

const sse = (...values) => values.map(value =>
  'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\r\n\r\n').join('');
const choice = (delta, finish = null) => ({ choices: [{ delta, finish_reason: finish }] });

function streamed(text) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 11) controller.enqueue(bytes.slice(offset, offset + 11));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('gateway rejoins fragmented SSE tools, forwards the exact call ID, and carries image input', async () => {
  const requests = [];
  const gateway = connectYHagent({ url: 'http://local.test/v1', token: 'test' }, async (url, options) => {
    assert.equal(url, 'http://local.test/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test');
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return streamed(sse(
      choice({ tool_calls: [{ index: 0, id: 'yhx_42', function: { name: 'pet_say', arguments: '{"script":"' } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: '收到"}' } }] }),
      choice({}, 'tool_calls'), '[DONE]',
    ));
    return streamed(sse(choice({ content: '完成' }), choice({}, 'stop'), '[DONE]'));
  });
  const texts = [];
  const result = await gateway({
    text: '识别截图', image: 'data:image/jpeg;base64,AAAA', history: [], signal: new AbortController().signal,
    onText: text => texts.push(text),
    onTool: call => {
      assert.deepEqual(call, say('yhx_42', '收到'));
      return '已开始显示';
    },
  });
  assert.equal(result, '完成');
  assert.deepEqual(texts, ['完成']);
  assert.equal(requests[0].messages.at(-1).content[1].type, 'image_url');
  assert.deepEqual(requests[1].messages.at(-1), { role: 'tool', tool_call_id: 'yhx_42', content: '已开始显示' });
});

test('gateway reports a prematurely closed SSE stream while retaining received text', async () => {
  const gateway = connectYHagent({ url: 'http://local.test' }, async () => streamed(sse(choice({ content: '半截' }))));
  let partial = '';
  await assert.rejects(gateway({
    text: '提问', history: [], signal: new AbortController().signal, onText: text => { partial += text; },
    onTool: () => assert.fail('No tool must execute for an incomplete response.'),
  }), /连接提前中断/);
  assert.equal(partial, '半截');
});

test('model-requested screen read sends one image to the existing gateway and resets provisional text', async () => {
  const calls = [];
  const image = 'data:image/jpeg;base64,AAAA';
  let resets = 0;
  let captures = 0;
  const gateway = connectYHagent({ url: 'http://local.test/v1', allowScreen: () => true }, async (_, request) => {
    calls.push(JSON.parse(request.body));
    if (calls.length === 1) return streamed(sse(
      choice({ content: '我看看…' }),
      choice({ tool_calls: [{ index: 0, id: 'screen', function: { name: 'pet_read_screen', arguments: '{}' } }] }),
      choice({}, 'tool_calls'), '[DONE]',
    ));
    return streamed(sse(choice({ content: '看到了菜单。' }), choice({}, 'stop'), '[DONE]'));
  });
  const answer = await gateway({
    text: '看一下我屏幕。', source: 'user', history: [], signal: new AbortController().signal,
    onText: () => {}, onReset: () => { resets++; }, onTool: call => {
      assert.equal(call.name, 'pet_read_screen');
      captures++;
      return { image };
    },
  });
  assert.equal(answer, '看到了菜单。');
  assert.equal(resets, 1);
  assert.equal(captures, 1);
  assert.ok(calls[0].tools.some(item => item.function.name === 'pet_read_screen'));
  assert.ok(!calls[1].tools.some(item => item.function.name === 'pet_read_screen'));
  assert.deepEqual(calls[1].messages.at(-1).content, [
    { type: 'text', text: '看一下我屏幕。' }, { type: 'image_url', image_url: { url: image } },
  ]);
});

test('background events and disabled screen access never ask the capture callback', async () => {
  for (const [source, enabled] of [['live', true], ['touch', true], ['user', false]]) {
    const requestBodies = [];
    const gateway = connectYHagent({ url: 'http://local.test', allowScreen: () => enabled }, async (_, request) => {
      requestBodies.push(JSON.parse(request.body));
      if (requestBodies.length === 1) return streamed(sse(
        choice({ tool_calls: [{ index: 0, id: 'outside', function: { name: 'pet_read_screen', arguments: '{}' } }] }),
        choice({}, 'tool_calls'), '[DONE]',
      ));
      return streamed(sse(choice({ content: '无法读取。' }), choice({}, 'stop'), '[DONE]'));
    });
    await gateway({ text: '看看屏幕', source, history: [], signal: new AbortController().signal,
      onText: () => {}, onTool: () => assert.fail('The capture callback is unavailable') });
    assert.ok(requestBodies.every(request => request.tools.every(item => item.function.name !== 'pet_read_screen')));
    assert.equal(requestBodies[1].messages.at(-1).role, 'tool');
  }
});

test('press-to-talk emits one press and release, including after startup with the chord already held', () => {
  const events = [];
  const update = voiceTransitions(event => events.push(event));
  [true, true, false, true, true, false, false, true, false].forEach(update);
  assert.deepEqual(events, [true, false, true, false]);
  assert.equal(allowsAudioPermission('media', { mediaType: 'unknown' }), true);
  assert.equal(allowsAudioPermission('media', { mediaTypes: ['audio'] }, true), true);
  assert.equal(allowsAudioPermission('media', { mediaTypes: ['audio', 'video'] }, true), false);
  assert.equal(allowsAudioPermission('media', { mediaType: 'audio', isMainFrame: false }), false);
});

test('connection probe uses the models endpoint with the supplied token', async () => {
  const result = await checkYHagent({ url: 'https://example.test/v1/chat/completions', token: 'test' },
    async (url, { headers }) => {
      assert.equal(url, 'https://example.test/v1/models');
      assert.equal(headers.Authorization, 'Bearer test');
      return Response.json({ data: [{ id: 'yhagent-delta' }] });
    });
  assert.equal(result, 'yhagent-delta');
});
