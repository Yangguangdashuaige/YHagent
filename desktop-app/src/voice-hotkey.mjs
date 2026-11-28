import { createRequire } from 'node:module';

export const VOICE_HOTKEY = 'Ctrl+Alt+V';
const KEY_CODES = [0x11, 0x12, 0x56];
const require = createRequire(import.meta.url);

export function windowsVoiceChord() {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const keyState = user32.func('short __stdcall GetAsyncKeyState(int virtualKey)');
  return () => KEY_CODES.every(key => (keyState(key) & 0x8000) !== 0);
}

export function voiceTransitions(onChange) {
  let armed = false;
  let held = false;
  return pressed => {
    if (!armed) {
      armed = !pressed;
      return;
    }
    if (held === pressed) return;
    held = pressed;
    onChange(held);
  };
}

export function allowsAudioPermission(permission, details = {}, request = false) {
  if (permission !== 'media' || details.isMainFrame === false) return false;
  if (request && Array.isArray(details.mediaTypes)) return details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio';
  return details.mediaType === undefined || details.mediaType === 'audio' || details.mediaType === 'unknown';
}
