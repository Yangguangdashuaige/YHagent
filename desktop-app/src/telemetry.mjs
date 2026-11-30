import { randomUUID } from 'node:crypto';

export class TurnTiming {
  id = randomUUID().replaceAll('-', '');
  #started = performance.now();
  #resolveRender;
  #rendered = new Promise(resolve => { this.#resolveRender = resolve; });
  ms = {};

  mark(stage) {
    if (Object.hasOwn(this.ms, stage)) return;
    this.ms[stage] = Math.max(0, Math.round(performance.now() - this.#started));
    if (stage === 'first_render') this.#resolveRender();
  }

  async finish(outcome) {
    this.mark('done');
    if (outcome === 'ok' && Object.hasOwn(this.ms, 'first_chunk') && !Object.hasOwn(this.ms, 'first_render')) {
      let timer;
      await Promise.race([this.#rendered, new Promise(ok => { timer = setTimeout(ok, 1200); })]);
      clearTimeout(timer);
    }
    return { input_id: this.id, outcome, ms: { ...this.ms } };
  }
}
