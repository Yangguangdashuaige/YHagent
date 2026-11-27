import { readFile, writeFile, rename } from 'node:fs/promises';

export class ConversationJournal {
  #path;
  #last = '';
  #pending;
  #timer;
  #writes = Promise.resolve();

  constructor(path) {
    this.#path = path;
  }

  async load() {
    try {
      const source = await readFile(this.#path, 'utf8');
      if (source.length > 4_000_000) return {};
      const value = JSON.parse(source);
      this.#last = source;
      return value && typeof value === 'object' ? value : {};
    } catch { return {}; }
  }

  remember(scope, state) {
    const serialized = JSON.stringify({ scope, ...state });
    if (serialized === this.#last) return;
    this.#last = serialized;
    this.#pending = serialized;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.flush().catch(() => {}); }, 350);
  }

  flush() {
    clearTimeout(this.#timer);
    const captured = this.#pending;
    this.#pending = undefined;
    if (!captured) return this.#writes;
    const writing = this.#writes.then(async () => {
      await writeFile(this.#path + '.tmp', captured, { mode: 0o600 });
      await rename(this.#path + '.tmp', this.#path);
    });
    this.#writes = writing.catch(() => {
      // Permit a later state change to retry a failed write.
      if (this.#last === captured) this.#last = '';
    });
    return writing;
  }
}
