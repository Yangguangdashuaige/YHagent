import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { projectReply } from '../src/reply.mjs';
import { PetRuntime } from '../src/runtime.mjs';
import { VoiceTranscript } from '../src/transcript.mjs';
import { DEFAULT_VOICE_BINDING, describeVoiceBinding, normalizeVoiceBinding } from '../src/voice-hotkey.mjs';

test('a long streamed reply exposes its summary before the turn finishes', async () => {
  const finish = Promise.withResolvers();
  let output;
  const runtime = new PetRuntime(input => {
    output = input;
    return finish.promise;
  }, () => {});
  runtime.submit('总结一下方案');
  output.onText('花费 25 万，适用于单排。\n<<');
  assert.equal(runtime.snapshot().messages.at(-1).text, '花费 25 万，适用于单排。');
  output.onText('<详情>>>\n配件与价格明细');
  assert.deepEqual(runtime.snapshot().messages.at(-1), {
    id: 1, role: 'assistant', text: '花费 25 万，适用于单排。', details: '配件与价格明细', status: 'running',
  });
  finish.resolve('');
  await Promise.resolve();
  assert.equal(runtime.snapshot().messages.at(-1).status, 'done');
  assert.equal(runtime.archive().history.at(-1).content, '花费 25 万，适用于单排。\n配件与价格明细');
});

test('an older server’s unstructured long response keeps all of its text in the panel projection', () => {
  const full = '先核对预算。'.repeat(40) + '最后核对兑换条件。';
  const projection = projectReply(full, true);
  assert.ok(projection.text.length < 150);
  assert.equal(projection.details, full);
});

test('buffered answers still display progressively and a new turn clears the old animation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = await readFile(new URL('../src/typewriter.js', import.meta.url), 'utf8');
  const window = {};
  runInNewContext(source, { window, setTimeout, clearTimeout });
  let visible = '';
  const writer = window.createPetTypewriter(text => { visible = text; });
  writer.set('🚀旧的长回答已经全部收到。', 1);
  assert.equal(visible, '🚀');
  writer.set('新的回答', 2);
  assert.equal(visible, '新');
  for (let frame = 0; frame < 10; frame++) t.mock.timers.tick(22);
  assert.equal(visible, '新的回答');
});

test('bindings can be changed and restored for combinations, function keys and left Alt', () => {
  assert.equal(describeVoiceBinding(DEFAULT_VOICE_BINDING), 'Ctrl+Alt+V');
  assert.equal(describeVoiceBinding(normalizeVoiceBinding({ code: 'F8', shift: true })), 'Shift+F8');
  assert.deepEqual(normalizeVoiceBinding({ code: 'AltLeft', alt: true }), { code: 'AltLeft' });
  assert.equal(normalizeVoiceBinding({ code: 'Escape' }), null);
});

test('voice preview appears while held and final recognition waits its turn', async () => {
  const partial = Promise.withResolvers();
  const snapshots = [];
  const calls = [];
  const transcript = new VoiceTranscript(samples => {
    calls.push(samples);
    if (samples === 'partial') return partial.promise;
    return Promise.resolve(samples);
  }, () => snapshots.push(transcript.snapshot()));
  const id = transcript.begin('shortcut');
  await transcript.preview(id, '先看到这半句');
  assert.deepEqual(transcript.snapshot(), { id, phase: 'listening', text: '先看到这半句' });
  const waiting = transcript.preview(id, 'partial');
  const final = transcript.finish(id, '这里是完整转录');
  await Promise.resolve();
  assert.deepEqual(calls, ['先看到这半句', 'partial']);
  assert.equal(transcript.snapshot().phase, 'recognizing');
  partial.resolve('迟到的预览');
  await waiting;
  assert.deepEqual(await final, { source: 'shortcut', text: '这里是完整转录' });
  const timing = transcript.timing(id);
  assert.match(timing.id, /^[a-f0-9]{32}$/);
  assert.ok(timing.ms.asr_ready >= timing.ms.ptt_release);
  assert.ok(timing.ms.ptt_release >= timing.ms.asr_preview);
  assert.equal(transcript.snapshot().phase, 'ready');
  assert.ok(!snapshots.some(state => state?.text === '迟到的预览'));
});

test('an old transcriber cannot update or cancel a newer recording', async () => {
  const waiting = Promise.withResolvers();
  const transcript = new VoiceTranscript(() => waiting.promise, () => {});
  const oldId = transcript.begin('shortcut');
  const preview = transcript.preview(oldId, 'pcm');
  const newId = transcript.begin('shortcut');
  transcript.cancel(oldId);
  waiting.resolve('旧录音');
  await preview;
  assert.deepEqual(transcript.snapshot(), { id: newId, phase: 'listening', text: '' });
});

test('voice diagnostics capture milestones once and keep the failure visible', async () => {
  const stages = [];
  const transcript = new VoiceTranscript(async () => '查价格', () => {}, (stage, ms) => stages.push({ stage, ms }));
  const id = transcript.begin('shortcut');
  assert.equal(transcript.stage(id, 'microphone'), true);
  assert.equal(transcript.stage(id, 'microphone'), false);
  assert.equal(transcript.stage(id, 'sample'), true);
  await transcript.preview(id, 'pcm');
  assert.equal(transcript.fail(id, '没有录到清晰的语音。'), true);
  assert.equal(transcript.snapshot().phase, 'error');
  assert.equal(transcript.snapshot().text, '没有录到清晰的语音。');
  assert.deepEqual(stages.map(item => item.stage), ['microphone', 'sample', 'preview', 'error']);
  assert.ok(stages.every(item => Number.isSafeInteger(item.ms) && item.ms >= 0));
  const newer = transcript.begin('shortcut');
  assert.equal(transcript.fail(id, '旧录音错误'), false);
  assert.equal(transcript.snapshot().id, newer);
});
