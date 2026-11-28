const { contextBridge, ipcRenderer } = require('electron');

const invoke = (method, ...args) => ipcRenderer.invoke('pet:' + method, ...args);
contextBridge.exposeInMainWorld('pet', {
  state: () => invoke('state'),
  open: () => invoke('open'),
  pointer: over => invoke('pointer', over),
  touch: () => invoke('touch'),
  close: () => invoke('close'),
  send: text => invoke('send', text),
  capture: () => invoke('capture'),
  discard: () => invoke('discard'),
  choose: (id, option) => invoke('choose', id, option),
  cancel: () => invoke('cancel'),
  save: input => invoke('settings', input),
  checkConnection: input => invoke('connection-test', input),
  preferences: input => invoke('preferences', input),
  voiceBegin: source => invoke('voice-begin', source),
  voiceRecognize: (samples, source, id) => invoke('voice-recognize', samples, source, id),
  liveStart: input => invoke('live-start', input),
  liveStop: () => invoke('live-stop'),
  overlayStart: () => invoke('overlay-start'),
  overlayStop: () => invoke('overlay-stop'),
  overlayCopy: () => invoke('overlay-copy'),
  onState: callback => { ipcRenderer.on('pet:update', (_, state) => callback(state)); },
  onAudio: callback => { ipcRenderer.on('pet:audio', (_, audio) => callback(audio)); },
  onVoiceStop: callback => { ipcRenderer.on('pet:voice-stop', () => callback()); },
  onVoiceKey: callback => { ipcRenderer.on('pet:voice-key', (_, pressed) => callback(pressed)); },
});
