import assert from 'node:assert/strict';
import { access, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

assert.equal(process.platform, 'win32');
const dist = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../dist/', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const installer = join(dist, `Xiaoxiaoxuan-${version}-x64-Setup.exe`);
assert.ok((await stat(installer)).size > 10_000_000, 'installer payload is missing');
const unpacked = join(dist, 'win-unpacked');
await access(join(unpacked, '小小轩.exe'));
const resources = join(unpacked, 'resources');
const root = join(resources, 'app', 'src');
await access(join(root, 'art', 'puff', 'idle.png'));
const { OfflineSpeech, availableSpeech } = await import(pathToFileURL(join(root, 'speech.mjs')));
const { windowsVoiceChord } = await import(pathToFileURL(join(root, 'voice-hotkey.mjs')));
assert.equal(typeof windowsVoiceChord()(), 'boolean');

const models = join(resources, 'speech-models');
assert.deepEqual(availableSpeech(models), { asr: true, tts: true });
const speech = new OfflineSpeech(models);
try {
  const started = performance.now();
  const data = Buffer.from(await speech.speak('你好，今天的价格是多少？'));
  const synthesis = performance.now() - started;
  assert.equal(data.toString('ascii', 0, 4), 'RIFF');
  assert.equal(data.toString('ascii', 36, 40), 'data');
  const rate = data.readUInt32LE(24);
  const length = data.readUInt32LE(40) / 2;
  const pcm = new Float32Array(Math.floor(length * 16000 / rate));
  for (let index = 0; index < pcm.length; index++) {
    const offset = 44 + Math.floor(index * rate / 16000) * 2;
    pcm[index] = data.readInt16LE(offset) / 32768;
  }
  const decodeStarted = performance.now();
  assert.match(await speech.recognize(pcm), /价格|多少/);
  console.log(`打包资源可用，离线合成 ${Math.round(synthesis)} ms，离线转录 ${Math.round(performance.now() - decodeStarted)} ms。`);
} finally { await speech.dispose(); }
