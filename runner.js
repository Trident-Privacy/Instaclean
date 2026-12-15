class TaskRunner {
  constructor() {
    this.running = false;
    this.paused = false;
    this.abortController = null;
    this._pauseResolvers = [];
    this._runSeq = 0;
    this._activeRunId = 0;
  }

  start() {
    if (this.running) {
      throw new Error('Another task is already running. Stop it first.');
    }
    this._runSeq += 1;
    this._activeRunId = this._runSeq;
    this.running = true;
    this.paused = false;
    this.abortController = new AbortController();
    return this.abortController.signal;
  }

  get runId() {
    return this._activeRunId;
  }

  pause() {
    if (!this.running || this.paused) return;
    this.paused = true;
  }

  resume() {
    if (!this.running || !this.paused) return;
    this.paused = false;
    const resolvers = this._pauseResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  }

  stop() {
    if (!this.running) return;
    this.paused = false;
    const resolvers = this._pauseResolvers.splice(0);
    for (const resolve of resolvers) resolve();
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  finish(expectedRunId = null) {
    if (expectedRunId !== null && expectedRunId !== this._activeRunId) {
      return;
    }
    this.running = false;
    this.paused = false;
    const resolvers = this._pauseResolvers.splice(0);
    for (const resolve of resolvers) resolve();
    this.abortController = null;
  }

  get signal() {
    return this.abortController ? this.abortController.signal : null;
  }

  async waitIfPaused() {
    if (this.signal && this.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!this.paused) return;
    await new Promise((resolve) => {
      this._pauseResolvers.push(resolve);
    });
    if (this.signal && this.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
  }

  async waitDelay(baseMs) {
    const parsed = Number(baseMs);
    const safeBase = Math.max(200, Number.isFinite(parsed) ? parsed : 1000);
    const jitter = (Math.random() * 0.4 - 0.2) * safeBase;
    const finalMs = Math.max(200, Math.round(safeBase + jitter));

    const signal = this.signal;
    await new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, finalMs);

      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { TaskRunner };
}
