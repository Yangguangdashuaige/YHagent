import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../.models/', import.meta.url));
const voice = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main';
const melo = 'csukuangfj/vits-melo-tts-zh_en/resolve/a0d5c6a264c0ef92d70d8661d8cc502d79627cd6';
const artifacts = {
  asr: {
    urls: ['https://modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master',
      'https://huggingface.co/' + voice],
    files: {
      'model.int8.onnx': 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      'tokens.txt': 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    },
  },
  tts: {
    urls: ['https://huggingface.co/' + melo, 'https://hf-mirror.com/' + melo],
    files: {
      'model.int8.onnx': 'f085f5079e05f039b800aeb542f5253c26a303211b0c6465d0d9387977855a63',
      'lexicon.txt': '7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528',
      'tokens.txt': 'd18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d',
      'date.fst': 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718',
      'number.fst': '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd',
      'phone.fst': '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7',
      LICENSE: '88a50e5a02bbc2a5c2f084dc19da751aa97b1690f5fda76cd8005c8634d1ca70',
    },
  },
};

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

for (const [kind, artifact] of Object.entries(artifacts)) {
  const directory = join(root, kind);
  await mkdir(directory, { recursive: true });
  for (const [name, hash] of Object.entries(artifact.files)) {
    const path = join(directory, name);
    if (await digest(path).catch(() => '') === hash) continue;
    const partial = path + '.partial';
    let complete = false;
    for (const source of artifact.urls) {
      try {
        const response = await fetch(source + '/' + name, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        await pipeline(response.body, createWriteStream(partial, { mode: 0o600 }));
        if (await digest(partial) !== hash) throw new Error('SHA-256 mismatch');
        await rename(partial, path);
        console.log(`已校验 ${kind}/${name}`);
        complete = true;
        break;
      } catch (error) {
        await rm(partial, { force: true });
        console.warn(`${new URL(source).hostname} ${kind}/${name}: ${error.message}`);
      }
    }
    if (!complete) throw new Error(`语音资源下载失败：${kind}/${name}`);
  }
}
