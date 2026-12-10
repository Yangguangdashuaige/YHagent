window.createPetVoice = function createPetVoice({ bridge, button, prompt, status, controls = true, background = true }) {
  const sampleRate = 16000;
  const maxSamples = sampleRate * 25;
  let recording;
  let draftId;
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

  function release(request) {
    clearTimeout(request.limit);
    clearInterval(request.previewTimer);
    request.stream?.getTracks().forEach(track => track.stop());
    request.stream = undefined;
    if (recording === request) delete button.dataset.recording;
  }

  function cleanup(request, endPreview = true) {
    release(request);
    if (request.node) {
      request.node.onaudioprocess = null;
      request.node.disconnect();
    }
    request.context?.close().catch(() => {});
    if (endPreview && request.id) void bridge.voiceEnd(request.id);
    if (recording === request) recording = undefined;
  }

  function failure(request, code, text) {
    note(text);
    if (request.id) void bridge.voiceStage(request.id, code);
  }

  async function finalize(request) {
    if (recording !== request || request.processing) return;
    request.processing = true;
    let keepSession = false;
    try {
      if (request.size < sampleRate / 10) {
        keepSession = true;
        failure(request, 'short', '录音太短，请按住说话后再松开。');
        return;
      }
      const pcm = request.pcm.slice(0, request.size);
      if (request.peak < 0.008) { keepSession = true; failure(request, 'silent', '没有录到清晰的语音。'); return; }
      note('正在本地识别…');
      const result = await bridge.voiceRecognize(pcm, request.source, request.id);
      if (recording !== request) return;
      if (!result.ok || !result.text) {
        keepSession = true;
        failure(request, result.ok ? 'empty' : 'asr', result.message || '没有识别到语音。');
        return;
      }
      if (result.sent) {
        keepSession = true;
        note('语音已转成文字并发送。');
      } else {
        if (result.draft) {
          draftId = request.id;
          keepSession = true;
        }
        prompt.value = ((prompt.value ? prompt.value.trimEnd() + ' ' : '') + result.text).slice(0, 4000);
        prompt.focus();
        note('语音已转成文字，可编辑后发送。');
      }
    } catch {
      if (recording === request) { keepSession = true; failure(request, 'asr', '本地语音识别失败。'); }
    } finally {
      cleanup(request, !keepSession);
    }
  }

  async function begin(source) {
    if (recording || (source === 'button' && (button.hidden || button.disabled))) return;
    const request = { source, pcm: new Float32Array(maxSamples), size: 0, peak: 0, lastPreviewSize: 0, held: true };
    recording = request;
    note('准备录音…');
    stopAudio();
    try {
      request.id = await bridge.voiceBegin(source);
      if (recording !== request) {
        if (request.id) void bridge.voiceEnd(request.id);
        return;
      }
      if (!request.id) { note('离线识别暂时不可用。'); cleanup(request); return; }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false,
      });
      if (recording !== request) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      request.stream = stream;
      const context = new AudioContext({ sampleRate });
      request.context = context;
      // The installed file: renderer cannot load AudioWorklet modules from its opaque origin.
      const processor = context.createScriptProcessor(256, 1, 1);
      request.node = processor;
      const microphone = context.createMediaStreamSource(stream);
      request.microphone = microphone;
      const silence = context.createGain();
      silence.gain.value = 0;
      processor.onaudioprocess = ({ inputBuffer }) => {
        if (recording !== request || !request.held) return;
        const chunk = inputBuffer.getChannelData(0).subarray(0, maxSamples - request.size);
        if (chunk.length) {
          if (request.size === 0) void bridge.voiceStage(request.id, 'sample');
          request.pcm.set(chunk, request.size);
          request.size += chunk.length;
          for (const sample of chunk) request.peak = Math.max(request.peak, Math.abs(sample));
        }
      };
      microphone.connect(processor).connect(silence).connect(context.destination);
      await context.resume();
      if (recording !== request || !request.held) return;
      void bridge.voiceStage(request.id, 'microphone');
      button.dataset.recording = 'true';
      note('录音中，松开识别。');
      request.previewTimer = setInterval(() => {
        if (request.previewBusy || request.peak < 0.008 || request.size - request.lastPreviewSize < 6400) return;
        request.previewBusy = true;
        request.lastPreviewSize = request.size;
        void bridge.voicePreview(request.pcm.slice(0, request.size), request.id)
          .catch(() => {}).finally(() => { request.previewBusy = false; });
      }, 850);
      request.limit = setTimeout(() => finish(source), 25000);
    } catch (error) {
      if (recording !== request) return;
      failure(request, error.name === 'NotAllowedError' ? 'permission' : error.name === 'NotFoundError' ? 'missing' : 'starting',
        error.name === 'NotAllowedError' ? '麦克风权限被拒绝，请在 Windows 设置中允许桌面应用使用麦克风。' :
        error.name === 'NotFoundError' ? '找不到可用的麦克风。' :
          '录音启动失败，请检查麦克风是否可用。');
      cleanup(request, !request.id);
    }
  }

  function finish(source) {
    const request = recording;
    if (!request?.held || request.source !== source) return;
    request.held = false;
    if (request.id) void bridge.voiceStage(request.id, 'release');
    release(request);
    if (!request.node) {
      failure(request, 'starting', '麦克风还没准备好，请按住说话后再松开。');
      cleanup(request, !request.id);
      return;
    }
    request.microphone?.disconnect();
    void finalize(request);
  }

  function cancel() {
    if (recording) cleanup(recording);
    note('');
  }

  if (controls) {
    prompt.addEventListener('input', () => {
      if (!draftId || prompt.value.trim()) return;
      void bridge.voiceEnd(draftId);
      draftId = undefined;
    });
    button.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      button.setPointerCapture(event.pointerId);
      void begin('button');
    });
    button.addEventListener('pointerup', () => finish('button'));
    button.addEventListener('pointercancel', cancel);
    button.addEventListener('keydown', event => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      event.preventDefault();
      if (!event.repeat) void begin('button');
    });
    button.addEventListener('keyup', event => {
      if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); finish('button'); }
    });
    window.addEventListener('blur', () => { if (recording?.held && recording.source === 'button') cancel(); });
  }
  bridge.onVoiceStop(cancel);
  if (background) {
    bridge.onVoiceKey(pressed => {
      if (pressed) void begin('shortcut');
      else finish('shortcut');
    });
    bridge.onAudio(bytes => {
      stopAudio();
      if (!bytes || recording) return;
      audioUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      audio = new Audio(audioUrl);
      audio.addEventListener('ended', stopAudio, { once: true });
      void audio.play().catch(stopAudio);
    });
  }
  return { setAvailable(available) { button.hidden = !available; }, forgetDraft() { draftId = undefined; } };
};
