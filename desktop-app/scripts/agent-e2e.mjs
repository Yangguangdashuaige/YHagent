import assert from 'node:assert/strict';
import { connectDesktopYHagent, checkDesktopYHagent, desktopAction } from '../src/yhagent.mjs';
import { PetRuntime } from '../src/runtime.mjs';

const url = process.argv[2];
assert.ok(url, 'Go test must supply the fixture URL');
const token = 'test-token';
let session;
let motionCount = 0;
let screenCount = 0;
let answerFrames = 0;
let invokeCancel;
const connect = () => connectDesktopYHagent({
  url, token, clientVersion: '0.1.10', getSession: () => session, saveSession: id => { session = id; },
  allowScreen: () => true, allowMotion: () => true,
}, (endpoint, options) => {
  const body = JSON.parse(options.body);
  assert.equal(body.history, undefined);
  assert.equal(body.messages, undefined);
  return fetch(endpoint, options);
});

assert.equal(await checkDesktopYHagent({ url, token }), 'yhagent');
let finish;
const publish = ({ messages, active }) => {
  const reply = messages.at(-1);
  if (!reply) return;
  if (active && reply.text) {
    answerFrames++;
    runtime.markRendered(reply.id);
  }
  if (!active && finish) {
    const resolve = finish;
    finish = undefined;
    resolve(reply);
  }
  if (active && invokeCancel && reply.text.includes('保留')) {
    const cancel = invokeCancel;
    invokeCancel = undefined;
    cancel();
  }
};
let runtime = new PetRuntime(connect(), publish, {}, {
  liveWindowMs: 1,
  motion: () => { motionCount++; return { ok: true, message: '已接受动作' }; },
  readScreen: () => { screenCount++; return 'data:image/png;base64,iVBORw0KGgo='; },
});
const run = (action, source = 'user') => new Promise(resolve => {
  finish = resolve;
  if (source === 'live') action.forEach(event => runtime.observeLive(event));
  else if (typeof action === 'function') action();
  else runtime.submit(action);
});
const first = await run('查价格和攻略，再敬个礼');
assert.equal(first.status, 'done', first.error);
assert.equal(first.text, '价格 42000，按 N 开启夜视。');
assert.equal(first.details, '确认先装备夜视仪。');
assert.deepEqual(first.usage, { prompt: 22, completion: 8, total: 30 });
assert.equal(first.sources[0].source, '操作指南.md');
assert.equal(motionCount, 1);
assert.ok(answerFrames >= 2);

const screen = await run('看看屏幕');
assert.equal(screen.status, 'done', screen.error);
assert.equal(screen.text, '收到了授权截图。');
assert.equal(screenCount, 1);

runtime = new PetRuntime(connect(), publish, runtime.archive(), { liveWindowMs: 1 });
const followUp = await run('再多少钱');
assert.equal(followUp.status, 'done', followUp.error);
assert.match(followUp.text, /42000/);
assert.equal(followUp.sessionId, first.sessionId);

const gameLive = await run([
  { name: '甲', text: '夜视仪怎么开？' },
  { name: '乙', text: '预算 5 万有什么建议？' },
  { name: '刷屏', text: '666' },
], 'live');
assert.equal(gameLive.text, '夜视仪装好后按 N。预算五万就先保够入场门槛。', gameLive.error);
runtime.stopLive();
const casualLive = await run(['别忘了带装备', '你在干啥', '小小轩你好矮'].map(text => ({
  name: '晚上总是吃不饱', text,
})), 'live');
assert.equal(casualLive.text, '装备记得带哈，我就在这儿陪着。至于矮嘛，正好不挡你屏幕。', casualLive.error);
assert.equal(motionCount, 1);
assert.equal(screenCount, 1);

const clarify = await run('你有什么建议');
assert.deepEqual(clarify.options, ['预算', '手感']);
assert.equal((await run(() => runtime.choose(clarify.id, '预算'))).text, '按预算筛选。');

const replay = async (trace, after, sid = session) => {
  const result = await fetch(`${url}/v1/desktop/chat`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sid, resume_turn: trace, resume_after: after }),
  });
  assert.equal(result.status, 200);
  return result.text();
};
const replayed = await replay(first.traceId, 2);
assert.match(replayed, /按 N 开启夜视/);
assert.doesNotMatch(replayed, /42000|client_tool/);
assert.match(replayed, /event: done/);
const other = await fetch(`${url}/v1/desktop/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
const otherSession = (await other.json()).session_id;
assert.match(await replay(first.traceId, 0, otherSession), /不属于当前会话/);
await assert.rejects(desktopAction({ url, token }, 'feedback', { session_id: otherSession, trace_id: first.traceId, rating: 1 }), /404/);
await desktopAction({ url, token }, 'feedback', { session_id: session, trace_id: first.traceId, rating: 1, answer: '伪造' });
const headers = { Authorization: `Bearer ${token}`, 'X-Admin-Token': 'test-admin' };
const readTrace = async id => {
  const response = await fetch(`${url}/v1/traces/${id}`, { headers });
  assert.equal(response.status, 200);
  return response.json();
};
for (let attempt = 0; attempt < 20; attempt++) {
  const detail = await readTrace(first.traceId);
  assert.equal(detail.rating, 1);
  assert.equal(detail.source, 'text');
  assert.equal(detail.client_version, '0.1.10');
  assert.equal(detail.llm[0].cached_tokens, 4);
  assert.ok(detail.stages.some(stage => stage.name === 'session_lock'));
  assert.ok(detail.retrieval[0].matches.length);
  assert.equal(detail.dialogue, undefined);
  if (detail.client) {
    assert.equal(detail.client.input_id, detail.input_id);
    assert.ok(detail.client.ms.first_render >= detail.client.ms.request);
    break;
  }
  assert.ok(attempt < 19, 'client timing report was not linked');
  await new Promise(resolve => setTimeout(resolve, 20));
}

const comparison = await desktopAction({ url, token }, 'loadout', {
  session_id: session, constraints: { minimum: 180000, cash_budget: 40000, owned: ['护甲甲'], locked: [{ type: '武器', name: '武器乙' }] },
});
assert.equal(comparison.quotes[0].ready_value, 181000);
assert.equal(comparison.quotes[0].cash_to_spend, 40000);
assert.equal(comparison.quotes[0].items[0].owned, true);

invokeCancel = () => runtime.cancel();
const stopped = await run('停止这轮');
assert.equal(stopped.status, 'cancelled');
assert.equal(stopped.text, '这一段需要保留。');
for (let attempt = 0; attempt < 10; attempt++) {
  const partial = await replay(stopped.traceId, 0);
  if (partial.includes('客户端断开连接')) {
    assert.match(partial, /这一段需要保留/);
    break;
  }
  assert.ok(attempt < 9, partial);
  await new Promise(resolve => setTimeout(resolve, 20));
}
