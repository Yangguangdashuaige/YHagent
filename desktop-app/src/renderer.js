const byId = id => document.getElementById(id);
const bridge = window.pet;
const view = new URL(location.href).searchParams.get('view');
const reportedReplies = new Set();
const pendingReplies = new Set();
function observeVisibleReply(id, node) {
  if (!Number.isSafeInteger(id) || reportedReplies.has(id) || pendingReplies.has(id)) return;
  pendingReplies.add(id);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    pendingReplies.delete(id);
    const box = node.getBoundingClientRect();
    const clip = node.closest('#message-scroll')?.getBoundingClientRect();
    const top = Math.max(0, clip?.top ?? 0);
    const bottom = Math.min(window.innerHeight, clip?.bottom ?? window.innerHeight);
    if (reportedReplies.has(id) || document.hidden || box.height <= 0 || box.bottom <= top || box.top >= bottom || !node.textContent.trim()) return;
    reportedReplies.add(id);
    if (reportedReplies.size > 60) reportedReplies.delete(reportedReplies.values().next().value);
    void bridge.replyRendered(id);
  }));
}
function mountFigure(host, kind = 'puff') {
  if (host.dataset.figure === kind) return;
  const template = byId(kind === 'robot' ? 'figure' : kind === 'operator' ? 'operator-figure' : 'puff-figure');
  host.replaceChildren(template.content.cloneNode(true));
  host.dataset.figure = kind;
}

if (view === 'pet') {
  document.body.classList.add('transparent');
  byId('pet-view').hidden = false;
  const target = byId('pet-target');
  const button = byId('pet-touch');
  mountFigure(button);
  const updateRig = window.createPetRig(target, button, bridge.figureTexture);
  for (const file of ['rain-operator/walk.png', 'rain-operator/actions.png', 'puff/actions.png']) {
    const atlas = new Image();
    atlas.src = 'art/' + file;
    void atlas.decode().catch(() => {});
  }
  let heldPointer;
  let pettingTimer;
  new ResizeObserver(() => {
    const { x, y, width, height } = target.getBoundingClientRect();
    void bridge.pointerRegion({ x, y, width, height });
  }).observe(target);
  button.addEventListener('pointerenter', () => {
    clearTimeout(pettingTimer);
    pettingTimer = setTimeout(() => { if (!heldPointer) void bridge.petting(); }, 180);
  });
  button.addEventListener('pointerleave', () => clearTimeout(pettingTimer));
  button.addEventListener('click', event => { if (event.detail === 0) void bridge.touch(); });
  function startDrag(event) {
    if (event.button !== 0 || heldPointer !== undefined) return;
    const node = event.currentTarget;
    heldPointer = { id: event.pointerId, node };
    node.setPointerCapture(event.pointerId);
    void bridge.drag(true, 'body', event.pointerType === 'mouse');
  }
  function forgetPointer() {
    if (!heldPointer) return;
    const { node, id } = heldPointer;
    heldPointer = undefined;
    if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
  }
  function releasePet(event) {
    if (heldPointer?.id !== event.pointerId) return;
    forgetPointer();
    void bridge.drag(false, event.type === 'pointercancel' || event.type === 'lostpointercapture');
  }
  button.addEventListener('pointerdown', startDrag);
  button.addEventListener('lostpointercapture', releasePet);
  window.addEventListener('pointerup', releasePet, true);
  window.addEventListener('pointercancel', releasePet, true);
  bridge.onDragEnded(forgetPointer);
  window.addEventListener('pointermove', event => {
    if (heldPointer?.id === event.pointerId && event.buttons === 0) releasePet(event);
  }, true);
  let lastPose = -1;
  const showPose = pose => {
    if (!pose || pose.serial <= lastPose) return;
    lastPose = pose.serial;
    if (target.dataset.pose === pose.name) {
      for (const animation of target.getAnimations({ subtree: true })) animation.currentTime = 0;
    }
    target.dataset.pose = pose.name;
    target.dataset.facing = pose.direction < 0 ? 'left' : 'right';
    updateRig();
  };
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let motionMode = 'system';
  function displayMotionPreference() {
    target.toggleAttribute('data-reduced', motionMode === 'reduced' || (motionMode === 'system' && reducedMotion.matches));
    updateRig();
  }
  const showState = state => {
    mountFigure(button, state.preferences?.figure);
    motionMode = state.preferences?.motionMode || 'system';
    displayMotionPreference();
    showPose(state.petPose);
  };
  const sendMotionPreference = () => {
    displayMotionPreference();
    void bridge.reducedMotion(reducedMotion.matches);
  };
  reducedMotion.addEventListener('change', sendMotionPreference);
  sendMotionPreference();
  bridge.onPetPose(showPose);
  bridge.onState(showState);
  void bridge.state().then(showState);
} else if (view === 'bubble') {
  document.body.classList.add('transparent');
  const card = byId('bubble-view');
  card.hidden = false;
  const text = byId('bubble-text');
  const caption = byId('bubble-status');
  const hint = byId('bubble-hint');
  let replyBeingShown;
  const writer = window.createPetTypewriter(value => {
    text.textContent = value;
    if (value) observeVisibleReply(replyBeingShown, text);
  });
  let placement;
  const alignCard = () => {
    if (!placement) return;
    const { side, tail } = placement;
    if (side !== 'left' && side !== 'right') return;
    const height = card.offsetHeight;
    const top = Math.max(8, Math.min(tail + 24 - height, window.innerHeight - height - 8));
    card.style.setProperty('--card-top', top + 'px');
  };
  const placeCard = anchor => {
    if (!anchor) return;
    placement = anchor;
    card.dataset.side = anchor.side;
    card.style.setProperty('--tail', anchor.tail + 'px');
    alignCard();
  };
  const showText = state => {
    const reply = state.messages.at(-1);
    const preview = state.voicePreview;
    card.dataset.kind = preview ? 'voice' : 'reply';
    caption.hidden = !preview;
    if (preview) {
      replyBeingShown = undefined;
      caption.textContent = preview.phase === 'error' ? '录音未完成' : preview.phase === 'ready' ? '已转录' :
        preview.phase === 'recognizing' ? '正在确认转录…' : '正在听…';
      writer.set(preview.text, 'voice:' + preview.id, false);
      text.scrollTop = text.scrollHeight;
      hint.hidden = true;
      return;
    }
    const answering = reply?.role === 'assistant' && reply.status === 'running';
    const answer = reply?.role === 'assistant' ? reply.text : '';
    replyBeingShown = answer ? reply.id : undefined;
    writer.set(answer || (answering ? '正在回答…' : ''), answer ? reply.id : 'waiting', Boolean(answer));
    hint.hidden = !reply?.details;
  };
  new ResizeObserver(alignCard).observe(card);
  window.addEventListener('resize', alignCard);
  bridge.onBubbleAnchor(placeCard);
  void bridge.bubbleAnchor().then(placeCard);
  bridge.onState(showText);
  void bridge.state().then(showText);
} else if (view === 'voice') {
  window.createPetVoice({ bridge, button: byId('hold-to-talk'), prompt: byId('prompt'), status: byId('voice-status'), controls: false });

} else if (view === 'settings') {
  document.body.classList.add('settings-window');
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
  const voice = window.createPetVoice({ bridge, button: byId('hold-to-talk'), prompt, status: byId('voice-status'), background: false });
  const eventTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hourCycle: 'h23' });
  const rows = new Map();
  let latest;
  let frame = 0;
  let previousEvents = '';
  let previousConnection;
  let saving = false;
  let capturing = false;
  let previousLiveEvents = '';
  let lastAppId;
  let binding = false;
  let savingBinding = false;
  let loadedDraft = false;

  function scrollIfFollowing() {
    const following = messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight < 70;
    return () => { if (following) messageScroll.scrollTop = messageScroll.scrollHeight; };
  }

  function selectTab(name, report = true) {
    for (const tab of tabs) {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      byId(tab.dataset.tab).hidden = !selected;
    }
    if (report) void bridge.settingsTab(name);
    if (name === 'chat') {
      messageScroll.scrollTop = messageScroll.scrollHeight;
      prompt.focus();
    }
    if (name === 'loadout' && !loadedDraft) {
      loadedDraft = true;
      void bridge.loadoutDraft().then(draft => {
        if (!draft) return;
        byId('loadout-minimum').value = draft.minimum;
        byId('loadout-budget').value = draft.cash_budget ?? '';
        byId('loadout-owned').value = draft.owned.join('\n');
        byId('loadout-locked').value = draft.locked.map(item => `${item.type}＝${item.name}`).join('\n');
      });
    }
  }

  function send(text) {
    if (capturing || (!text.trim() && byId('attachment').hidden)) return;
    void bridge.send(text);
    voice?.forgetDraft();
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
      row.writer.stop();
      row.detailWriter.stop();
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
        text.className = 'message-text';
        const details = document.createElement('div');
        details.className = 'answer-details';
        const options = document.createElement('div');
        options.className = 'options';
        const note = document.createElement('small');
        const sources = document.createElement('ul');
        sources.className = 'answer-sources';
        const feedback = document.createElement('div');
        feedback.className = 'answer-feedback';
        element.append(text, details, options, sources, note, feedback);
        messageList.append(element);
        row = {
          element, text, details, options, note, sources, feedback,
          writer: window.createPetTypewriter(value => {
            const follow = scrollIfFollowing();
            text.textContent = value;
            follow();
          }),
          detailWriter: window.createPetTypewriter(value => {
            const follow = scrollIfFollowing();
            const lines = value ? value.split(/\r?\n/) : [];
            lines.forEach((line, index) => {
              let item = details.children[index];
              if (!item) {
                item = document.createElement('div');
                item.className = 'detail-line';
                details.append(item);
              }
              if (item.textContent !== line) item.textContent = line;
            });
            while (details.children.length > lines.length) details.lastElementChild.remove();
            follow();
          }),
        };
        rows.set(message.id, row);
      }
      const text = message.text || (message.status === 'running' ? '处理中…' : '');
      const animate = message.role === 'assistant' && message === state.messages.at(-1) && Boolean(message.text) &&
        message.status !== 'cancelled';
      row.writer.set(text, message.text ? message.id : 'waiting', animate);
      const details = message.details || '';
      const prefix = message.text.replace(/…$/, '');
      row.text.hidden = Boolean(prefix && details.startsWith(prefix));
      row.details.hidden = !details;
      row.detailWriter.set(details, message.id, animate);
      if (animate) {
        observeVisibleReply(message.id, row.text.hidden ? row.details : row.text);
      }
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
      const evidenceKey = JSON.stringify(message.sources ?? []);
      if (row.evidenceKey !== evidenceKey) {
        row.evidenceKey = evidenceKey;
        row.sources.replaceChildren(...(message.sources ?? []).map((source, index) => {
          const item = document.createElement('li');
          const caption = [source.source, source.season, source.updated_at, source.stale ? '历史缓存' : ''].filter(Boolean).join(' · ');
          if (source.url.startsWith('https://')) {
            const link = document.createElement('button');
            link.type = 'button';
            link.textContent = source.title;
            link.addEventListener('click', () => { void bridge.openSource(message.id, index); });
            item.append(link);
          } else item.append(document.createTextNode(source.title));
          if (caption) item.append(document.createTextNode(' · ' + caption));
          return item;
        }));
      }
      const canRate = message.status === 'done' && Boolean(message.traceId && message.sessionId && message.text);
      const canTrace = state.connection.connected && message.role === 'assistant' && message.status !== 'running' &&
        /^t_[0-9a-f]{16}$/.test(message.traceId ?? '');
      if ((canRate || canTrace) && row.feedback.childElementCount === 0) {
        const notice = document.createElement('small');
        notice.setAttribute('role', 'status');
        const buttons = [1, -1].map(rating => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = rating === 1 ? '有帮助' : '需改进';
          button.addEventListener('click', async () => {
            if (row.ratingPending) return;
            row.ratingPending = true;
            try {
              const result = await bridge.feedback(message.id, rating);
              notice.textContent = result.ok ? '已反馈' : result.error;
            } finally { row.ratingPending = false; }
          });
          return button;
        });
        const traceLink = document.createElement('button');
        traceLink.type = 'button';
        traceLink.textContent = '查看追踪';
        traceLink.title = '查看详情需要管理员权限';
        traceLink.addEventListener('click', () => { void bridge.openTrace(message.id); });
        row.traceLink = traceLink;
        row.ratingButtons = buttons;
        row.feedback.append(...buttons, traceLink, notice);
      }
      if (row.traceLink) {
        row.traceLink.hidden = !canTrace;
        row.ratingButtons.forEach((button, index) => {
          button.hidden = !canRate;
          button.setAttribute('aria-pressed', String(message.rating === (index === 0 ? 1 : -1)));
        });
      }
    }
    if (nearBottom) messageScroll.scrollTop = messageScroll.scrollHeight;
    byId('stop').hidden = !state.active;
  }

  function render(state) {
    const connection = state.connection;
    byId('connection').textContent = connection.connected ? 'YHagent 服务' : '本地演示';
    byId('connection').classList.toggle('configured', connection.connected);
    byId('trace-overview').disabled = !connection.connected;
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
    const { gaming, narration, liveReply, voiceHotkey, screenRead, patrol, figure, motionMode, stationLabel } = state.preferences;
    mountFigure(byId('avatar'), figure);
    mountFigure(byId('hero'), figure);
    byId('pref-figure').value = figure || 'puff';
    byId('pref-patrol').checked = patrol !== false;
    byId('pet-station-status').hidden = !stationLabel;
    if (stationLabel) byId('pet-station-status').textContent = '已驻停在' + stationLabel + '，重启后恢复。';
    byId('pref-motion-mode').value = motionMode || 'system';
    byId('play-pet-action').disabled = gaming;
    byId('pref-gaming').checked = gaming;
    byId('pref-narration').checked = narration;
    byId('pref-narration').disabled = !state.speech.tts;
    byId('pref-live-reply').checked = liveReply;
    byId('pref-screen-read').checked = screenRead;
    byId('pref-voice-hotkey').checked = voiceHotkey;
    byId('pref-voice-hotkey').disabled = !state.speech.asr || !state.voiceHotkey.supported;
    byId('voice-bind').disabled = !state.voiceHotkey.supported;
    byId('voice-bind-reset').disabled = !state.voiceHotkey.supported;
    byId('voice-hotkey-status').textContent = state.voiceHotkey.error || (gaming ? '游戏免打扰期间暂停。' :
      `按住 ${state.voiceHotkey.label} 说话，松开后识别并发送。`);
    voice?.setAvailable(state.speech.asr && !gaming);
    byId('speech-model-status').textContent = state.speech.asr && state.speech.tts ? '已就绪，音频在本机处理。' :
      '缺少离线语音模型。源码运行时可执行 npm run models 安装。';
    const liveReplyState = gaming ? '游戏免打扰已开启，只收弹幕，不回应。'
      : !liveReply ? '自动回应未开启，只收弹幕。'
      : !state.connection.connected ? '还未连接 YHagent 服务，只收弹幕。'
      : !narration || !state.speech.tts ? '自动回应已开启，出文字但不播音。要听语音，请在设置开启语音朗读并确认模型已就绪。'
      : '自动回应和语音已开启。小小轩会等待一小段时间，挑选值得回复的弹幕。';
    byId('live-reply-status').textContent = liveReplyState;
    renderLive(state.live);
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

  const liveMode = byId('live-mode');
  const liveWindows = byId('live-window-list');
  const liveCanvas = byId('live-window-canvas');
  let liveImage;
  let liveRegion;
  let liveDrag;
  let livePreviewRequest = 0;
  let liveBusy = false;
  let liveOcrBusy = false;

  function liveControls(live = latest?.live) {
    const mode = liveMode.value;
    const connected = ['connecting', 'live', 'reconnecting'].includes(live?.phase);
    for (const choice of ['official', 'web', 'window']) byId(`live-${choice}-fields`).hidden = mode !== choice;
    liveMode.disabled = liveBusy;
    byId('live-connect').textContent = connected && live?.mode !== mode ? '切换到这个来源' : '连接弹幕';
    byId('live-connect').disabled = liveBusy || (connected && live?.mode === mode) || (mode === 'window' && !liveRegion);
    byId('live-resume').hidden = mode !== 'official' || !live?.saved || (connected && live?.mode === 'official');
    byId('live-resume').disabled = liveBusy;
    byId('live-disconnect').hidden = !connected;
    byId('live-disconnect').disabled = liveBusy;
    byId('live-window-preview').disabled = !liveWindows.value;
    byId('live-window-test').disabled = !liveRegion || liveOcrBusy;
  }

  function renderLive(live) {
    byId('live-status').textContent = live.received ? `${live.phase === 'live' ? live.message.replace(/，等待新弹幕。$/, '。') : live.message} 已收到 ${live.received} 条弹幕。` : live.message;
    liveMode.querySelector('[value="window"]').disabled = !live.windowSupported;
    liveControls(live);
    if (lastAppId !== live.appId) {
      lastAppId = live.appId;
      byId('live-app-id').value = live.appId;
    }
    byId('overlay-start').hidden = Boolean(live.overlayUrl);
    byId('overlay-stop').hidden = !live.overlayUrl;
    byId('overlay-copy').hidden = !live.overlayUrl;
    byId('overlay-url').hidden = !live.overlayUrl;
    byId('overlay-url').value = live.overlayUrl;
    const key = JSON.stringify(live.events);
    if (key !== previousLiveEvents) {
      previousLiveEvents = key;
      byId('live-events').replaceChildren(...live.events.map(event => {
        const row = document.createElement('li');
        const kind = document.createElement('time');
        const text = document.createElement('span');
        kind.textContent = event.label;
        text.textContent = `${event.name} ${event.text}`;
        row.append(kind, text);
        return row;
      }));
    }
  }

  async function liveAction(action, failureOnly = false) {
    const note = byId('live-note');
    note.textContent = '';
    try {
      const result = await action();
      if (!result.ok) note.textContent = result.message;
      else if (!failureOnly) note.textContent = '设置已更新。';
      return result.ok;
    } catch { note.textContent = '操作失败，请重试。'; return false; }
  }

  async function changeLiveSource(action) {
    if (liveBusy) return false;
    liveBusy = true;
    liveControls();
    try { return await liveAction(action, true); }
    finally { liveBusy = false; liveControls(); }
  }

  function drawLivePreview() {
    if (!liveImage) return;
    const ctx = liveCanvas.getContext('2d');
    const { width, height } = liveCanvas;
    ctx.drawImage(liveImage, 0, 0, width, height);
    if (liveRegion) {
      const { x, y, width: w, height: h } = liveRegion;
      ctx.fillStyle = 'rgba(49, 197, 197, .22)';
      ctx.strokeStyle = '#62e6e6';
      ctx.lineWidth = 2;
      ctx.fillRect(x * width, y * height, w * width, h * height);
      ctx.strokeRect(x * width, y * height, w * width, h * height);
    }
  }

  function resetLivePreview() {
    livePreviewRequest++;
    liveImage = liveRegion = liveDrag = undefined;
    liveCanvas.hidden = true;
    byId('live-window-result').hidden = true;
    liveControls();
  }

  function cropPoint(event) {
    const bounds = liveCanvas.getBoundingClientRect();
    const fraction = (value, size) => Math.min(1, Math.max(0, value / size));
    return { x: fraction(event.clientX - bounds.left, bounds.width), y: fraction(event.clientY - bounds.top, bounds.height) };
  }

  function updateLiveCrop(event) {
    if (!liveDrag || event.pointerId !== liveDrag.id) return;
    const finish = cropPoint(event);
    liveRegion = { x: Math.min(liveDrag.x, finish.x), y: Math.min(liveDrag.y, finish.y),
      width: Math.abs(liveDrag.x - finish.x), height: Math.abs(liveDrag.y - finish.y) };
    drawLivePreview();
  }

  liveCanvas.addEventListener('pointerdown', event => {
    if (!liveImage || event.button !== 0) return;
    livePreviewRequest++;
    liveCanvas.setPointerCapture(event.pointerId);
    liveDrag = { ...cropPoint(event), id: event.pointerId };
    liveRegion = undefined;
    byId('live-window-result').hidden = true;
    drawLivePreview();
    liveControls();
  });
  liveCanvas.addEventListener('pointermove', updateLiveCrop);
  liveCanvas.addEventListener('pointerup', event => {
    updateLiveCrop(event);
    liveDrag = undefined;
    if (liveRegion && (liveRegion.width < .02 || liveRegion.height < .02)) liveRegion = undefined;
    drawLivePreview();
    liveControls();
  });
  liveCanvas.addEventListener('pointercancel', () => {
    liveDrag = liveRegion = undefined;
    drawLivePreview();
    liveControls();
  });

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
    const changing = connection.url.trim() !== latest?.connection.url || Boolean(connection.token.trim());
    try {
      const result = await bridge.save(connection);
      status.textContent = result.ok ? (connection.url.trim() ? '已保存连接。' : '已切换到本地演示。') : result.message;
      if (result.ok) {
        tokenField.value = '';
        if (changing) {
          loadedDraft = false;
          byId('loadout-form').reset();
          byId('loadout-results').replaceChildren();
          byId('loadout-status').textContent = '';
          byId('memory-list').replaceChildren();
          byId('memory-form').reset();
          byId('memory-status').textContent = '';
          byId('account-memory').open = false;
        }
      }
    } finally {
      saving = false;
    }
  }

  for (const tab of tabs) tab.addEventListener('click', () => selectTab(tab.dataset.tab));
  const showSettingsTab = name => selectTab(tabs.some(tab => tab.dataset.tab === name) ? name : 'settings', false);
  bridge.onSettingsTab(showSettingsTab);
  showSettingsTab(new URL(location.href).searchParams.get('tab'));
  const memoryList = byId('memory-list');
  const memoryStatus = byId('memory-status');
  const memoryForm = byId('memory-form');
  async function refreshMemory() {
    memoryStatus.textContent = '正在读取账号偏好…';
    memoryList.replaceChildren();
    const result = await bridge.memories();
    if (!result.ok) { memoryStatus.textContent = result.error; return; }
    memoryStatus.textContent = result.memories?.length ? '' : '还没有账号偏好。';
    for (const entry of result.memories ?? []) {
      const item = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'control-row';
      const edit = document.createElement('button');
      edit.textContent = '编辑';
      edit.addEventListener('click', () => {
        byId('memory-key').value = entry.key;
        byId('memory-value').value = entry.value;
        byId('memory-value').focus();
      });
      const remove = document.createElement('button');
      remove.textContent = '删除';
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        const result = await bridge.deleteMemory(entry.key);
        if (result.ok) await refreshMemory();
        else { remove.disabled = false; memoryStatus.textContent = result.error; }
      });
      row.append(edit, remove);
      item.append(document.createTextNode(`${entry.key} · ${entry.value}`), row);
      memoryList.append(item);
    }
  }
  byId('account-memory').addEventListener('toggle', event => { if (event.currentTarget.open) void refreshMemory(); });
  memoryForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.submitter ?? memoryForm.querySelector('button');
    button.disabled = true;
    try {
      const result = await bridge.saveMemory(byId('memory-key').value.trim(), byId('memory-value').value.trim());
      if (result.ok) { memoryForm.reset(); await refreshMemory(); }
      else memoryStatus.textContent = result.error;
    } finally { button.disabled = false; }
  });
  byId('loadout-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.submitter ?? byId('loadout-form').querySelector('[type=submit]');
    const note = byId('loadout-status');
    const list = byId('loadout-results');
    const lines = id => byId(id).value.split(/\r?\n/).map(row => row.trim()).filter(Boolean);
    const budget = byId('loadout-budget').value;
    const locked = lines('loadout-locked').map(line => line.split(/[=＝]/u));
    if (locked.some(item => item.length !== 2 || !item.every(part => part.trim()))) {
      note.textContent = '锁定项请写成「部位＝装备全名」，每行一项。';
      return;
    }
    button.disabled = true;
    note.textContent = '正在核对战备和价格…';
    list.replaceChildren();
    try {
      const reply = await bridge.compareLoadout({
        minimum: Number(byId('loadout-minimum').value),
        cash_budget: budget === '' ? undefined : Number(budget),
        owned: lines('loadout-owned'), locked: locked.map(([type, name]) => ({ type, name })),
      });
      if (!reply.ok) { note.textContent = reply.error; return; }
      note.textContent = reply.result.note;
      const number = new Intl.NumberFormat('zh-CN');
      for (const quote of reply.result.quotes) {
        const item = document.createElement('li');
        const heading = document.createElement('strong');
        heading.textContent = `${quote.strategy} · 战备 ${number.format(quote.ready_value)} · 需花 ${number.format(quote.cash_to_spend)}`;
        item.append(heading);
        const caption = document.createElement('p');
        caption.className = 'secondary';
        caption.textContent = [`全购 ${number.format(quote.market_cash)}`, `库存抵扣 ${number.format(quote.owned_savings)}`,
          quote.stale ? '历史缓存' : '', quote.updated_at].filter(Boolean).join(' · ');
        item.append(caption);
        const parts = document.createElement('ul');
        for (const entry of quote.items) {
          const part = document.createElement('li');
          part.textContent = `${entry.type} · ${entry.name} · ${entry.owned ? '已拥有' : number.format(entry.price)}`;
          parts.append(part);
        }
        item.append(parts);
        list.append(item);
      }
    } catch { note.textContent = '无法读取配装报价，请稍后重试。'; }
    finally { button.disabled = false; }
  });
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
  const bindingStatus = byId('voice-bind-status');
  const bindButton = byId('voice-bind');
  function editBinding(active) {
    binding = active;
    bindButton.textContent = active ? '取消录入' : '修改绑定';
    if (active) bindingStatus.textContent = '按下新快捷键，Esc 取消。';
    void bridge.voiceBindingEdit(active);
  }
  async function saveBinding(value) {
    if (savingBinding) return;
    savingBinding = true;
    try {
      const result = await bridge.preferences({ voiceBinding: value });
      bindingStatus.textContent = result.ok ? (value ? '快捷键已保存。' : '已恢复默认快捷键。') : result.message;
      if (result.ok) editBinding(false);
    } finally {
      savingBinding = false;
    }
  }
  const modifierOnly = code => /^(Control|Alt|Shift)(Left|Right)$/.test(code);
  function captureBinding(event) {
    if (!binding) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (savingBinding) return;
    if (event.key === 'Escape') {
      bindingStatus.textContent = '已取消录入。';
      editBinding(false);
    } else if (!event.repeat && (event.type === 'keyup') === modifierOnly(event.code)) {
      void saveBinding({ code: event.code, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey });
    }
  }
  bindButton.addEventListener('click', () => {
    if (binding) bindingStatus.textContent = '已取消录入。';
    editBinding(!binding);
  });
  byId('voice-bind-reset').addEventListener('click', () => { void saveBinding(null); });
  document.addEventListener('keydown', captureBinding, true);
  document.addEventListener('keyup', captureBinding, true);
  window.addEventListener('blur', () => {
    if (!binding) return;
    bindingStatus.textContent = '已取消录入。';
    editBinding(false);
  });
  byId('connection-test').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    status.textContent = '正在测试连接…';
    try {
      const result = await bridge.checkConnection({ url: urlField.value, token: tokenField.value });
      status.textContent = result.ok ? `连接可用 · ${result.model}` : result.message;
    } finally { button.disabled = false; }
  });
  byId('trace-overview').addEventListener('click', () => { void bridge.openTrace(); });
  for (const [id, field] of [
    ['pref-gaming', 'gaming'], ['pref-narration', 'narration'], ['pref-live-reply', 'liveReply'],
    ['pref-voice-hotkey', 'voiceHotkey'], ['pref-screen-read', 'screenRead'], ['pref-patrol', 'patrol'],
  ]) {
    byId(id).addEventListener('change', async event => {
      const checkbox = event.currentTarget;
      const desired = checkbox.checked;
      const result = await bridge.preferences({ [field]: desired });
      if (!result.ok) {
        checkbox.checked = !desired;
        byId(field === 'liveReply' ? 'live-note' : 'settings-status').textContent = result.message;
      }
    });
  }
  for (const [id, field, fallback] of [['pref-figure', 'figure', 'puff'], ['pref-motion-mode', 'motionMode', 'system']]) {
    const setting = byId(id);
    setting.addEventListener('change', async () => {
      const result = await bridge.preferences({ [field]: setting.value });
      if (result.ok) return;
      setting.value = latest?.preferences[field] || fallback;
      byId('pet-action-status').textContent = result.message;
    });
  }
  byId('play-pet-action').addEventListener('click', async () => {
    const selection = byId('pet-action').value;
    const action = selection.startsWith('stay-') ? { type: 'stay', to: selection.slice(5) } :
      selection === 'boost' ? { type: 'dash' } :
      ['left', 'center', 'right'].includes(selection) ?
        { type: 'move', to: selection, mode: selection === 'center' ? 'run' : 'walk' } :
        { type: 'act', actions: [selection] };
    const accepted = await bridge.motion(action);
    byId('pet-action-status').textContent = accepted?.message || (accepted ? '' : '桌宠当前无法执行这个动作。');
  });
  byId('live-form').addEventListener('submit', async event => {
    event.preventDefault();
    const mode = liveMode.value;
    const fields = mode === 'web' ? { mode, room: byId('live-room').value } :
      mode === 'window' ? { mode, windowId: liveWindows.value, region: liveRegion } :
      { mode, appId: byId('live-app-id').value, key: byId('live-key').value,
        secret: byId('live-secret').value, code: byId('live-code').value };
    if (await changeLiveSource(() => bridge.liveStart(fields)) && mode === 'official') {
      for (const id of ['live-key', 'live-secret', 'live-code']) byId(id).value = '';
    }
  });
  liveMode.addEventListener('change', () => { byId('live-note').textContent = ''; liveControls(); });
  byId('live-web-login').addEventListener('click', () => { void liveAction(() => bridge.liveWebLogin(), true); });
  liveWindows.addEventListener('change', resetLivePreview);
  byId('live-window-refresh').addEventListener('click', async () => {
    const note = byId('live-note');
    const previous = liveWindows.value;
    try {
      const windows = await bridge.liveWindows();
      liveWindows.replaceChildren(new Option(windows.length ? '选择直播软件窗口' : '没有可读取的窗口', ''),
        ...windows.map(({ name, id }) => new Option(name, id)));
      if (windows.some(({ id }) => id === previous)) liveWindows.value = previous;
      if (previous !== liveWindows.value) resetLivePreview();
      note.textContent = windows.length ? '选中直播窗口后点「预览并框选」。' : '请先打开直播姬或其他直播软件。';
      liveControls();
    } catch (error) { note.textContent = error.message || '读取窗口列表失败。'; }
  });
  byId('live-window-preview').addEventListener('click', async () => {
    resetLivePreview();
    const request = livePreviewRequest;
    const note = byId('live-note');
    note.textContent = '正在抓取预览…';
    try {
      const image = new Image();
      image.src = await bridge.liveWindowPreview(liveWindows.value);
      await image.decode();
      if (request !== livePreviewRequest) return;
      liveImage = image;
      liveCanvas.width = Math.min(image.naturalWidth, 520);
      liveCanvas.height = Math.max(1, Math.round(image.naturalHeight * liveCanvas.width / image.naturalWidth));
      liveCanvas.hidden = false;
      drawLivePreview();
      note.textContent = '在预览上拖动，框选弹幕文字区域。';
    } catch (error) {
      if (request === livePreviewRequest) note.textContent = error.message || '预览失败。';
    }
  });
  byId('live-window-test').addEventListener('click', async () => {
    if (!liveRegion || liveOcrBusy) return;
    liveOcrBusy = true;
    liveControls();
    const check = byId('live-window-result');
    const request = livePreviewRequest;
    check.hidden = false;
    check.textContent = '正在本地识别…';
    try {
      const result = await bridge.liveWindowOcr({ windowId: liveWindows.value, region: liveRegion });
      if (request !== livePreviewRequest) return;
      if (!result.ok) { check.textContent = result.message; return; }
      const rows = result.comments.map(row => `${row.name}：${row.text}`);
      check.textContent = `${rows.length ? `识别到 ${rows.length} 条候选弹幕` : '没有识别到带昵称的弹幕'}（${result.language || '系统 OCR'}）\n` +
        (rows.join('\n') || result.lines.join('\n') || '请确认框内有文字，或重新框选。');
    } catch (error) {
      if (request === livePreviewRequest) check.textContent = error.message || '识别失败。';
    } finally { liveOcrBusy = false; liveControls(); }
  });
  byId('live-resume').addEventListener('click', () => { void changeLiveSource(() => bridge.liveStart({ mode: 'official', saved: true })); });
  byId('live-disconnect').addEventListener('click', () => { void changeLiveSource(() => bridge.liveStop()); });
  byId('overlay-start').addEventListener('click', () => { void liveAction(() => bridge.overlayStart(), true); });
  byId('overlay-stop').addEventListener('click', () => { void liveAction(() => bridge.overlayStop(), true); });
  byId('overlay-copy').addEventListener('click', async () => {
    await bridge.overlayCopy();
    byId('live-note').textContent = '已复制，可粘贴到 OBS 浏览器源。';
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) void bridge.closeSettings();
  });
  bridge.onState(receive);
  void bridge.state().then(receive);
}
