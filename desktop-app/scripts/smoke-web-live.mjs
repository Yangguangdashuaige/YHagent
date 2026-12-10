import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow } from 'electron';
import { BilibiliWebLive } from '../src/bilibili-web.mjs';

// A real but hidden Chromium window. Use a local fixture and an isolated profile,
// so the smoke test does not need an external room or the user's browser login.
app.setPath('userData', mkdtempSync(join(tmpdir(), 'yhagent-web-smoke-')));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><div id="chat-history-list"><div class="danmaku-item" data-uname="old" data-danmaku="history"></div></div>');
});

async function waitFor(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out: ${description}`);
}

async function run() {
  let source;
  let window;
  try {
    await app.whenReady();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const localPage = `http://127.0.0.1:${server.address().port}`;
    const room = 'https://live.bilibili.com/123';
    const statuses = [];
    const messages = [];
    source = new BilibiliWebLive({
      createWindow() {
        window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
        const contents = window.webContents;
        return {
          webContents: { debugger: contents.debugger, on: contents.on.bind(contents),
            getURL: () => contents.getURL().startsWith(localPage) ? room : contents.getURL(),
            isLoadingMainFrame: () => contents.isLoadingMainFrame(),
            executeJavaScriptInIsolatedWorld: (...args) => contents.executeJavaScriptInIsolatedWorld(...args) },
          once: window.once.bind(window), isDestroyed: () => window.isDestroyed(), destroy: () => window.destroy(),
          loadURL: url => { assert.equal(url, room); return window.loadURL(localPage); },
        };
      },
      status: (phase, message) => statuses.push({ phase, message }),
      events: row => messages.push(row),
    });
    await source.start({ room: '123' });
    await waitFor(() => statuses.some(row => row.phase === 'live'), 'page navigation and visible chat fallback');
    assert.equal(messages.length, 0, 'initial history should not trigger a reply');
    await window.webContents.executeJavaScript(`document.querySelector('#chat-history-list').insertAdjacentHTML('beforeend',
      '<div class="danmaku-item" data-uname="viewer" data-danmaku="new message"></div>')`);
    await waitFor(() => messages.length === 1, 'new rendered chat row');
    assert.deepEqual(messages.map(({ name, text }) => [name, text]), [['viewer', 'new message']]);
    await source.stop();
    assert.equal(window.isDestroyed(), true);
    console.log('Electron web smoke passed: navigation, visible chat, initial history and disconnect.');
    app.exit(0);
  } catch (error) {
    console.error(error);
    await source?.stop();
    app.exit(1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// Electron waits for top-level ESM to evaluate before emitting its ready event.
const watchdog = setTimeout(() => { console.error('Electron web smoke exceeded 30 seconds'); app.exit(1); }, 30_000);
void run().finally(() => clearTimeout(watchdog));
