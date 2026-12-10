import { app, BrowserWindow, clipboard, desktopCapturer, ipcMain, Menu, nativeImage, safeStorage, screen, session, shell, Tray } from 'electron';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { PetRuntime } from './runtime.mjs';
import { accountMemories, checkDesktopYHagent, connectDesktopYHagent, demoAdapter, desktopAction, normalizeEndpoint, tracePageURL } from './yhagent.mjs';
import { availableSpeech, OfflineSpeech } from './speech.mjs';
import { BilibiliLive, credentials } from './bilibili.mjs';
import { BilibiliDirectLive, BILI_WEB_PARTITION, biliWebSession } from './bilibili-direct.mjs';
import { BILI_HOME, createBiliLoginWindow } from './bilibili-login.mjs';
import { biliRoomURL, cropRect, LiveSourceRouter } from './live-sources.mjs';
import { parseWindowComments, pixelCrop, WindowOcrLive, WindowsOcr } from './window-live.mjs';
import { ObsOverlay } from './overlay.mjs';
import { ConversationJournal } from './journal.mjs';
import { allowsAudioPermission, DEFAULT_VOICE_BINDING, describeVoiceBinding, normalizeVoiceBinding, voiceTransitions, windowsMouseDown, windowsVoiceChord } from './voice-hotkey.mjs';
import { VoiceTranscript } from './transcript.mjs';
import { bubbleSize, placeBubble } from './bubble-placement.mjs';
import { PetMotion } from './pet-motion.mjs';
import { normalizeStation, petPositionCommand, stationAt, stationLabel } from './pet-station.mjs';

const html = fileURLToPath(new URL('./index.html', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const icon = fileURLToPath(new URL('./mark.png', import.meta.url));
let pet;
let motion;
let motionTimer;
let systemReducedMotion = false;
let motionContext;
let draggingPet;
let petPointerRegion;
let petAcceptsPointer = false;
let pendingDragStation;
let lastPetting = 0;
let voiceHost;
let bubble;
let settingsWindow;
let settingsReady = false;
let settingsTab = 'settings';
let bubbleAnchor;
let lastBubbleBounds;
let tray;
let config;
let settingsPath;
let runtime;
let journal;
let serverSession;
let liveServerSession;
let biliLoginWindow;
let loadoutDraft;
let quitting = false;
let saveQueue = Promise.resolve();
let bubbleTimer;
let timedBubbleReply;
let capturing = false;
let attachment;
let voiceTimer;
let voiceHotkeyError = '';
let editingVoiceBinding = false;
let transcriptTimer;
let voiceGeneration = 0;
let voiceReply = 0;
let overlayReply = 0;
let livePublishTimer;
let liveState = { mode: '', phase: 'stopped', message: '直播连接已停止', overlayUrl: '', events: [], received: 0 };
const overlay = new ObsOverlay();
const modelsDir = process.env.YHAGENT_MODELS_DIR || (app.isPackaged ? join(process.resourcesPath, 'speech-models') :
  fileURLToPath(new URL('../.models/', import.meta.url)));
const speech = new OfflineSpeech(modelsDir);
const voiceStages = { microphone: '麦克风就绪', sample: '收到音频', preview: '首段转录', release: '松开说话键', ready: '转录完成', error: '录音失败' };
const voiceFailures = {
  short: '录音太短，按住说话后再松开。', silent: '没有录到清晰的语音。',
  permission: '麦克风权限被拒绝，请检查 Windows 隐私设置。', missing: '找不到可用的麦克风。',
  starting: '麦克风还没准备好，请再试一次。', asr: '本地语音识别失败。', empty: '没有识别到语音。',
};
const transcript = new VoiceTranscript(samples => speech.recognize(samples), () => {
  if (!runtime) return;
  runtime.setVoicePriority(transcript.blocksLive);
  publish();
},
  (stage, elapsed) => runtime?.noteVoice(voiceStages[stage], elapsed));
const live = new LiveSourceRouter({
  factories: {
    official: callbacks => new BilibiliLive(callbacks),
    web: callbacks => new BilibiliDirectLive({ ...callbacks, ...biliWebSession(session.fromPartition(BILI_WEB_PARTITION)) }),
    window: callbacks => new WindowOcrLive({ ...callbacks, capture: captureLiveRegion }),
  },
  status(phase, message, mode) {
    liveState = { ...liveState, mode, phase, message };
    if (phase === 'stopped' || phase === 'error') runtime?.stopLive();
    clearTimeout(livePublishTimer);
    livePublishTimer = undefined;
    publish();
  },
  events(event) {
    liveState.events = [event, ...liveState.events].slice(0, 15);
    overlay.broadcast(event);
    if (['danmaku', 'LIVE_OPEN_PLATFORM_DM'].includes(event.kind)) {
      liveState.received++;
      if (!quitting && !config.gaming && config.liveReply && config.url) runtime.observeLive(event);
    }
    // Keep every event for the reply buffer without flooding renderers with IPC.
    livePublishTimer ??= setTimeout(() => { livePublishTimer = undefined; publish(); }, 60);
  },
});

function displayState(snapshot = runtime.snapshot()) {
  return {
    ...snapshot,
    connection: { url: config.url, connected: Boolean(config.url), hasToken: Boolean(config.token) },
    preferences: { gaming: config.gaming, narration: config.narration, liveReply: config.liveReply,
      voiceHotkey: config.voiceHotkey, screenRead: config.screenRead, figure: config.figure,
      patrol: config.patrol && !config.station, motionMode: config.motionMode,
      stationLabel: config.station ? stationLabel(config.station.position) : '' },
    petPose: motion?.pose,
    voiceHotkey: { label: describeVoiceBinding(config.voiceBinding), supported: process.platform === 'win32', error: voiceHotkeyError },
    voicePreview: transcript.snapshot(),
    speech: availableSpeech(modelsDir),
    live: { ...liveState, saved: Boolean(config.live), appId: config.live?.appId ?? '', windowSupported: process.platform === 'win32' },
  };
}

async function liveWindowSources(thumbnailSize = { width: 0, height: 0 }) {
  if (process.platform !== 'win32') throw new Error('直播窗口 OCR 仅支持 Windows。');
  return desktopCapturer.getSources({ types: ['window'], thumbnailSize });
}

function checkLiveWindowId(id) {
  if (typeof id !== 'string' || !/^window:[^\s]{1,70}$/u.test(id)) throw new Error('请选择直播软件窗口。');
  return id;
}

async function liveWindowThumbnail(id, width, height) {
  checkLiveWindowId(id);
  const source = (await liveWindowSources({ width, height })).find(entry => entry.id === id);
  if (!source || source.thumbnail.isEmpty()) throw new Error('窗口画面不可用，请确认直播软件窗口未最小化。');
  return source.thumbnail;
}

async function captureLiveRegion(id, region) {
  const frame = await liveWindowThumbnail(id, 1920, 1200);
  return frame.crop(pixelCrop(frame.getSize(), region)).toPNG();
}

function stopNarration() {
  voiceGeneration++;
  sendToVoiceHost('pet:audio', null);
}

function sendToVoiceHost(channel, ...args) {
  if (voiceHost && !voiceHost.isDestroyed()) voiceHost.webContents.send(channel, ...args);
}

function isChatVisible() {
  return settingsTab === 'chat' && settingsWindow && !settingsWindow.isDestroyed() &&
    settingsWindow.isVisible() && !settingsWindow.isMinimized();
}

function narration(reply) {
  if (quitting || config.gaming || !config.narration || reply?.status !== 'done' || !reply.text || voiceReply === reply.id) return;
  voiceReply = reply.id;
  // Keep replies completed during voice input in the chat without replaying them later.
  if (transcript.blocksLive) return;
  const generation = voiceGeneration;
  void speech.speak(reply.text).then(audio => {
    if (audio && generation === voiceGeneration && !quitting) sendToVoiceHost('pet:audio', audio);
  }).catch(() => {});
}

function publish(snapshot) {
  const state = displayState(snapshot);
  motionContext = state;
  if (!state.active) rememberConversation();
  for (const window of [pet, bubble, settingsWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send('pet:update', state);
  }
  const reply = state.messages.at(-1);
  if (reply?.source === 'live' && reply.status === 'done' && reply.text && overlayReply !== reply.id) {
    overlayReply = reply.id;
    if (config.liveReply && !config.gaming && !quitting) {
      overlay.broadcast({ label: '小小轩', name: '', text: reply.text.slice(0, 300) });
    }
  }
  narration(reply);
  if (!bubble || capturing || config.gaming || quitting) return;
  const answering = reply?.status === 'running';
  if (isChatVisible() || (!state.voicePreview && !answering && (!reply?.text || reply.status === 'cancelled'))) {
    clearTimeout(bubbleTimer);
    bubble.hide();
    return;
  }
  if (state.voicePreview || answering) {
    clearTimeout(bubbleTimer);
    timedBubbleReply = undefined;
  } else {
    if (timedBubbleReply === reply.id) return;
    timedBubbleReply = reply.id;
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => bubble.hide(), 10_000);
  }
  snapBubble();
  if (!bubble.isVisible()) bubble.showInactive();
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
  return { url, token, live: storedLive, gaming: false,
    narration: stored.narration === true, liveReply: stored.liveReply === true,
    figure: stored.figure === 'robot' ? 'robot' : stored.figure === 'operator' ? 'operator' : 'puff',
    patrol: stored.patrol !== false,
    station: Object.hasOwn(stored, 'station') ? normalizeStation(stored.station) : undefined,
    motionMode: ['full', 'reduced'].includes(stored.motionMode) ? stored.motionMode : 'system',
    voiceHotkey: stored.voiceHotkey === true, screenRead: stored.screenRead === true,
    voiceBinding: normalizeVoiceBinding(stored.voiceBinding) ?? DEFAULT_VOICE_BINDING };
}

async function storeSettings(next) {
  const stored = { url: next.url, narration: next.narration, liveReply: next.liveReply,
    voiceHotkey: next.voiceHotkey, screenRead: next.screenRead, voiceBinding: next.voiceBinding,
    figure: next.figure, patrol: next.patrol, motionMode: next.motionMode, station: next.station ?? null };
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
  const changed = url !== config.url || token !== config.token;
  if (!changed) return;
  runtime.cancel();
  await storeSettings({ ...config, url, token });
  attachment = undefined;
  serverSession = undefined;
  liveServerSession = undefined;
  loadoutDraft = undefined;
  runtime.setAdapter(onlineAdapter(), { clearConversation: true });
  publish();
}

const workbenchPages = ['chat', 'settings', 'live', 'loadout', 'events'];

function selectWorkbenchPage(tab) {
  if (!workbenchPages.includes(tab) || settingsTab === tab) return;
  const leavingChat = settingsTab === 'chat';
  settingsTab = tab;
  if (leavingChat && transcript.cancelPanelInput() && settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('pet:voice-stop');
  }
  if (tab === 'chat') bubble?.hide();
}

function openSettings(tab = 'settings') {
  if (quitting || config.gaming) return;
  selectWorkbenchPage(tab);
  const show = window => {
    if (window.isDestroyed() || window !== settingsWindow || quitting) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (settingsReady) window.webContents.send('pet:settings-tab', settingsTab);
    if (isChatVisible()) bubble?.hide();
  };
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    show(settingsWindow);
    return;
  }
  const window = new BrowserWindow({
    title: '小小轩', width: 760, height: 720, minWidth: 480, minHeight: 420,
    frame: true, show: false, autoHideMenuBar: true, backgroundColor: '#231a2b', icon,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  settingsWindow = window;
  settingsReady = false;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  if (process.platform === 'win32') window.setContentProtection(true);
  const onHidden = () => {
    attachment = undefined;
    if (transcript.cancelPanelInput() && !window.isDestroyed()) window.webContents.send('pet:voice-stop');
    if (editingVoiceBinding) {
      editingVoiceBinding = false;
      if (!quitting) configureVoiceHotkey();
    }
    if (!quitting) publish();
  };
  window.on('hide', onHidden);
  window.once('closed', () => {
    if (settingsWindow === window) {
      settingsWindow = undefined;
      settingsReady = false;
      onHidden();
    }
  });
  window.once('ready-to-show', () => show(window));
  void window.loadFile(html, { query: { view: 'settings', tab: settingsTab } })
    .then(() => {
      if (window.isDestroyed() || settingsWindow !== window) return;
      settingsReady = true;
      show(window);
    })
    .catch(error => {
      if (!window.isDestroyed()) {
        console.error('小小轩设置窗口加载失败：', error);
        window.destroy();
      }
    });
}

function snapBubble() {
  if (!bubble) return;
  const anchor = pet.getBounds();
  const area = screen.getDisplayMatching(anchor).workArea;
  const { side, tail, bounds } = placeBubble(anchor, area);
  if (!lastBubbleBounds || Object.keys(bounds).some(field => bounds[field] !== lastBubbleBounds[field])) {
    bubble.setBounds(bounds);
    lastBubbleBounds = bounds;
  }
  if (side === bubbleAnchor?.side && tail === bubbleAnchor.tail) return;
  bubbleAnchor = { side, tail };
  bubble.webContents.send('pet:bubble-anchor', bubbleAnchor);
}

function conversationScope() {
  if (!config.url || !config.token) return config.url;
  return createHash('sha256').update(config.url).update('\0').update(config.token).digest('hex');
}

function rememberConversation() {
  journal?.remember(conversationScope(), { ...runtime.archive(), serverSession, liveServerSession, loadoutDraft });
}

async function saveServerSession(id, source, scope) {
  if (scope !== conversationScope()) throw new Error('连接设置已切换。');
  if (!/^sess_[a-f0-9]{32}$/.test(id)) throw new Error('服务没有签发有效的会话。');
  const session = source === 'live' ? (liveServerSession ??= id) : (serverSession ??= id);
  rememberConversation();
  await journal.flush();
  return session;
}

function onlineAdapter() {
  if (!config.url) return demoAdapter;
  const scope = conversationScope();
  const online = connectDesktopYHagent({
    ...config,
    clientVersion: app.getVersion(),
    getSession: source => scope === conversationScope() ? (source === 'live' ? liveServerSession : serverSession) : undefined,
    saveSession: (id, source) => saveServerSession(id, source, scope),
    allowScreen: () => config.screenRead && !config.gaming,
    allowMotion: canMovePet,
  });
  return input => input.source === 'touch' ? demoAdapter(input) : online(input);
}

function normalizeLoadout(input) {
  if (!input || !Number.isSafeInteger(input.minimum) || input.minimum < 1500 || input.minimum > 780000 ||
      (input.cash_budget !== undefined && (!Number.isSafeInteger(input.cash_budget) || input.cash_budget < 0 || input.cash_budget > 1_000_000_000)) ||
      !Array.isArray(input.owned) || input.owned.length > 36 || !Array.isArray(input.locked) || input.locked.length > 16) return;
  if (!input.owned.every(name => typeof name === 'string' && name.trim() && name.length <= 80) ||
      !input.locked.every(row => typeof row?.type === 'string' && row.type.trim() && row.type.length <= 40 &&
        typeof row.name === 'string' && row.name.trim() && row.name.length <= 80)) return;
  return { minimum: input.minimum, cash_budget: input.cash_budget, owned: input.owned.map(name => name.trim()),
    locked: input.locked.map(row => ({ type: row.type.trim(), name: row.name.trim() })) };
}

function canOpenSource(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && Boolean(url.hostname);
  } catch { return false; }
}

async function screenImage(display, signal) {
  if (capturing) throw new Error('正在读取另一张截图。');
  if (config.gaming || !config.url) throw new Error('当前不可读取屏幕。');
  signal?.throwIfAborted();
  capturing = true;
  try {
    const ratio = Math.min(1, 1600 / display.size.width, 1000 / display.size.height);
    const thumbnailSize = { width: Math.max(1, Math.round(display.size.width * ratio)), height: Math.max(1, Math.round(display.size.height * ratio)) };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    signal?.throwIfAborted();
    if (config.gaming || quitting) throw new Error('当前不可读取屏幕。');
    const source = sources.find(item => item.display_id === String(display.id)) ??
      (sources.length === 1 ? sources[0] : undefined);
    if (!source || source.thumbnail.isEmpty()) throw new Error('没有取得当前屏幕的截图。');
    return 'data:image/jpeg;base64,' + source.thumbnail.toJPEG(85).toString('base64');
  } finally {
    capturing = false;
  }
}

async function readScreenForAgent(signal) {
  if (!config.screenRead) throw new Error('请先在设置中允许按需读取屏幕。');
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const image = await screenImage(display, signal);
  return config.screenRead ? image : undefined;
}

async function captureDisplay() {
  try {
    const url = config.url;
    if (!isChatVisible()) throw new Error('请在会话页截图。');
    const image = await screenImage(screen.getDisplayMatching(settingsWindow.getBounds()));
    if (config.url !== url) return { ok: false, message: '连接已切换，请重新截图。' };
    attachment = image;
    return { ok: true, image };
  } catch (error) {
    return { ok: false, message: error.message || '截图失败，请检查系统屏幕录制权限。' };
  }
}

function createWindows() {
  const work = screen.getPrimaryDisplay().workArea;
  const webPreferences = { preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
    autoplayPolicy: 'no-user-gesture-required' };
  pet = new BrowserWindow({
    width: 158, height: 156, x: work.x + work.width - 185, y: work.y + work.height - 169,
    transparent: true, frame: false, hasShadow: false, resizable: false, skipTaskbar: true,
    alwaysOnTop: true, focusable: false, show: false, webPreferences, icon,
  });
  voiceHost = new BrowserWindow({
    width: 240, height: 160, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { ...webPreferences, backgroundThrottling: false },
  });
  bubble = new BrowserWindow({
    ...bubbleSize, transparent: true, frame: false, hasShadow: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true, resizable: false,
    show: false, paintWhenInitiallyHidden: true, webPreferences,
  });
  for (const window of [pet, bubble, voiceHost]) {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    if (process.platform === 'win32') window.setContentProtection(true);
  }
  pet.setIgnoreMouseEvents(true, { forward: true });
  pet.webContents.on('context-menu', () => {
    if (canMovePet() && !draggingPet) Menu.buildFromTemplate(petMenuTemplate()).popup({ window: pet });
  });
  bubble.setIgnoreMouseEvents(true);
  snapBubble();
  motion = new PetMotion({
    bounds: () => pet.getBounds(),
    area: bounds => screen.getDisplayMatching(bounds).workArea,
    cursor: () => screen.getCursorScreenPoint(),
    moveWindow: (x, y) => {
      pet.setPosition(x, y);
      if (bubble.isVisible()) snapBubble();
    },
    showPose: pose => pet.webContents.send('pet:pose', pose),
    onDrag: () => runtime.touch('drag'),
  });
  const fitPets = () => {
    if (quitting || pet.isDestroyed()) return;
    if (!parkPet(true)) motion.fit();
    if (bubble.isVisible()) snapBubble();
  };
  screen.on('display-metrics-changed', fitPets);
  screen.on('display-removed', fitPets);
  screen.on('display-added', fitPets);
  pet.on('closed', () => {
    clearInterval(motionTimer);
    screen.off('display-metrics-changed', fitPets);
    screen.off('display-removed', fitPets);
    screen.off('display-added', fitPets);
  });
  motionTimer = setInterval(updatePetMotion, 16);
  motionTimer.unref();
  const showInitialPet = () => {
    if (quitting || config.gaming || pet.isDestroyed() || pet.isVisible()) return;
    if (!parkPet(true)) motion.enter(performance.now(), reducePetMotion());
    pet.showInactive();
  };
  pet.once('ready-to-show', showInitialPet);
  const appSession = voiceHost.webContents.session;
  const canRecord = contents => !config.gaming && (contents === voiceHost?.webContents ||
    (contents === settingsWindow?.webContents && isChatVisible()));
  appSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(Boolean(canRecord(webContents)) && allowsAudioPermission(permission, details, true));
  });
  appSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    return Boolean(canRecord(webContents)) && allowsAudioPermission(permission, details);
  });
  void pet.loadFile(html, { query: { view: 'pet' } }).then(showInitialPet)
    .catch(error => console.error('小小轩桌宠加载失败：', error));
  void voiceHost.loadFile(html, { query: { view: 'voice' } })
    .catch(error => console.error('小小轩语音窗口加载失败：', error));
  void bubble.loadFile(html, { query: { view: 'bubble' } })
    .catch(error => console.error('小小轩回复气泡加载失败：', error));
}

function canMovePet() {
  return pet && !pet.isDestroyed() && pet.isVisible() && !config.gaming && !capturing && !quitting;
}

function reducePetMotion() {
  return config.motionMode === 'reduced' || (config.motionMode === 'system' && systemReducedMotion);
}

function currentPetDisplay() {
  return screen.getDisplayMatching(pet.getBounds());
}

function parkPet(interrupt = false) {
  const station = pendingDragStation ?? config.station;
  if (!station || draggingPet) return false;
  const current = currentPetDisplay();
  const display = current.id === station.displayId ? current :
    screen.getAllDisplays().find(item => item.id === station.displayId) ?? current;
  motion.park(station.position, display.workArea, interrupt);
  return true;
}

function syncPetPointer(enabled) {
  let hit = Boolean(draggingPet);
  if (enabled && !hit && petPointerRegion) {
    const bounds = pet.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const { x, y, width, height } = petPointerRegion;
    const localX = cursor.x - bounds.x;
    const localY = cursor.y - bounds.y;
    hit = localX >= x && localX < x + width && localY >= y && localY < y + height;
  }
  if (hit === petAcceptsPointer) return;
  petAcceptsPointer = hit;
  pet.setIgnoreMouseEvents(!hit, { forward: true });
}

function touchPet() {
  if (!canMovePet() || draggingPet) return;
  motion.act(performance.now(), ['hop']);
  runtime.touch();
}

function finishPetDrag(now, cancelled, notify = false) {
  const press = draggingPet;
  if (!press) return;
  draggingPet = undefined;
  const moved = motion.endDrag(now, reducePetMotion() || Boolean(config.station), cancelled);
  if (moved && !cancelled && config.station) {
    const station = stationAt(pet.getBounds(), currentPetDisplay(), 'here');
    if (station) {
      pendingDragStation = station;
      void serialize(async () => {
        if (!config.station) return;
        await storeSettings({ ...config, station });
        publish();
      }).then(() => { if (pendingDragStation === station) pendingDragStation = undefined; });
    }
  }
  if (notify) pet.webContents.send('pet:drag-ended');
  syncPetPointer(Boolean(canMovePet()));
  if (!cancelled && !moved && press.from === 'body') touchPet();
}

function updatePetMotion() {
  const voice = motionContext?.voicePreview;
  const reply = motionContext?.messages.at(-1);
  const talking = bubble.isVisible() || (motionContext?.active && Boolean(reply?.text));
  const pose = voice ? 'listen' : talking ? 'talk' : motionContext?.active ? 'thinking' : undefined;
  const enabled = Boolean(canMovePet());
  const now = performance.now();
  if (draggingPet) {
    if (!enabled) finishPetDrag(now, true, true);
    else if (draggingPet.checkNative) {
      try {
        if (windowsMouseDown()) draggingPet.releasedAt = undefined;
        else if (draggingPet.releasedAt === undefined) draggingPet.releasedAt = now;
        else if (now - draggingPet.releasedAt >= 55) finishPetDrag(now, false, true);
      } catch {
        draggingPet.checkNative = false;
      }
    }
  }
  motion.tick(now, {
    enabled, roam: config.patrol && !config.station, quiet: Boolean(pose || settingsWindow?.isVisible()), pose, reduced: reducePetMotion(),
  });
  if (enabled && !motion.translating) parkPet();
  syncPetPointer(enabled);
}

function requestPetMotion(action) {
  if (!canMovePet() || draggingPet) return false;
  if (action?.type === 'resume' || action?.type === 'stay' || (action?.type === 'move' && config.station)) {
    let message;
    return serialize(async () => {
      if (!canMovePet() || draggingPet) throw new Error('桌宠现在无法调整驻停位置。');
      if (action.type === 'resume') {
        await setPreferences({ patrol: true });
        message = '恢复巡逻了。';
        return;
      }
      const station = stationAt(pet.getBounds(), currentPetDisplay(), action.to);
      if (!station) throw new Error('这个驻停位置无效。');
      await storeSettings({ ...config, station });
      if (canMovePet() && !draggingPet &&
          (action.to === 'here' || !motion.move(performance.now(), station.position, 'walk', reducePetMotion(), true))) {
        parkPet(true);
      }
      configureTray();
      publish();
      message = '记住了。我会在' + stationLabel(station.position) + '待着。说「恢复巡逻」就可以让我继续走动。';
    }).then(result => result.ok ? { ok: true, message } : result);
  }
  const now = performance.now();
  if (action?.type === 'dash') return config.station ?
    { ok: false, message: '正在驻停，恢复巡逻后就能冲刺。' } : motion.dash(now, reducePetMotion());
  if (action?.type === 'move') return motion.move(now, action.to, action.mode, reducePetMotion());
  return action?.type === 'act' && motion.act(now, action.actions);
}

function configureVoiceHotkey() {
  clearInterval(voiceTimer);
  voiceTimer = undefined;
  transcript.cancel();
  sendToVoiceHost('pet:voice-stop');
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('pet:voice-stop');
  voiceHotkeyError = '';
  if (process.platform !== 'win32' || !config.voiceHotkey || config.gaming || editingVoiceBinding || !availableSpeech(modelsDir).asr) return;
  const dispatch = voiceTransitions(pressed => sendToVoiceHost('pet:voice-key', pressed));
  try {
    const voiceChord = windowsVoiceChord(config.voiceBinding);
    voiceTimer = setInterval(() => {
      if (voiceHost && !voiceHost.isDestroyed() && !voiceHost.webContents.isLoading()) dispatch(voiceChord());
    }, 35);
    voiceTimer.unref();
  } catch {
    voiceHotkeyError = '无法读取系统快捷键。仍可使用面板内的录音按钮。';
  }
}

function petMenuTemplate() {
  return [
    ...[['会话', 'chat'], ['设置', 'settings'], ['直播', 'live'], ['配装', 'loadout'], ['事件', 'events']]
      .map(([label, tab]) => ({ label, click: () => openSettings(tab) })),
    { type: 'separator' },
    { label: '沿任务栏巡逻', type: 'checkbox', enabled: !config.gaming, checked: config.patrol && !config.station,
      click: item => { void serialize(() => setPreferences({ patrol: item.checked })); } },
    { label: '游戏免打扰', type: 'checkbox', checked: config.gaming,
      click: item => { void serialize(() => setPreferences({ gaming: item.checked })); } },
    { label: '退出小小轩', click: () => app.quit() },
  ];
}

function configureTray() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示桌宠', click: revealPet },
    { label: '游戏免打扰', type: 'checkbox', checked: config.gaming,
      click: item => { void serialize(() => setPreferences({ gaming: item.checked })); } },
    { label: '退出小小轩', click: () => app.quit() },
  ]));
}

function revealPet() {
  if (!pet || pet.isDestroyed() || quitting) return;
  if (config.gaming) {
    void serialize(() => setPreferences({ gaming: false }));
    return;
  }
  if (!parkPet(true)) motion.fit();
  pet.showInactive();
}

async function setPreferences(input) {
  const next = { ...config };
  for (const field of ['gaming', 'narration', 'liveReply', 'voiceHotkey', 'screenRead', 'patrol']) {
    if (typeof input?.[field] === 'boolean') next[field] = input[field];
  }
  if (['puff', 'operator', 'robot'].includes(input?.figure)) next.figure = input.figure;
  if (input?.patrol === true) next.station = null;
  if (['system', 'full', 'reduced'].includes(input?.motionMode)) next.motionMode = input.motionMode;
  if (input && Object.hasOwn(input, 'voiceBinding')) {
    next.voiceBinding = input.voiceBinding === null ? DEFAULT_VOICE_BINDING : normalizeVoiceBinding(input.voiceBinding);
    if (!next.voiceBinding) throw new Error('请选择字母、数字、功能键或常用按键。');
  }
  const gamingChanged = next.gaming !== config.gaming;
  const narrationChanged = next.narration !== config.narration;
  const liveReplyDisabled = config.liveReply && !next.liveReply;
  const patrolChanged = next.patrol !== config.patrol || next.station !== config.station;
  const hotkeyChanged = next.voiceHotkey !== config.voiceHotkey || next.voiceBinding !== config.voiceBinding;
  await storeSettings(next);
  if (liveReplyDisabled) runtime.stopLive();
  if (gamingChanged) {
    if (config.gaming) {
      attachment = undefined;
      runtime.dispose();
      sendToVoiceHost('pet:voice-stop');
      for (const window of [pet, settingsWindow, bubble]) if (window && !window.isDestroyed()) window.hide();
    } else if (!capturing) {
      parkPet(true);
      pet.showInactive();
    }
  }
  if (gamingChanged || hotkeyChanged || patrolChanged) configureTray();
  if (gamingChanged || hotkeyChanged) configureVoiceHotkey();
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
    const host = event.sender === pet?.webContents ? 'pet' : event.sender === voiceHost?.webContents ? 'voice' :
      event.sender === bubble?.webContents ? 'bubble' : event.sender === settingsWindow?.webContents ? 'settings' : '';
    if (!allowed.includes(host) || event.senderFrame !== event.sender.mainFrame) return;
    return handler(...args);
  });
}

function bindIpc() {
  bind('state', ['pet', 'bubble', 'settings'], () => displayState());
  bind('reply-rendered', ['settings', 'bubble'], id => runtime.markRendered(id));
  bind('figure-texture', ['pet'], kind => {
    const path = kind === 'puff' ? './art/puff/idle.png' : kind === 'operator' ? './art/rain-operator/idle.png' : null;
    return path ? readFile(new URL(path, import.meta.url), 'base64') : null;
  });
  bind('bubble-anchor', ['bubble'], () => bubbleAnchor);
  bind('pointer-region', ['pet'], region => {
    const bounds = pet.getBounds();
    if (!region || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(region[key]) && region[key] >= 0) ||
        region.x + region.width > bounds.width + 1 || region.y + region.height > bounds.height + 1) return;
    petPointerRegion = region;
    syncPetPointer(Boolean(canMovePet()));
  });
  bind('touch', ['pet'], touchPet);
  bind('petting', ['pet'], () => {
    const now = performance.now();
    if (!canMovePet() || draggingPet || motionContext?.active || motionContext?.voicePreview ||
        now - lastPetting < 1800) return;
    lastPetting = now;
    if (!bubble.isVisible()) motion.act(now, ['happy']);
  });
  bind('drag', ['pet'], (active, from, mouse) => {
    if (active === true && (from === 'body' || from === 'grip') && canMovePet() && !draggingPet) {
      draggingPet = { from, checkNative: process.platform === 'win32' && mouse === true };
      syncPetPointer(true);
      motion.beginDrag(performance.now(), 5);
    } else if (active === false) {
      finishPetDrag(performance.now(), from === true);
    }
  });
  bind('reduced-motion', ['pet'], value => { systemReducedMotion = value === true; });
  bind('motion', ['settings'], requestPetMotion);
  bind('settings-close', ['settings'], () => settingsWindow?.close());
  bind('settings-tab', ['settings'], selectWorkbenchPage);
  bind('send', ['settings'], text => {
    if (config.gaming || !isChatVisible()) return;
    transcript.cancel();
    stopNarration();
    const image = config.url ? attachment : undefined;
    attachment = undefined;
    runtime.submit(text, image);
  });
  bind('capture', ['settings'], captureDisplay);
  bind('discard', ['settings'], () => { attachment = undefined; });
  bind('choose', ['settings'], (id, option) => { transcript.cancel(); stopNarration(); runtime.choose(id, option); });
  bind('cancel', ['settings'], () => { transcript.cancel(); stopNarration(); runtime.cancel(); });
  bind('open-source', ['settings'], async (id, index) => {
    if (!Number.isSafeInteger(index) || index < 0) return;
    const source = runtime.snapshot().messages.find(message => message.id === id)?.sources?.[index];
    if (canOpenSource(source?.url)) await shell.openExternal(source.url);
  });
  bind('feedback', ['settings'], async (id, rating) => {
    const reply = runtime.snapshot().messages.find(message => message.id === id);
    if (!config.url || !reply?.traceId || !reply.sessionId || reply.status !== 'done' || ![1, -1].includes(rating)) {
      return { ok: false, error: '当前回答暂不能反馈。' };
    }
    try {
      await desktopAction(config, 'feedback', { trace_id: reply.traceId, session_id: reply.sessionId, rating });
      runtime.markFeedback(id, rating);
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  bind('open-trace', ['settings'], async id => {
    if (!config.url) return;
    const reply = id === undefined ? undefined : runtime.snapshot().messages.find(message => message.id === id && message.role === 'assistant');
    if (id !== undefined && !reply?.traceId) return;
    const target = tracePageURL(config.url, reply?.traceId);
    if (target) await shell.openExternal(target);
  });
  bind('loadout-draft', ['settings'], () => loadoutDraft);
  bind('memory', ['settings'], async (method, key, value) => {
    if (!config.url || !config.token || !['GET', 'PUT', 'DELETE'].includes(method)) return { ok: false, error: '请使用账号令牌连接。' };
    if (method !== 'GET' && (typeof key !== 'string' || !/^[a-z0-9_]{1,64}$/.test(key) ||
        (method === 'PUT' && (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 200)))) {
      return { ok: false, error: '名称限小写英文字母、数字和下划线，内容最多 200 字节。' };
    }
    const scope = conversationScope();
    try {
      const result = await accountMemories(config, method, method === 'GET' ? undefined : key, value);
      if (scope !== conversationScope()) throw new Error('连接设置已切换。');
      return { ok: true, memories: result };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  bind('loadout-compare', ['settings'], async input => {
    const constraints = normalizeLoadout(input);
    if (!constraints) return { ok: false, error: '请检查门槛、现金上限和锁定项。' };
    if (!config.url) return { ok: false, error: '连接 YHagent 后可查询配装报价。' };
    const scope = conversationScope();
    const connection = config;
    loadoutDraft = constraints;
    rememberConversation();
    try {
      const id = serverSession ?? await saveServerSession((await desktopAction(connection, 'session', {})).session_id, 'user', scope);
      const result = await desktopAction(connection, 'loadout', { session_id: id, constraints });
      if (scope !== conversationScope()) throw new Error('连接设置已切换。');
      return { ok: true, result };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  bind('settings', ['settings'], input => serialize(() => saveConnection(input)));
  bind('connection-test', ['settings'], async input => {
    try {
      const connection = connectionInput(input);
      return { ok: true, model: await checkDesktopYHagent(connection) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
  bind('preferences', ['settings'], input => serialize(() => setPreferences(input)));
  bind('voice-binding-edit', ['settings'], active => {
    if (editingVoiceBinding === (active === true)) return;
    editingVoiceBinding = active === true;
    configureVoiceHotkey();
  });
  bind('voice-begin', ['settings', 'voice'], source => {
    if (config.gaming || editingVoiceBinding || !availableSpeech(modelsDir).asr ||
        !(source === 'shortcut' ? config.voiceHotkey : source === 'button' && isChatVisible())) return 0;
    clearTimeout(transcriptTimer);
    stopNarration();
    return transcript.begin(source);
  });
  bind('voice-preview', ['settings', 'voice'], (samples, id) => transcript.preview(id, samples));
  bind('voice-stage', ['settings', 'voice'], (id, stage) => {
    if (stage === 'microphone' || stage === 'sample' || stage === 'release') return transcript.stage(id, stage);
    if (Object.hasOwn(voiceFailures, stage) && transcript.fail(id, voiceFailures[stage])) {
      clearTimeout(transcriptTimer);
      transcriptTimer = setTimeout(() => transcript.cancel(id), 2800);
    }
  });
  bind('voice-end', ['settings', 'voice'], id => { if (Number.isSafeInteger(id)) transcript.cancel(id); });
  bind('voice-recognize', ['settings', 'voice'], async (samples, _source, id) => {
    try {
      const result = await transcript.finish(id, samples);
      if (!result || config.gaming || transcript.snapshot()?.id !== id) throw new Error('录音已取消。');
      const { text, source } = result;
      if (text && source === 'shortcut' && config.voiceHotkey) {
        runtime.submit(text, undefined, { spoken: true, timing: transcript.timing(id) });
        transcript.releasePriority(id);
        transcriptTimer = setTimeout(() => transcript.cancel(id), 1200);
        return { ok: true, text, sent: true };
      }
      if (text && source === 'button' && isChatVisible()) {
        transcript.keepDraft(id);
        return { ok: true, text, draft: true };
      }
      transcript.releasePriority(id);
      return { ok: true, text };
    } catch (error) {
      transcript.releasePriority(id);
      return { ok: false, message: error.message };
    }
  });
  bind('live-start', ['settings'], input => serialize(async () => {
    const mode = input?.mode ?? 'official';
    let liveConfig;
    if (mode === 'official') {
      liveConfig = input?.saved || !input ? config.live : credentials(input);
      if (!liveConfig) throw new Error('没有已保存的 B 站凭据。');
      if (input && !input.saved) await storeSettings({ ...config, live: liveConfig });
    } else if (mode === 'web') {
      liveConfig = { room: biliRoomURL(input.room) };
    } else if (mode === 'window') {
      if (process.platform !== 'win32') throw new Error('直播窗口 OCR 仅支持 Windows。');
      liveConfig = { windowId: checkLiveWindowId(input.windowId), region: cropRect(input.region) };
    } else throw new Error('请选择可用的弹幕来源。');
    await live.stop();
    liveState.events = [];
    liveState.received = 0;
    liveServerSession = undefined;
    runtime.stopLive();
    await live.start(mode, liveConfig);
  }));
  bind('live-stop', ['settings'], () => serialize(() => live.stop()));
  bind('live-web-login', ['settings'], async () => {
    if (biliLoginWindow && !biliLoginWindow.isDestroyed()) {
      if (biliLoginWindow.isMinimized()) biliLoginWindow.restore();
      biliLoginWindow.show();
      biliLoginWindow.focus();
      return { ok: true };
    }
    const window = createBiliLoginWindow();
    biliLoginWindow = window;
    window.once('closed', () => { if (biliLoginWindow === window) biliLoginWindow = undefined; });
    try {
      await window.loadURL(BILI_HOME);
    } catch {
      if (!window.isDestroyed()) {
        window.destroy();
        return { ok: false, message: '无法打开 B 站登录页，请检查网络后重试。' };
      }
    }
    return { ok: true };
  });
  bind('live-windows', ['settings'], async () => (await liveWindowSources()).map(({ id, name }) => ({ id, name })));
  bind('live-window-preview', ['settings'], async id => (await liveWindowThumbnail(id, 850, 620)).toDataURL());
  bind('live-window-ocr', ['settings'], async input => {
    const region = cropRect(input?.region);
    const ocr = new WindowsOcr();
    try {
      const { lines, language } = await ocr.recognize(await captureLiveRegion(input.windowId, region));
      return { ok: true, lines: lines.slice(0, 24), comments: parseWindowComments(lines), language };
    } catch (error) {
      return { ok: false, message: error.message };
    } finally { ocr.stop(); }
  });
  bind('overlay-start', ['settings'], () => serialize(async () => {
    liveState.overlayUrl = await overlay.start();
    publish();
  }));
  bind('overlay-stop', ['settings'], () => serialize(async () => {
    await overlay.stop();
    liveState.overlayUrl = '';
    publish();
  }));
  bind('overlay-copy', ['settings'], () => {
    if (liveState.overlayUrl) clipboard.writeText(liveState.overlayUrl);
  });
}

function shutdown(event) {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  clearTimeout(bubbleTimer);
  clearTimeout(livePublishTimer);
  clearInterval(voiceTimer);
  clearInterval(motionTimer);
  clearTimeout(transcriptTimer);
  runtime?.dispose();
  stopNarration();
  void Promise.allSettled([speech.dispose(), live.stop(), overlay.stop(), journal?.flush()]).finally(() => app.quit());
}
if (process.env.YHAGENT_USER_DATA_DIR) {
  const dataDir = resolve(process.env.YHAGENT_USER_DATA_DIR);
  mkdirSync(dataDir, { recursive: true });
  app.setPath('userData', dataDir);
}
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('before-quit', shutdown);
  app.on('second-instance', revealPet);
  void app.whenReady().then(async () => {
    settingsPath = join(app.getPath('userData'), 'connection.json');
    config = await loadSettings();
    journal = new ConversationJournal(join(app.getPath('userData'), 'conversation.json'));
    const storedConversation = await journal.load();
    const saved = storedConversation.scope === conversationScope() ? storedConversation : {};
    serverSession = /^sess_[a-f0-9]{32}$/.test(saved.serverSession) ? saved.serverSession : undefined;
    liveServerSession = /^sess_[a-f0-9]{32}$/.test(saved.liveServerSession) ? saved.liveServerSession : undefined;
    loadoutDraft = normalizeLoadout(saved.loadoutDraft);
    if (config.station === undefined && Array.isArray(saved.messages)) {
      const lastPosition = saved.messages.filter(row => row?.role === 'user' && typeof row.text === 'string')
        .map(row => petPositionCommand(row.text)).findLast(Boolean);
      if (lastPosition?.type === 'stay' && lastPosition.to !== 'here') {
        const station = stationAt({ x: 0, width: 158 }, screen.getPrimaryDisplay(), lastPosition.to);
        if (station) {
          try { await storeSettings({ ...config, station }); }
          catch { config.station = station; }
        }
      }
    }
    runtime = new PetRuntime(onlineAdapter(), publish, saved, {
      readScreen: readScreenForAgent, motion: requestPetMotion,
    });
    timedBubbleReply = voiceReply = overlayReply = runtime.snapshot().messages.at(-1)?.id;
    bindIpc();
    createWindows();
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
    tray.setToolTip('小小轩');
    configureTray();
    configureVoiceHotkey();
    tray.on('click', revealPet);
  }).catch(error => {
    console.error('小小轩启动失败：', error);
    app.exit(1);
  });
}
