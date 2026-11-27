window.createPetVoice = function createPetVoice({ bridge, button, prompt, status }) {
  let stream;
  let recorder;
  let capture;
  let timeout;
  let held = false;
  let busy = false;
  let generation = 0;
  let audio;
  let audioUrl;

  function note(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function stopAudio() {
    audio?.pause();
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audio = undefined;
    audioUrl = undefined;
  }

  function releaseMic() {
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
  }

  async function finalize(current, chunks) {
    if (current !== generation) return;
    if (!chunks.length) { busy = false; note('录音太短，请按住按钮说话。'); return; }
    note('正在本地识别…');
    let context;
    try {
      context = new AudioContext();
      const decoded = await context.decodeAudioData(await new Blob(chunks, { type: 'audio/webm' }).arrayBuffer());
      const samples = Math.min(400_000, Math.floor(decoded.duration * 16000));
      if (samples < 1600) { note('录音太短，请按住按钮说话。'); return; }
      const resample = new OfflineAudioContext(1, samples, 16000);
      const source = resample.createBufferSource();
      source.buffer = decoded;
      source.connect(resample.destination);
      source.start();
      const buffer = await resample.startRendering();
      if (current !== generation) return;
      const pcm = buffer.getChannelData(0);
      let peak = 0;
      for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
      if (peak < 0.008) { note('没有录到清晰的语音。'); return; }
      const result = await bridge.voiceRecognize(pcm);
      if (current !== generation) return;
      if (!result.ok || !result.text) { note(result.message || '没有识别到语音。'); return; }
      prompt.value = (prompt.value ? prompt.value.trimEnd() + ' ' : '') + result.text;
      prompt.value = prompt.value.slice(0, 4000);
      prompt.focus();
      note('语音已转成文字，可编辑后发送。');
    } catch {
      if (current === generation) note('本地语音识别失败。');
    } finally {
      void context?.close().catch(() => {});
      if (current === generation) busy = false;
    }
  }

  async function begin() {
    if (held || busy || button.hidden || button.disabled) return;
    held = true;
    busy = true;
    const current = ++generation;
    note('准备录音…');
    stopAudio();
    try {
      if (!await bridge.voiceBegin()) { busy = false; held = false; note('离线识别暂时不可用。'); return; }
      if (!held || current !== generation) return;
      const microphone = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (!held || current !== generation) {
        microphone.getTracks().forEach(track => track.stop());
        return;
      }
      stream = microphone;
      capture = [];
      recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
      const chunks = capture;
      recorder.addEventListener('dataavailable', event => { if (event.data.size) chunks.push(event.data); });
      recorder.addEventListener('stop', () => { void finalize(current, chunks); }, { once: true });
      recorder.start();
      button.dataset.recording = 'true';
      note('录音中，松开识别。');
      timeout = setTimeout(finish, 25000);
    } catch {
      if (current === generation) {
        releaseMic();
        busy = false;
        held = false;
        note('无法打开麦克风，请检查系统权限。');
      }
    }
  }

  function finish() {
    if (!held) return;
    held = false;
    clearTimeout(timeout);
    delete button.dataset.recording;
    if (recorder?.state === 'recording') recorder.stop();
    else { busy = false; generation++; note('请按住按钮说话。'); }
    recorder = undefined;
    releaseMic();
  }

  function cancel() {
    generation++;
    finish();
    busy = false;
    note('');
  }

  button.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    void begin();
  });
  button.addEventListener('pointerup', finish);
  button.addEventListener('pointercancel', cancel);
  button.addEventListener('keydown', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) void begin();
  });
  button.addEventListener('keyup', event => {
    if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); finish(); }
  });
  window.addEventListener('blur', () => { if (held) cancel(); });
  bridge.onVoiceStop(cancel);
  bridge.onAudio(bytes => {
    stopAudio();
    if (!bytes || held) return;
    audioUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    audio = new Audio(audioUrl);
    audio.addEventListener('ended', stopAudio, { once: true });
    void audio.play().catch(stopAudio);
  });
  return { setAvailable(available) { button.hidden = !available; } };
};
