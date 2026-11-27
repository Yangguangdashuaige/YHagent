import { app, BrowserWindow, clipboard, desktopCapturer, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, screen, Tray } from 'electron';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PetRuntime } from './runtime.mjs';
import { checkYHagent, connectYHagent, demoAdapter, normalizeEndpoint } from './yhagent.mjs';
import { availableSpeech, OfflineSpeech } from './speech.mjs';
import { BilibiliLive, credentials } from './bilibili.mjs';
import { ObsOverlay } from './overlay.mjs';
import { ConversationJournal } from './journal.mjs';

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
let journal;
let quitting = false;
let saveQueue = Promise.resolve();
let bubbleTimer;
let capturing = false;
let attachment;
let voiceGeneration = 0;
let voiceReply = 0;
let overlayReply = 0;
let lastLiveWake = 0;
let liveState = { phase: 'stopped', message: '直播连接已停止', overlayUrl: '', events: [] };
const overlay = new ObsOverlay();
const modelsDir = process.env.YHAGENT_MODELS_DIR || (app.isPackaged ? join(process.resourcesPath, 'speech-models') :
  fileURLToPath(new URL('../.models/', import.meta.url)));
const speech = new OfflineSpeech(modelsDir);
const live = new BilibiliLive({
  status(phase, message) {
    liveState = { ...liveState, phase, message };
    publish();
  },
  events(event) {
    liveState.events = [event, ...liveState.events].slice(0, 15);
    overlay.broadcast(event);
    if (!config.gaming && config.liveReply && event.kind === 'LIVE_OPEN_PLATFORM_DM' &&
        /小小轩/.test(event.text) && Date.now() - lastLiveWake > 15_000) {
      lastLiveWake = Date.now();
      runtime.observeLive(event);
    }
    publish();
  },
});

function displayState(snapshot = runtime.snapshot()) {
  return {
    ...snapshot,
    connection: { url: config.url, connected: Boolean(config.url), hasToken: Boolean(config.token) },
    preferences: { gaming: config.gaming, narration: config.narration, liveReply: config.liveReply },
    speech: availableSpeech(modelsDir),
    live: { ...liveState, saved: Boolean(config.live), appId: config.live?.appId ?? '' },
  };
}

function stopNarration() {
  voiceGeneration++;
  if (panel && !panel.isDestroyed()) panel.webContents.send('pet:audio', null);
}

function narration(reply) {
  if (quitting || config.gaming || !config.narration || reply?.status !== 'done' || !reply.text || voiceReply === reply.id) return;
  voiceReply = reply.id;
  const generation = voiceGeneration;
  void speech.speak(reply.text).then(audio => {
    if (audio && generation === voiceGeneration && panel && !panel.isDestroyed() && !quitting) {
      panel.webContents.send('pet:audio', audio);
    }
  }).catch(() => {});
}

function publish(snapshot) {
  const state = displayState(snapshot);
  if (!state.active) journal?.remember(config.url, runtime.archive());
  for (const window of [pet, panel, bubble]) {
    if (window && !window.isDestroyed()) window.webContents.send('pet:update', state);
  }
  const reply = state.messages.at(-1);
  if (reply?.status === 'done' && reply.text && overlayReply !== reply.id) {
    overlayReply = reply.id;
    if (config.liveReply) overlay.broadcast({ label: '小小轩', name: '', text: reply.text.slice(0, 300) });
  }
  narration(reply);
  if (!bubble || capturing || config.gaming || quitting) return;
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
  let storedLive;
  if (stored.live && safeStorage.isEncryptionAvailable()) {
    try {
      storedLive = credentials(JSON.parse(safeStorage.decryptString(Buffer.from(stored.live, 'base64'))));
    } catch { /* A stale credential can be replaced in the Live tab. */ }
  }
  return { url, token, live: storedLive, gaming: stored.gaming === true,
    narration: stored.narration === true, liveReply: stored.liveReply === true };
}

async function storeSettings(next) {
  const stored = { url: next.url, gaming: next.gaming, narration: next.narration, liveReply: next.liveReply };
  if (next.token || next.live) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据存储暂时不可用。');
    if (next.token) stored.token = safeStorage.encryptString(next.token).toString('base64');
    if (next.live) stored.live = safeStorage.encryptString(JSON.stringify(next.live)).toString('base64');
  }
  await writeFile(settingsPath + '.tmp', JSON.stringify(stored), { mode: 0o600 });
  await rename(settingsPath + '.tmp', settingsPath);
  config = next;
}

function connectionInput(input) {
  if (!input || typeof input.url !== 'string' || typeof input.token !== 'string' ||
      input.url.length > 2048 || input.token.length > 4096) throw new Error('连接信息无效。');
  const url = input.url.trim() ? normalizeEndpoint(input.url) : '';
  const token = url ? (input.token.trim() || (url === config.url ? config.token : '')) : '';
  return { url, token };
}

async function saveConnection(input) {
  const { url, token } = connectionInput(input);
  const changed = url !== config.url;
  await storeSettings({ ...config, url, token });
  if (changed) attachment = undefined;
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
  if (!panel || capturing || config.gaming) return;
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
    if (!quitting && !config.gaming) {
      pet.showInactive();
      openPanel();
    }
  }
}

function createWindows() {
  const work = screen.getPrimaryDisplay().workArea;
  const webPreferences = { preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
    autoplayPolicy: 'no-user-gesture-required' };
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
  pet.once('ready-to-show', () => { if (!config.gaming) pet.showInactive(); });
  panel.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      panel.hide();
    }
  });
  const session = panel.webContents.session;
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(webContents === panel.webContents && !config.gaming && permission === 'media' &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
  });
  session.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    return webContents === panel.webContents && !config.gaming && permission === 'media' && details.mediaType === 'audio';
  });
  void pet.loadFile(html, { query: { view: 'pet' } });
  void panel.loadFile(html, { query: { view: 'panel' } });
  void bubble.loadFile(html, { query: { view: 'bubble' } });
}

function configureTray() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开会话', enabled: !config.gaming, click: openPanel },
    { label: '游戏免打扰', type: 'checkbox', checked: config.gaming,
      click: item => { void serialize(() => setPreferences({ gaming: item.checked })); } },
    { label: '退出小小轩', click: () => app.quit() },
  ]));
  globalShortcut.unregisterAll();
  if (!config.gaming && !globalShortcut.register('CommandOrControl+Shift+Space', openPanel)) {
    console.warn('小小轩快捷键 Ctrl+Shift+Space 已被占用。');
  }
}

async function setPreferences(input) {
  const next = { ...config };
  for (const field of ['gaming', 'narration', 'liveReply']) {
    if (typeof input?.[field] === 'boolean') next[field] = input[field];
  }
  const gamingChanged = next.gaming !== config.gaming;
  const narrationChanged = next.narration !== config.narration;
  await storeSettings(next);
  if (gamingChanged) {
    if (config.gaming) {
      attachment = undefined;
      runtime.dispose();
      panel.webContents.send('pet:voice-stop');
      for (const window of [pet, panel, bubble]) window.hide();
    } else if (!capturing) {
      pet.showInactive();
    }
    configureTray();
  }
  if (config.gaming || !config.narration) stopNarration();
  if (narrationChanged && config.narration) voiceReply = runtime.snapshot().messages.at(-1)?.id;
  publish();
}

function serialize(handler) {
  const pending = saveQueue.then(handler);
  saveQueue = pending.catch(() => {});
  return pending.then(() => ({ ok: true }), error => ({ ok: false, message: error.message }));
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
  bind('touch', ['pet'], () => { if (!config.gaming) runtime.touch(); });
  bind('close', ['panel'], () => panel.hide());
  bind('send', ['panel'], text => {
    if (config.gaming) return;
    stopNarration();
    const image = config.url ? attachment : undefined;
    attachment = undefined;
    runtime.submit(text, image);
  });
  bind('capture', ['panel'], captureDisplay);
  bind('discard', ['panel'], () => { attachment = undefined; });
  bind('choose', ['panel'], (id, option) => { stopNarration(); runtime.choose(id, option); });
  bind('cancel', ['panel'], () => { stopNarration(); runtime.cancel(); });
  bind('settings', ['panel'], input => serialize(() => saveConnection(input)));
  bind('connection-test', ['panel'], async input => {
    try {
      const connection = connectionInput(input);
      return { ok: true, model: await checkYHagent(connection) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
  bind('preferences', ['panel'], input => serialize(() => setPreferences(input)));
  bind('voice-begin', ['panel'], () => {
    if (config.gaming || !availableSpeech(modelsDir).asr) return false;
    stopNarration();
    runtime.cancel();
    return true;
  });
  bind('voice-recognize', ['panel'], async samples => {
    try {
      if (config.gaming) throw new Error('游戏免打扰已启用。');
      return { ok: true, text: await speech.recognize(samples) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
  bind('live-start', ['panel'], input => serialize(async () => {
    const liveConfig = input ? credentials(input) : config.live;
    if (!liveConfig) throw new Error('没有已保存的 B 站凭据。');
    if (input) await storeSettings({ ...config, live: liveConfig });
    await live.start(liveConfig);
  }));
  bind('live-stop', ['panel'], () => serialize(() => live.stop()));
  bind('overlay-start', ['panel'], () => serialize(async () => {
    liveState.overlayUrl = await overlay.start();
    publish();
  }));
  bind('overlay-stop', ['panel'], () => serialize(async () => {
    await overlay.stop();
    liveState.overlayUrl = '';
    publish();
  }));
  bind('overlay-copy', ['panel'], () => {
    if (liveState.overlayUrl) clipboard.writeText(liveState.overlayUrl);
  });
}

app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  clearTimeout(bubbleTimer);
  runtime?.dispose();
  stopNarration();
  void Promise.allSettled([speech.dispose(), live.stop(), overlay.stop(), journal?.flush()]).finally(() => app.quit());
});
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
    journal = new ConversationJournal(join(app.getPath('userData'), 'conversation.json'));
    const saved = await journal.load();
    if (saved.scope !== config.url) saved.history = [];
    runtime = new PetRuntime(config.url ? connectYHagent(config) : demoAdapter, publish, saved);
    voiceReply = overlayReply = runtime.snapshot().messages.at(-1)?.id;
    bindIpc();
    createWindows();
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
    tray.setToolTip('小小轩');
    configureTray();
    tray.on('click', openPanel);
  }).catch(error => {
    console.error('小小轩启动失败：', error);
    app.exit(1);
  });
}
