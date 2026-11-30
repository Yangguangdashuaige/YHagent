import { app, BrowserWindow, clipboard, desktopCapturer, globalShortcut, ipcMain, Menu, nativeImage, safeStorage, screen, shell, Tray } from 'electron';
import { mkdirSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { PetRuntime } from './runtime.mjs';
import { accountMemories, checkDesktopYHagent, connectDesktopYHagent, demoAdapter, desktopAction, normalizeEndpoint } from './yhagent.mjs';
import { availableSpeech, OfflineSpeech } from './speech.mjs';
import { BilibiliLive, credentials } from './bilibili.mjs';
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
let lastPetTap;
let pendingDragStation;
let lastPetting = 0;
let panel;
let bubble;
let bubbleAnchor;
let lastBubbleBounds;
let tray;
let config;
let settingsPath;
let runtime;
let journal;
let serverSession;
let liveServerSession;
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
let lastLiveWake = 0;
let liveState = { phase: 'stopped', message: '直播连接已停止', overlayUrl: '', events: [] };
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
const transcript = new VoiceTranscript(samples => speech.recognize(samples), () => { if (runtime) publish(); },
  (stage, elapsed) => runtime?.noteVoice(voiceStages[stage], elapsed));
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
    preferences: { gaming: config.gaming, narration: config.narration, liveReply: config.liveReply,
      voiceHotkey: config.voiceHotkey, screenRead: config.screenRead, figure: config.figure,
      patrol: config.patrol && !config.station, motionMode: config.motionMode,
      stationLabel: config.station ? stationLabel(config.station.position) : '' },
    petPose: motion?.pose,
    voiceHotkey: { label: describeVoiceBinding(config.voiceBinding), supported: process.platform === 'win32', error: voiceHotkeyError },
    voicePreview: transcript.snapshot(),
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
  motionContext = state;
  if (!state.active) rememberConversation();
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
  const answering = reply?.status === 'running';
  if (panel.isVisible() || (!state.voicePreview && !answering && (!reply?.text || reply.status === 'cancelled'))) {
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
  return { url, token, live: storedLive, gaming: stored.gaming === true,
    narration: stored.narration === true, liveReply: stored.liveReply === true,
    figure: stored.figure === 'robot' ? 'robot' : stored.figure === 'operator' ? 'operator' : 'puff',
    patrol: stored.patrol !== false,
    station: Object.hasOwn(stored, 'station') ? normalizeStation(stored.station) : undefined,
    motionMode: ['full', 'reduced'].includes(stored.motionMode) ? stored.motionMode : 'system',
    voiceHotkey: stored.voiceHotkey === true, screenRead: stored.screenRead === true,
    voiceBinding: normalizeVoiceBinding(stored.voiceBinding) ?? DEFAULT_VOICE_BINDING };
}

async function storeSettings(next) {
  const stored = { url: next.url, gaming: next.gaming, narration: next.narration, liveReply: next.liveReply,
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
    const image = await screenImage(screen.getDisplayMatching(panel.getBounds()));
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
  panel = new BrowserWindow({
    width: 454, height: 625, minWidth: 300, minHeight: 350,
    transparent: true, frame: false, hasShadow: false, skipTaskbar: true, alwaysOnTop: true,
    show: false, resizable: false, webPreferences: { ...webPreferences, backgroundThrottling: false }, icon,
  });
  bubble = new BrowserWindow({
    ...bubbleSize, transparent: true, frame: false, hasShadow: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true, resizable: false,
    show: false, paintWhenInitiallyHidden: true, webPreferences,
  });
  for (const window of [pet, panel, bubble]) {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    if (process.platform === 'win32') window.setContentProtection(true);
  }
  pet.setIgnoreMouseEvents(true, { forward: true });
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
  pet.once('ready-to-show', () => {
    if (config.gaming) return;
    if (!parkPet(true)) motion.enter(performance.now(), reducePetMotion());
    pet.showInactive();
  });
  panel.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      panel.hide();
    }
  });
  panel.on('hide', () => {
    if (editingVoiceBinding) {
      editingVoiceBinding = false;
      configureVoiceHotkey();
    }
    if (!quitting) publish();
  });
  const session = panel.webContents.session;
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(webContents === panel.webContents && !config.gaming && allowsAudioPermission(permission, details, true));
  });
  session.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    return webContents === panel.webContents && !config.gaming && allowsAudioPermission(permission, details);
  });
  void pet.loadFile(html, { query: { view: 'pet' } });
  void panel.loadFile(html, { query: { view: 'panel' } });
  void bubble.loadFile(html, { query: { view: 'bubble' } });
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
  if (cancelled || moved || press.from !== 'body') {
    lastPetTap = undefined;
    return;
  }
  const point = screen.getCursorScreenPoint();
  touchPet();
  if (lastPetTap && now - lastPetTap.now < 360 && Math.hypot(point.x - lastPetTap.x, point.y - lastPetTap.y) < 8) {
    lastPetTap = undefined;
    openPanel();
  } else {
    lastPetTap = { ...point, now };
  }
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
    enabled, roam: config.patrol && !config.station, quiet: Boolean(pose || panel.isVisible()), pose, reduced: reducePetMotion(),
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
  panel.webContents.send('pet:voice-stop');
  voiceHotkeyError = '';
  if (process.platform !== 'win32' || !config.voiceHotkey || config.gaming || editingVoiceBinding || !availableSpeech(modelsDir).asr) return;
  const dispatch = voiceTransitions(pressed => panel.webContents.send('pet:voice-key', pressed));
  try {
    const voiceChord = windowsVoiceChord(config.voiceBinding);
    voiceTimer = setInterval(() => {
      if (!panel.isDestroyed() && !panel.webContents.isLoading()) dispatch(voiceChord());
    }, 35);
    voiceTimer.unref();
  } catch {
    voiceHotkeyError = '无法读取系统快捷键。仍可使用面板内的录音按钮。';
  }
}

function configureTray() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开会话', enabled: !config.gaming, click: openPanel },
    { label: '沿任务栏巡逻', type: 'checkbox', enabled: !config.gaming, checked: config.patrol && !config.station,
      click: item => { void serialize(() => setPreferences({ patrol: item.checked })); } },
    { label: '游戏免打扰', type: 'checkbox', checked: config.gaming,
      click: item => { void serialize(() => setPreferences({ gaming: item.checked })); } },
    { label: '退出小小轩', click: () => app.quit() },
  ]));
  globalShortcut.unregisterAll();
  const { code, alt, meta } = config.voiceBinding;
  const panelShortcutUsedForVoice = config.voiceHotkey && code === 'Space' && !alt && !meta;
  if (!config.gaming && !panelShortcutUsedForVoice && !globalShortcut.register('CommandOrControl+Shift+Space', openPanel)) {
    console.warn('小小轩快捷键 Ctrl+Shift+Space 已被占用。');
  }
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
  const patrolChanged = next.patrol !== config.patrol || next.station !== config.station;
  const hotkeyChanged = next.voiceHotkey !== config.voiceHotkey || next.voiceBinding !== config.voiceBinding;
  await storeSettings(next);
  if (gamingChanged) {
    if (config.gaming) {
      attachment = undefined;
      runtime.dispose();
      panel.webContents.send('pet:voice-stop');
      for (const window of [pet, panel, bubble]) window.hide();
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
    const host = event.sender === pet?.webContents ? 'pet' : event.sender === panel?.webContents ? 'panel' :
      event.sender === bubble?.webContents ? 'bubble' : '';
    if (!allowed.includes(host) || event.senderFrame !== event.sender.mainFrame) return;
    return handler(...args);
  });
}

function bindIpc() {
  bind('state', ['pet', 'panel', 'bubble'], () => displayState());
  bind('reply-rendered', ['panel', 'bubble'], id => runtime.markRendered(id));
  bind('figure-texture', ['pet'], kind => {
    const path = kind === 'puff' ? './art/puff/idle.png' : kind === 'operator' ? './art/rain-operator/idle.png' : null;
    return path ? readFile(new URL(path, import.meta.url), 'base64') : null;
  });
  bind('bubble-anchor', ['bubble'], () => bubbleAnchor);
  bind('open', ['pet'], openPanel);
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
  bind('motion', ['panel'], requestPetMotion);
  bind('close', ['panel'], () => panel.hide());
  bind('send', ['panel'], text => {
    if (config.gaming) return;
    transcript.cancel();
    stopNarration();
    const image = config.url ? attachment : undefined;
    attachment = undefined;
    runtime.submit(text, image);
  });
  bind('capture', ['panel'], captureDisplay);
  bind('discard', ['panel'], () => { attachment = undefined; });
  bind('choose', ['panel'], (id, option) => { transcript.cancel(); stopNarration(); runtime.choose(id, option); });
  bind('cancel', ['panel'], () => { transcript.cancel(); stopNarration(); runtime.cancel(); });
  bind('open-source', ['panel'], async (id, index) => {
    if (!Number.isSafeInteger(index) || index < 0) return;
    const source = runtime.snapshot().messages.find(message => message.id === id)?.sources?.[index];
    if (canOpenSource(source?.url)) await shell.openExternal(source.url);
  });
  bind('feedback', ['panel'], async (id, rating) => {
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
  bind('open-trace', ['panel'], async id => {
    const reply = runtime.snapshot().messages.find(message => message.id === id);
    if (!config.url || reply?.rating !== -1 || !/^t_[0-9a-f]{16}$/.test(reply.traceId || '')) return;
    const target = new URL(normalizeEndpoint(config.url));
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) return;
    target.pathname = target.pathname.replace(/\/v1\/?$/, '/trace.html');
    target.search = '';
    target.hash = '';
    target.searchParams.set('trace', reply.traceId);
    await shell.openExternal(target.href);
  });
  bind('loadout-draft', ['panel'], () => loadoutDraft);
  bind('memory', ['panel'], async (method, key, value) => {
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
  bind('loadout-compare', ['panel'], async input => {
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
  bind('settings', ['panel'], input => serialize(() => saveConnection(input)));
  bind('connection-test', ['panel'], async input => {
    try {
      const connection = connectionInput(input);
      return { ok: true, model: await checkDesktopYHagent(connection) };
    } catch (error) { return { ok: false, message: error.message }; }
  });
  bind('preferences', ['panel'], input => serialize(() => setPreferences(input)));
  bind('voice-binding-edit', ['panel'], active => {
    if (editingVoiceBinding === (active === true)) return;
    editingVoiceBinding = active === true;
    configureVoiceHotkey();
  });
  bind('voice-begin', ['panel'], source => {
    if (config.gaming || editingVoiceBinding || !availableSpeech(modelsDir).asr || (source === 'shortcut' && !config.voiceHotkey)) return 0;
    clearTimeout(transcriptTimer);
    stopNarration();
    runtime.cancel();
    return transcript.begin(source);
  });
  bind('voice-preview', ['panel'], (samples, id) => transcript.preview(id, samples));
  bind('voice-stage', ['panel'], (id, stage) => {
    if (stage === 'microphone' || stage === 'sample' || stage === 'release') return transcript.stage(id, stage);
    if (Object.hasOwn(voiceFailures, stage) && transcript.fail(id, voiceFailures[stage])) {
      clearTimeout(transcriptTimer);
      transcriptTimer = setTimeout(() => transcript.cancel(id), 2800);
    }
  });
  bind('voice-end', ['panel'], id => { if (Number.isSafeInteger(id)) transcript.cancel(id); });
  bind('voice-recognize', ['panel'], async (samples, _source, id) => {
    try {
      const result = await transcript.finish(id, samples);
      if (!result || config.gaming) throw new Error('录音已取消。');
      const { text, source } = result;
      if (text && source === 'shortcut' && config.voiceHotkey) {
        runtime.submit(text, undefined, { spoken: true, timing: transcript.timing(id) });
        transcriptTimer = setTimeout(() => transcript.cancel(id), 1200);
        return { ok: true, text, sent: true };
      }
      if (text) transcript.cancel(id);
      return { ok: true, text };
    } catch (error) {
      return { ok: false, message: error.message };
    }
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
  clearInterval(voiceTimer);
  clearInterval(motionTimer);
  clearTimeout(transcriptTimer);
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
    voiceReply = overlayReply = runtime.snapshot().messages.at(-1)?.id;
    bindIpc();
    createWindows();
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
    tray.setToolTip('小小轩');
    configureTray();
    configureVoiceHotkey();
    tray.on('click', openPanel);
  }).catch(error => {
    console.error('小小轩启动失败：', error);
    app.exit(1);
  });
}
