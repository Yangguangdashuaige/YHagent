import { TurnTiming } from './telemetry.mjs';

export class VoiceTranscript {
  #recognize;
  #notify;
  #active;
  #job;
  #id = 0;
  #report;

  constructor(recognize, notify, report = () => {}) {
    this.#recognize = recognize;
    this.#notify = notify;
    this.#report = report;
  }

  snapshot() {
    if (!this.#active || this.#active.phase === 'draft') return null;
    const { id, phase, text } = this.#active;
    return { id, phase, text };
  }

  get blocksLive() {
    return !!this.#active && this.#active.phase !== 'error' && !this.#active.priorityReleased;
  }

  releasePriority(id) {
    if (!this.#active || this.#active.id !== id || this.#active.priorityReleased) return;
    this.#active.priorityReleased = true;
    this.#notify();
  }

  keepDraft(id) {
    if (this.#active?.id !== id || this.#active.phase !== 'ready' || this.#active.source !== 'button') return;
    this.#active.phase = 'draft';
    this.#notify();
  }

  cancelPanelInput() {
    if (this.#active?.source !== 'button') return false;
    this.cancel(this.#active.id);
    return true;
  }

  begin(source) {
    const id = ++this.#id;
    this.#active = { id, source, phase: 'listening', text: '', started: performance.now(), stages: new Set(), timing: new TurnTiming() };
    this.#notify();
    return id;
  }

  stage(id, stage) {
    const session = this.#active;
    if (!session || session.id !== id || session.stages.has(stage)) return false;
    session.stages.add(stage);
    const timingStage = { microphone: 'mic_ready', sample: 'first_audio', preview: 'asr_preview', release: 'ptt_release', ready: 'asr_ready' }[stage];
    if (timingStage) session.timing.mark(timingStage);
    this.#report(stage, Math.round(performance.now() - session.started));
    return true;
  }

  fail(id, text) {
    if (!this.#active || this.#active.id !== id) return false;
    Object.assign(this.#active, { phase: 'error', text });
    this.stage(id, 'error');
    this.#notify();
    return true;
  }

  cancel(id) {
    if (!this.#active || (id !== undefined && this.#active.id !== id)) return;
    this.#active = undefined;
    this.#notify();
  }

  async preview(id, samples) {
    const session = this.#active;
    if (!session || session.id !== id || session.phase !== 'listening' || this.#job) return;
    try {
      const text = await this.#decode(samples);
      if (this.#active !== session || session.phase !== 'listening' || !text || text === session.text) return;
      session.text = text;
      this.stage(id, 'preview');
      this.#notify();
    } catch {
      // The final transcription can still run after a failed preview.
    }
  }

  async finish(id, samples) {
    const session = this.#active;
    if (!session || session.id !== id || session.phase !== 'listening') return null;
    session.timing.mark('ptt_release');
    session.phase = 'recognizing';
    this.#notify();
    if (this.#job) await this.#job.catch(() => {});
    if (this.#active !== session) return null;
    const text = await this.#decode(samples);
    if (this.#active !== session) return null;
    Object.assign(session, { phase: 'ready', text });
    this.stage(id, 'ready');
    this.#notify();
    return { text, source: session.source };
  }

  timing(id) {
    return this.#active?.id === id ? this.#active.timing : undefined;
  }

  #decode(samples) {
    const job = Promise.resolve().then(() => this.#recognize(samples));
    this.#job = job;
    return job.finally(() => {
      if (this.#job === job) this.#job = undefined;
    });
  }
}
