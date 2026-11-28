export class VoiceTranscript {
  #recognize;
  #notify;
  #active;
  #job;
  #id = 0;

  constructor(recognize, notify) {
    this.#recognize = recognize;
    this.#notify = notify;
  }

  snapshot() {
    if (!this.#active) return null;
    const { id, phase, text } = this.#active;
    return { id, phase, text };
  }

  begin(source) {
    const id = ++this.#id;
    this.#active = { id, source, phase: 'listening', text: '' };
    this.#notify();
    return id;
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
      this.#notify();
    } catch {
      // The final transcription can still run after a failed preview.
    }
  }

  async finish(id, samples) {
    const session = this.#active;
    if (!session || session.id !== id || session.phase !== 'listening') return null;
    session.phase = 'recognizing';
    this.#notify();
    if (this.#job) await this.#job.catch(() => {});
    if (this.#active !== session) return null;
    const text = await this.#decode(samples);
    if (this.#active !== session) return null;
    Object.assign(session, { phase: 'ready', text });
    this.#notify();
    return { text, source: session.source };
  }

  #decode(samples) {
    const job = Promise.resolve().then(() => this.#recognize(samples));
    this.#job = job;
    return job.finally(() => {
      if (this.#job === job) this.#job = undefined;
    });
  }
}
