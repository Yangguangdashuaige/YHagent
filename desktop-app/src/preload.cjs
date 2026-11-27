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
  onState: callback => { ipcRenderer.on('pet:update', (_, state) => callback(state)); },
});
