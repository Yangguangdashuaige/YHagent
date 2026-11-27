import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, screen, Tray } from 'electron';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PetRuntime } from './runtime.mjs';
import { connectYHagent, demoAdapter, normalizeEndpoint } from './yhagent.mjs';

const html = fileURLToPath(new URL('./index.html', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const icon = fileURLToPath(new URL('./mark.png', import.meta.url));
let pet;
let panel;
let bubble;
let tray;
let config;
let settingsPath;
let runtime;
let quitting = false;
let saveQueue = Promise.resolve();
let bubbleTimer;
let capturing = false;
let attachment;

function displayState(snapshot = runtime.snapshot()) {
  return { ...snapshot, connection: { url: config.url, connected: Boolean(config.url), hasToken: Boolean(config.token) } };
}

function publish(snapshot) {
  const state = displayState(snapshot);
  for (const window of [pet, panel, bubble]) {
    if (window && !window.isDestroyed()) window.webContents.send('pet:update', state);
  }
  if (!bubble || capturing) return;
  const reply = state.messages.at(-1);
  if (!panel.isVisible() && reply?.role === 'assistant' && reply.text && reply.status !== 'cancelled') {
    snapBubble();
    bubble.showInactive();
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => bubble.hide(), 7000);
  } else {
    bubble.hide();
  }
}

async function loadSettings() {
  let stored = {};
  try {
    stored = JSON.parse(await readFile(settingsPath, 'utf8'));
    if (!stored || typeof stored !== 'object') stored = {};
  } catch {
    // The app can still open in demo mode when local settings are unavailable.
  }
  let token = process.env.YHAGENT_TOKEN ?? '';
  if (!token && stored.token && safeStorage.isEncryptionAvailable()) {
    try { token = safeStorage.decryptString(Buffer.from(stored.token, 'base64')); } catch { token = ''; }
  }
  let url = process.env.YHAGENT_BASE_URL ?? stored.url ?? '';
  try { if (url) url = normalizeEndpoint(url); } catch { url = ''; }
  return { url, token };
}

async function saveConnection(input) {
  if (!input || typeof input.url !== 'string' || typeof input.token !== 'string' ||
      input.url.length > 2048 || input.token.length > 4096) throw new Error('连接信息无效。');
  const url = input.url.trim() ? normalizeEndpoint(input.url) : '';
  const token = url ? (input.token.trim() || (url === config.url ? config.token : '')) : '';
  const stored = { url };
  if (token) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据存储暂时不可用。');
    stored.token = safeStorage.encryptString(token).toString('base64');
  }
  await writeFile(settingsPath + '.tmp', JSON.stringify(stored), { mode: 0o600 });
  await rename(settingsPath + '.tmp', settingsPath);
  if (url !== config.url) attachment = undefined;
  config = { url, token };
  runtime.setAdapter(url ? connectYHagent(config) : demoAdapter);
  publish();
}

function snapPanel() {
  if (!pet || !panel) return;
  const anchor = pet.getBounds();
  const area = screen.getDisplayMatching(anchor).workArea;
  const width = Math.min(454, area.width);
  const height = Math.min(625, area.height);
  const left = Math.min(area.x + area.width - width, Math.max(area.x, anchor.x + anchor.width - width));
  const top = Math.max(area.y, Math.min(anchor.y - height + 4, area.y + area.height - height));
  panel.setBounds({ x: left, y: top, width, height });
}

function openPanel() {
  if (!panel || capturing) return;
  snapPanel();
  panel.show();
  panel.focus();
  bubble?.hide();
}

function snapBubble() {
  if (!bubble) return;
  const anchor = pet.getBounds();
  const area = screen.getDisplayMatching(anchor).workArea;
  const width = Math.min(area.width, 275);
  const left = Math.max(area.x, Math.min(anchor.x + (anchor.width - width) / 2, area.x + area.width - width));
  const top = anchor.y - 100 >= area.y ? anchor.y - 100 : Math.min(anchor.y + anchor.height, area.y + area.height - 105);
  bubble.setBounds({ x: Math.round(left), y: top, width, height: 105 });
}

async function captureDisplay() {
  if (capturing || !config.url) return { ok: false, message: '请先连接 YHagent。' };
  capturing = true;
  const display = screen.getDisplayMatching(panel.getBounds());
  panel.hide();
  pet.hide();
  bubble.hide();
  try {
    await delay(160);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 720 } });
    const source = sources.find(item => item.display_id === String(display.id)) ??
      (sources.length === 1 ? sources[0] : undefined);
    if (!source || source.thumbnail.isEmpty()) return { ok: false, message: '没有取得当前屏幕的截图。' };
    const bytes = source.thumbnail.toJPEG(82);
    attachment = 'data:image/jpeg;base64,' + bytes.toString('base64');
    return { ok: true, image: attachment };
  } catch {
    return { ok: false, message: '截图失败，请检查系统屏幕录制权限。' };
  } finally {
    capturing = false;
    if (!quitting) {
      pet.showInactive();
      openPanel();
    }
  }
}

function createWindows() {
  const work = screen.getPrimaryDisplay().workArea;
  const webPreferences = { preload, sandbox: true, contextIsolation: true, nodeIntegration: false };
  pet = new BrowserWindow({
    width: 158, height: 132, x: work.x + work.width - 185, y: work.y + work.height - 145,
    transparent: true, frame: false, hasShadow: false, resizable: false, skipTaskbar: true,
    alwaysOnTop: true, show: false, webPreferences, icon,
  });
  panel = new BrowserWindow({
    width: 454, height: 625, minWidth: 300, minHeight: 350,
    frame: false, skipTaskbar: true, alwaysOnTop: true, backgroundColor: '#101e21',
    show: false, resizable: false, webPreferences, icon,
  });
  bubble = new BrowserWindow({
    width: 275, height: 105, transparent: true, frame: false, hasShadow: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true, resizable: false,
    show: false, paintWhenInitiallyHidden: true, webPreferences,
  });
  for (const window of [pet, panel, bubble]) {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
  }
  pet.setIgnoreMouseEvents(true, { forward: true });
  bubble.setIgnoreMouseEvents(true);
  pet.on('move', () => { snapPanel(); snapBubble(); });
  pet.once('ready-to-show', () => pet.showInactive());
  panel.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      panel.hide();
    }
  });
  void pet.loadFile(html, { query: { view: 'pet' } });
  void panel.loadFile(html, { query: { view: 'panel' } });
  void bubble.loadFile(html, { query: { view: 'bubble' } });
}

function bind(channel, allowed, handler) {
  ipcMain.handle('pet:' + channel, (event, ...args) => {
    const host = event.sender === pet?.webContents ? 'pet' : event.sender === panel?.webContents ? 'panel' :
      event.sender === bubble?.webContents ? 'bubble' : '';
    if (!allowed.includes(host) || event.senderFrame !== event.sender.mainFrame) return;
    return handler(...args);
  });
}

function bindIpc() {
  bind('state', ['pet', 'panel', 'bubble'], () => displayState());
  bind('open', ['pet'], openPanel);
  bind('pointer', ['pet'], over => pet.setIgnoreMouseEvents(over !== true, { forward: true }));
  bind('touch', ['pet'], () => runtime.touch());
  bind('close', ['panel'], () => panel.hide());
  bind('send', ['panel'], text => {
    const image = config.url ? attachment : undefined;
    attachment = undefined;
    runtime.submit(text, image);
  });
  bind('capture', ['panel'], captureDisplay);
  bind('discard', ['panel'], () => { attachment = undefined; });
  bind('choose', ['panel'], (id, option) => runtime.choose(id, option));
  bind('cancel', ['panel'], () => runtime.cancel());
  bind('settings', ['panel'], input => {
    const pending = saveQueue.then(() => saveConnection(input));
    saveQueue = pending.catch(() => {});
    return pending.then(() => ({ ok: true }), error => ({ ok: false, message: error.message }));
  });
}

app.on('before-quit', () => { quitting = true; clearTimeout(bubbleTimer); runtime?.dispose(); });
app.on('will-quit', () => globalShortcut.unregisterAll());
if (process.env.YHAGENT_USER_DATA_DIR) {
  const dataDir = resolve(process.env.YHAGENT_USER_DATA_DIR);
  mkdirSync(dataDir, { recursive: true });
  app.setPath('userData', dataDir);
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openPanel);
  void app.whenReady().then(async () => {
    settingsPath = join(app.getPath('userData'), 'connection.json');
    config = await loadSettings();
    runtime = new PetRuntime(config.url ? connectYHagent(config) : demoAdapter, publish);
    bindIpc();
    createWindows();
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
    tray.setToolTip('小小轩');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开会话', click: openPanel },
      { label: '退出小小轩', click: () => app.quit() },
    ]));
    tray.on('click', openPanel);
    const hasShortcut = globalShortcut.register('CommandOrControl+Shift+Space', openPanel);
    if (!hasShortcut) console.warn('小小轩快捷键 Ctrl+Shift+Space 已被占用。');
  }).catch(error => {
    console.error('小小轩启动失败：', error);
    app.exit(1);
  });
}
