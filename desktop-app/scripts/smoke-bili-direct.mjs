// Read-only. Launch with Electron to exercise the same network session as the app.
import { app, session } from 'electron';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BilibiliDirectLive, biliWebSession } from '../src/bilibili-direct.mjs';
import { BILI_HOME, createBiliLoginWindow } from '../src/bilibili-login.mjs';

const room = process.argv[2];
const expected = process.argv.slice(3).find(arg => !arg.startsWith('--'));
const login = process.argv.includes('--login');
if (!room) throw new Error('Usage: electron scripts/smoke-bili-direct.mjs <room> [expected text] [--login]');
const report = value => {
  const line = typeof value === 'string' ? value : JSON.stringify(value);
  if (process.env.YHAGENT_SMOKE_REPORT) appendFileSync(process.env.YHAGENT_SMOKE_REPORT, line + '\n', 'utf8');
  console.log(line);
};
app.setPath('userData', mkdtempSync(join(tmpdir(), 'yhagent-direct-smoke-')));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
async function run() {
  await app.whenReady();
  const partition = 'yhagent-direct-smoke';
  const browser = session.fromPartition(partition);
  if (login) {
    const window = createBiliLoginWindow(partition);
    report('请在 B 站首页登录，此验证不会向 B 站发送弹幕。');
    void window.loadURL(BILI_HOME).catch(() => {
      if (!window.isDestroyed()) window.close();
    });
    const deadline = Date.now() + 300_000;
    while (!window.isDestroyed() && Date.now() < deadline) {
      if ((await browser.cookies.get({ url: 'https://api.bilibili.com/', name: 'SESSDATA' })).length) break;
      await delay(1000);
    }
    if (!(await browser.cookies.get({ url: 'https://api.bilibili.com/', name: 'SESSDATA' })).length) {
      if (!window.isDestroyed()) window.close();
      throw new Error('测试未完成网页登录。');
    }
    if (!window.isDestroyed()) window.close();
    report('已检测到 B 站登录，登录窗口已关闭。');
  }
  let connected = false;
  let received = 0;
  let exitCode = 1;
  let resolveTest;
  const finished = new Promise(resolve => { resolveTest = resolve; });
  const source = new BilibiliDirectLive({
    ...biliWebSession(browser),
    status(phase, message) {
      report(`${phase}: ${message}`);
      if (phase === 'live') connected = true;
      if (phase === 'error') resolveTest();
    },
    events(event) {
      if (event.kind !== 'danmaku') return;
      report(`received danmaku #${++received}`);
      if (!expected || event.text.includes(expected)) {
        exitCode = 0;
        resolveTest();
      }
    },
  });
  const deadline = setTimeout(resolveTest, 120_000);
  try {
    await source.start({ room });
    await finished;
  } finally {
    clearTimeout(deadline);
    report({ connected, received, expectedMatched: exitCode === 0 });
    await source.stop();
  }
  return exitCode;
}
report('starting Electron smoke test');
run().then(code => app.exit(code), error => { report(error.message); app.exit(1); });
