const { parentPort, workerData } = require('node:worker_threads');
const { join } = require('node:path');

let asr;
let tts;

async function recognize(samples) {
  const { OfflineRecognizer } = require('sherpa-onnx-node');
  const directory = join(workerData.root, 'asr');
  asr ??= new OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(directory, 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
      tokens: join(directory, 'tokens.txt'),
      provider: 'cpu', numThreads: 1,
    },
  });
  const stream = asr.createStream();
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  asr.decode(stream);
  return (asr.getResult(stream).text || '').trim();
}

async function speak(text) {
  const { OfflineTts } = require('sherpa-onnx-node');
  const directory = join(workerData.root, 'tts');
  tts ??= new OfflineTts({
    model: {
      vits: { model: join(directory, 'model.int8.onnx'), lexicon: join(directory, 'lexicon.txt'), tokens: join(directory, 'tokens.txt') },
      numThreads: 1, provider: 'cpu',
    },
    ruleFsts: ['date.fst', 'number.fst', 'phone.fst'].map(file => join(directory, file)).join(','),
  });
  const audio = tts.generate({ text, sid: 0, speed: 1, enableExternalBuffer: false });
  return pcmWave(audio.samples, audio.sampleRate);
}

function pcmWave(samples, rate) {
  const wave = Buffer.alloc(44 + samples.length * 2);
  wave.write('RIFF');
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 0; i < samples.length; i++) {
    wave.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return wave;
}

parentPort.on('message', async ({ id, type, value }) => {
  try {
    parentPort.postMessage({ id, value: await (type === 'asr' ? recognize(value) : speak(value)) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
