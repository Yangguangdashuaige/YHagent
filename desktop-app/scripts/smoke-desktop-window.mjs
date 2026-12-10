import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, shell } from 'electron';

const profile = mkdtempSync(join(tmpdir(), 'yhagent-window-smoke-'));
process.env.YHAGENT_USER_DATA_DIR = profile;
writeFileSync(join(profile, 'connection.json'), '{"gaming":true}', 'utf8');
delete process.env.YHAGENT_BASE_URL;
delete process.env.YHAGENT_TOKEN;
app.disableHardwareAcceleration();

function report(line) {
  if (process.env.YHAGENT_SMOKE_REPORT) appendFileSync(process.env.YHAGENT_SMOKE_REPORT, line + '\n', 'utf8');
  console.log(line);
}

async function until(probe, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  const windows = BrowserWindow.getAllWindows().map(window => [window.id, window.isVisible(),
    window.webContents.isLoading(), window.webContents.getURL()]);
  throw new Error(`Timed out: ${description}\n${JSON.stringify(windows)}`);
}

const findView = view => BrowserWindow.getAllWindows().find(window =>
  new URLSearchParams(window.webContents.getURL().split('?')[1]).get('view') === view);
const viewState = window => window.webContents.executeJavaScript(`({
  visibleTabs: [...document.querySelectorAll('[data-tab]:not([hidden])')].map(node => node.dataset.tab),
  settings: !document.querySelector('#settings').hidden,
  live: !document.querySelector('#live').hidden,
  traceReady: !document.querySelector('#trace-overview').disabled,
  chat: !document.querySelector('#chat').hidden,
  active: document.querySelector('[data-tab][aria-selected="true"]')?.dataset.tab,
})`);

async function startDuplicate(entry) {
  const second = spawn(process.execPath, [fileURLToPath(new URL('../', entry))], {
    env: process.env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  second.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const code = await new Promise((resolve, reject) => {
    const guard = setTimeout(() => { second.kill(); reject(new Error('A duplicate launch did not exit.')); }, 12_000);
    second.once('close', code => { clearTimeout(guard); resolve(code); });
    second.once('error', error => { clearTimeout(guard); reject(error); });
  });
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /globalShortcut|Uncaught Exception/);
}

async function run() {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('render-process-gone', (_gone, details) => report(`renderer stopped: ${details.reason}`));
    contents.on('did-fail-load', (_failure, code, description, url, mainFrame) => {
      if (mainFrame) report(`load failure ${code} ${description} ${url}`);
    });
  });
  const entry = new URL(process.argv[2] || '../src/main.mjs', import.meta.url);
  await import(entry);
  const pet = await until(() => {
    const window = findView('pet');
    return window?.isVisible() && window;
  }, 'pet visible');
  const voice = await until(() => findView('voice'), 'background voice host created');
  const bubble = await until(() => findView('bubble'), 'bubble created');
  assert.equal(voice.isVisible(), false);
  assert.equal(bubble.isVisible(), false);
  assert.equal(findView('panel'), undefined);
  assert.equal(findView('settings'), undefined);
  assert.equal((await pet.webContents.executeJavaScript('window.pet.state()')).preferences.gaming, false);
  await startDuplicate(entry);
  assert.equal(pet.isVisible(), true);
  assert.equal(findView('settings'), undefined, 'a second launch must not open the workbench');
  assert.equal(BrowserWindow.getAllWindows().filter(window => window.isVisible()).length, 1);
  let popup;
  let traceURL;
  const originalPopup = Menu.prototype.popup;
  const originalExternal = shell.openExternal;
  Menu.prototype.popup = function (options) { popup = { menu: this, options }; };
  shell.openExternal = async url => { traceURL = url; };
  try {
    pet.webContents.emit('context-menu', {}, {});
    assert.equal(popup?.options.window, pet);
    assert.equal(findView('settings'), undefined, 'showing the context menu must not open settings');
    const choose = label => popup.menu.items.find(item => item.label === label).click({}, pet, pet.webContents);
    await choose('会话');
    const settings = await until(() => {
      const window = findView('settings');
      return window?.isVisible() && window;
    }, 'normal settings window visible');
    assert.equal(settings.isResizable(), true);
    assert.equal(settings.isAlwaysOnTop(), false);
    assert.equal(bubble.isVisible(), false);
    const current = await viewState(settings);
    assert.deepEqual(current.visibleTabs, ['chat', 'settings', 'live', 'loadout', 'events']);
    assert.equal(current.active, 'chat');
    assert.equal(current.chat, true);
    assert.equal(await voice.webContents.executeJavaScript("window.pet.preferences({ gaming: true })"), undefined);
    await settings.webContents.executeJavaScript("window.pet.send('测试工作台会话')");
    await until(async () => (await settings.webContents.executeJavaScript('window.pet.state()')).messages
      .some(row => row.role === 'assistant' && row.status === 'done' && row.text), 'chat reply in the workbench');
    for (const [label, tab] of [['设置', 'settings'], ['直播', 'live'], ['配装', 'loadout'], ['事件', 'events'], ['设置', 'settings']]) {
      await choose(label);
      await until(async () => (await viewState(settings)).active === tab, label + ' uses the same window');
      assert.equal(findView('settings'), settings);
    }
    const saved = await settings.webContents.executeJavaScript("window.pet.save({ url: 'http://127.0.0.1:8080', token: '' })");
    assert.equal(saved.ok, true);
    await until(async () => (await viewState(settings)).traceReady, 'Trace entry enabled');
    await settings.webContents.executeJavaScript("document.getElementById('trace-overview').click()");
    await until(() => traceURL, 'Trace requested');
    assert.equal(traceURL, 'http://127.0.0.1:8080/trace.html');
    await settings.webContents.executeJavaScript('void window.pet.closeSettings()');
    await until(() => settings.isDestroyed(), 'settings closes independently');
    assert.equal(pet.isVisible(), true);
    assert.equal(findView('settings'), undefined);
    await choose('设置');
    const reopened = await until(() => findView('settings')?.isVisible() && findView('settings'), 'workbench reopens');
    const gaming = await reopened.webContents.executeJavaScript('window.pet.preferences({ gaming: true })');
    assert.equal(gaming.ok, true);
    await until(() => !pet.isVisible() && !reopened.isVisible(), 'game mode hides pet and workbench');
    await startDuplicate(entry);
    await until(() => pet.isVisible(), 'relaunch restores pet after game mode');
    assert.equal(reopened.isVisible(), false);
    assert.equal(voice.isVisible(), false);
    report('PASS: pet-only startup, duplicate launch, right-click workbench with five pages, chat, Trace, and game-mode recovery.');
  } finally {
    Menu.prototype.popup = originalPopup;
    shell.openExternal = originalExternal;
  }
}

run().then(() => app.quit(), error => { report(error.stack ?? String(error)); app.exit(1); });
