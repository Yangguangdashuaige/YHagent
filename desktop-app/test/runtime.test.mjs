import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PetRuntime } from '../src/runtime.mjs';
import { checkYHagent, connectYHagent } from '../src/yhagent.mjs';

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

test('a burst of touches produces one turn and records the merged count', async () => {
  const inputs = [];
  const firstTurn = Promise.withResolvers();
  const runtime = new PetRuntime(async input => {
    inputs.push(input.text);
    firstTurn.resolve();
    return '收到';
  }, () => {});
  try {
    for (let touch = 0; touch < 10; touch++) runtime.touch();
    await Promise.race([firstTurn.promise, delay(1500, null, { ref: false })]);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0], /10 次/);
    assert.equal(runtime.snapshot().messages[0].text, '触碰了小小轩 10 次');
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

test('connection probe uses the models endpoint with the supplied token', async () => {
  const result = await checkYHagent({ url: 'https://example.test/v1/chat/completions', token: 'test' },
    async (url, { headers }) => {
      assert.equal(url, 'https://example.test/v1/models');
      assert.equal(headers.Authorization, 'Bearer test');
      return Response.json({ data: [{ id: 'yhagent-delta' }] });
    });
  assert.equal(result, 'yhagent-delta');
});
