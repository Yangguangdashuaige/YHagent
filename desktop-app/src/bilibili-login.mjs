import { BrowserWindow } from 'electron';
import { isBilibiliWebURL } from './bilibili-web.mjs';
import { BILI_WEB_PARTITION } from './bilibili-direct.mjs';

export const BILI_HOME = 'https://www.bilibili.com/';

export function createBiliLoginWindow(partition = BILI_WEB_PARTITION) {
  const webPreferences = { partition, sandbox: true, contextIsolation: true, nodeIntegration: false };
  const window = new BrowserWindow({ width: 1050, height: 760, title: '小小轩 · 登录 B 站',
    autoHideMenuBar: true, webPreferences });
  const popups = new Set();
  const secure = contents => {
    contents.on('will-navigate', (event, url) => { if (!isBilibiliWebURL(event.url ?? url)) event.preventDefault(); });
    contents.on('will-redirect', (event, url) => {
      if ((event.isMainFrame ?? true) && !isBilibiliWebURL(event.url ?? url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => isBilibiliWebURL(url) ? {
      action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences },
    } : { action: 'deny' });
    contents.on('did-create-window', child => {
      popups.add(child);
      child.once('closed', () => popups.delete(child));
      secure(child.webContents);
    });
    contents.setAudioMuted(true);
  };
  window.once('closed', () => { for (const child of popups) if (!child.isDestroyed()) child.destroy(); });
  secure(window.webContents);
  const loginSession = window.webContents.session;
  loginSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  loginSession.setPermissionCheckHandler(() => false);
  return window;
}
