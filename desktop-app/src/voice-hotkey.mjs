import { createRequire } from 'node:module';

export const DEFAULT_VOICE_BINDING = Object.freeze({ code: 'KeyV', ctrl: true, alt: true });
const MODIFIERS = { ctrl: [0x11, 'Ctrl'], alt: [0x12, 'Alt'], shift: [0x10, 'Shift'], meta: [0x5b, 'Win'] };
const KEYS = {
  Space: [0x20, 'Space'], Enter: [0x0d, 'Enter'], Tab: [0x09, 'Tab'], Backquote: [0xc0, '`'],
  Minus: [0xbd, '-'], Equal: [0xbb, '='], BracketLeft: [0xdb, '['], BracketRight: [0xdd, ']'],
  Backslash: [0xdc, '反斜杠'], Semicolon: [0xba, ';'], Quote: [0xde, "'"],
  Comma: [0xbc, ','], Period: [0xbe, '.'], Slash: [0xbf, '/'],
  ControlLeft: [0xa2, '左 Ctrl'], ControlRight: [0xa3, '右 Ctrl'], AltLeft: [0xa4, '左 Alt'], AltRight: [0xa5, '右 Alt'],
  ShiftLeft: [0xa0, '左 Shift'], ShiftRight: [0xa1, '右 Shift'],
};
const require = createRequire(import.meta.url);
let keyState;

function keyEntry(code) {
  if (typeof code !== 'string') return null;
  if (/^Key[A-Z]$/.test(code)) return [code.charCodeAt(3), code.slice(3)];
  if (/^Digit[0-9]$/.test(code)) return [code.charCodeAt(5), code.slice(5)];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return [0x6f + Number(code.slice(1)), code];
  if (/^Numpad[0-9]$/.test(code)) return [0x60 + Number(code.slice(-1)), '小键盘 ' + code.slice(-1)];
  return Object.hasOwn(KEYS, code) ? KEYS[code] : null;
}

export function normalizeVoiceBinding(value) {
  if (!keyEntry(value?.code)) return null;
  const own = value.code.startsWith('Control') ? 'ctrl' : value.code.startsWith('Alt') ? 'alt' :
    value.code.startsWith('Shift') ? 'shift' : '';
  const result = { code: value.code };
  for (const modifier of Object.keys(MODIFIERS)) {
    if (value[modifier] === true && modifier !== own) result[modifier] = true;
  }
  return result;
}

export function describeVoiceBinding(binding) {
  return [...Object.entries(MODIFIERS).filter(([name]) => binding[name]).map(([, key]) => key[1]), keyEntry(binding.code)[1]].join('+');
}

function windowsKeyReader() {
  if (!keyState) {
    const user32 = require('koffi').load('user32.dll');
    keyState = user32.func('short __stdcall GetAsyncKeyState(int virtualKey)');
  }
  return keyState;
}

export function windowsMouseDown() {
  const read = windowsKeyReader();
  return ((read(0x01) | read(0x02)) & 0x8000) !== 0;
}

export function windowsVoiceChord(binding = DEFAULT_VOICE_BINDING) {
  const read = windowsKeyReader();
  const down = key => (read(key) & 0x8000) !== 0;
  const key = keyEntry(binding.code)[0];
  const modifiers = Object.keys(MODIFIERS).filter(name => binding[name]);
  return () => down(key) && modifiers.every(name => name === 'meta' ? down(0x5b) || down(0x5c) : down(MODIFIERS[name][0]));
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
