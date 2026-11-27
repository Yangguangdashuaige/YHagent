const byId = id => document.getElementById(id);
const bridge = window.pet;
const view = new URL(location.href).searchParams.get('view');
const mountFigure = host => host.append(byId('figure').content.cloneNode(true));

if (view === 'pet') {
  document.body.classList.add('transparent');
  byId('pet-view').hidden = false;
  const target = byId('pet-target');
  const button = byId('pet-touch');
  mountFigure(button);
  let interactive = false;
  function setPointer(over) {
    if (over === interactive) return;
    interactive = over;
    void bridge.pointer(over);
  }
  document.addEventListener('mousemove', event => {
    const bounds = target.getBoundingClientRect();
    setPointer(event.clientX >= bounds.left && event.clientX < bounds.right &&
      event.clientY >= bounds.top && event.clientY < bounds.bottom);
  });
  document.documentElement.addEventListener('mouseleave', () => setPointer(false));
  button.addEventListener('click', () => {
    button.classList.remove('poked');
    requestAnimationFrame(() => button.classList.add('poked'));
    void bridge.touch();
  });
  byId('pet-open').addEventListener('click', () => { void bridge.open(); });
  const showState = state => { target.classList.toggle('busy', state.active); };
  bridge.onState(showState);
  void bridge.state().then(showState);
} else if (view === 'bubble') {
  document.body.classList.add('transparent');
  byId('bubble-view').hidden = false;
  const showText = state => {
    const reply = state.messages.at(-1);
    byId('bubble-text').textContent = reply?.role === 'assistant' ? reply.text : '';
  };
  bridge.onState(showText);
  void bridge.state().then(showText);
} else {
  byId('panel-view').hidden = false;
  mountFigure(byId('avatar'));
  mountFigure(byId('hero'));
  const tabs = [...document.querySelectorAll('[data-tab]')];
  const messageList = byId('messages');
  const messageScroll = byId('message-scroll');
  const eventList = byId('event-list');
  const prompt = byId('prompt');
  const urlField = byId('url');
  const tokenField = byId('token');
  const status = byId('settings-status');
  const eventTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hourCycle: 'h23' });
  const rows = new Map();
  let latest;
  let frame = 0;
  let previousEvents = '';
  let previousConnection;
  let saving = false;
  let capturing = false;

  function selectTab(name) {
    for (const tab of tabs) {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      byId(tab.dataset.tab).hidden = !selected;
    }
    if (name === 'chat') {
      messageScroll.scrollTop = messageScroll.scrollHeight;
      prompt.focus();
    }
  }

  function send(text) {
    if (capturing || (!text.trim() && byId('attachment').hidden)) return;
    void bridge.send(text);
    clearAttachment();
    prompt.value = '';
    prompt.focus();
  }

  function clearAttachment() {
    byId('attachment').hidden = true;
    byId('preview').removeAttribute('src');
  }

  function renderMessages(state) {
    const nearBottom = messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight < 70;
    const ids = new Set(state.messages.map(message => message.id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      row.element.remove();
      rows.delete(id);
    }
    byId('welcome').hidden = state.messages.length > 0;
    for (const message of state.messages) {
      let row = rows.get(message.id);
      if (!row) {
        const element = document.createElement('li');
        element.className = 'message ' + message.role;
        const text = document.createElement('div');
        const details = document.createElement('div');
        details.className = 'answer-details';
        const options = document.createElement('div');
        options.className = 'options';
        const note = document.createElement('small');
        element.append(text, details, options, note);
        messageList.append(element);
        row = { element, text, details, options, note };
        rows.set(message.id, row);
      }
      const text = message.text || (message.status === 'running' ? '处理中…' : '');
      if (row.text.textContent !== text) row.text.textContent = text;
      const details = message.details || '';
      if (row.details.textContent !== details) row.details.textContent = details;
      row.details.hidden = !details;
      const note = message.error || (message.status === 'cancelled' ? '已停止' : '');
      if (row.note.textContent !== note) row.note.textContent = note;
      row.note.hidden = !note;
      const key = JSON.stringify(message.options ?? []);
      if (row.key !== key) {
        row.key = key;
        row.options.replaceChildren(...(message.options ?? []).map(option => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = option;
          button.addEventListener('click', () => { void bridge.choose(message.id, option); });
          return button;
        }));
      }
    }
    if (nearBottom) messageScroll.scrollTop = messageScroll.scrollHeight;
    byId('stop').hidden = !state.active;
  }

  function render(state) {
    const connection = state.connection;
    byId('connection').textContent = connection.connected ? 'YHagent 服务' : '本地演示';
    byId('connection').classList.toggle('configured', connection.connected);
    byId('capture').hidden = !connection.connected;
    if (connection.url !== previousConnection) {
      if (previousConnection !== undefined) {
        void bridge.discard();
        clearAttachment();
      }
      previousConnection = connection.url;
      urlField.value = connection.url;
    }
    tokenField.placeholder = connection.hasToken ? '已保存 · 留空沿用' : '填写服务端令牌';
    renderMessages(state);
    const eventKey = JSON.stringify(state.events);
    if (eventKey !== previousEvents) {
      previousEvents = eventKey;
      byId('event-empty').hidden = state.events.length > 0;
      eventList.replaceChildren(...state.events.map(item => {
        const row = document.createElement('li');
        const time = document.createElement('time');
        const label = document.createElement('span');
        time.textContent = eventTime.format(new Date(item.time));
        label.textContent = item.text;
        row.dataset.kind = item.kind;
        row.append(time, label);
        return row;
      }));
    }
  }

  function receive(state) {
    latest = state;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render(latest);
    });
  }

  async function save(connection) {
    if (saving) return;
    saving = true;
    status.textContent = '';
    try {
      const result = await bridge.save(connection);
      status.textContent = result.ok ? (connection.url.trim() ? '已保存连接。' : '已切换到本地演示。') : result.message;
      if (result.ok) tokenField.value = '';
    } finally {
      saving = false;
    }
  }

  for (const tab of tabs) tab.addEventListener('click', () => selectTab(tab.dataset.tab));
  byId('hide-panel').addEventListener('click', () => { void bridge.close(); });
  byId('stop').addEventListener('click', () => { void bridge.cancel(); });
  byId('capture').addEventListener('click', async () => {
    if (capturing) return;
    capturing = true;
    const note = byId('capture-status');
    note.hidden = true;
    try {
      const result = await bridge.capture();
      if (result.ok) {
        byId('preview').src = result.image;
        byId('attachment').hidden = false;
      } else {
        note.textContent = result.message;
        note.hidden = false;
      }
      prompt.focus();
    } finally {
      capturing = false;
    }
  });
  byId('discard').addEventListener('click', () => { void bridge.discard(); clearAttachment(); });
  byId('compose').addEventListener('submit', event => { event.preventDefault(); send(prompt.value); });
  prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send(prompt.value);
    }
  });
  document.querySelectorAll('[data-start]').forEach(button => button.addEventListener('click', () => send(button.dataset.start)));
  byId('settings-form').addEventListener('submit', event => {
    event.preventDefault();
    void save({ url: urlField.value, token: tokenField.value });
  });
  byId('demo').addEventListener('click', () => { void save({ url: '', token: '' }); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') void bridge.close();
  });
  bridge.onState(receive);
  void bridge.state().then(receive);
}
