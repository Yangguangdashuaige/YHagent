// Runs in an isolated Electron world, only in the live room window. No network or login access.
function readChatPanel() {
  const panel = document.querySelector('#chat-history-list, .chat-history-list, .room-history-list, .danmaku-list');
  const control = document.querySelector('#chat-control-panel, .chat-control-panel, .chat-input-ctnr');
  const login = /登录(?:后|才能|以|即可)?[^。\n]{0,10}(?:查看|接收|观看|发送)弹幕|请先登录/i
    .test(`${panel?.innerText?.slice(-400) ?? ''}\n${control?.innerText?.slice(0, 180) ?? ''}`);
  if (!panel) return { panel: false, login, rows: [] };

  const state = globalThis.__yhagentChatPanel ??= { panel: null, seen: new WeakMap() };
  const baseline = state.panel !== panel;
  if (baseline) {
    state.panel = panel;
    state.seen = new WeakMap();
  }
  const rows = [];
  const items = Array.from(panel.querySelectorAll('.danmaku-item, .chat-item[data-danmaku]')).slice(-120);
  for (const row of items) {
    if (row.matches('[hidden], [aria-hidden="true"]') || row.style.display === 'none') continue;
    const text = (row.getAttribute('data-danmaku') || row.querySelector('.danmaku-item-right, .danmaku-content, .chat-content')?.textContent || '').trim().slice(0, 300);
    if (!text) continue;
    const name = (row.getAttribute('data-uname') || row.getAttribute('data-user-name') ||
      row.querySelector('.user-name, .username, .danmaku-item-left .pointer, .danmaku-item-left')?.textContent || '')
      .trim().replace(/[:：]\s*$/u, '').slice(0, 60);
    const key = JSON.stringify([name, text, row.getAttribute('data-timestamp') || row.getAttribute('data-id')]);
    if (!baseline && state.seen.get(row) !== key) rows.push({ name, text });
    state.seen.set(row, key);
  }
  return { panel: true, login, rows };
}

export const WEB_PANEL_READER = `(${readChatPanel.toString()})()`;
