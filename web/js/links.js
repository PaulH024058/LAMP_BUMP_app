// Byte links to a device. ByteLink holds the receive buffer; SerialLink feeds it
// from a Web Serial port and sim.js feeds it from simulated instruments.

import { after, sleep } from "./timers.js";

const MAX_BUFFER = 4096;

export class ByteLink {
  constructor() {
    this.rx = [];
    this.waiters = new Set();
    this.onLost = null; // called once if the link dies without close()
  }

  _push(bytes) {
    for (const b of bytes) this.rx.push(b);
    if (this.rx.length > MAX_BUFFER) this.rx.splice(0, this.rx.length - MAX_BUFFER);
    for (const check of [...this.waiters]) check();
  }

  flush() {
    this.rx.length = 0;
  }

  /** Waits until take() returns something other than undefined, or the timeout. */
  _wait(take, timeoutMs, onTimeout) {
    return new Promise((resolve) => {
      let cancel = () => {};
      const finish = (v) => {
        this.waiters.delete(check);
        cancel();
        resolve(v);
      };
      const check = () => {
        const v = take();
        if (v !== undefined) finish(v);
      };
      this.waiters.add(check);
      cancel = after(timeoutMs, () => finish(onTimeout()));
      check();
    });
  }

  /** Up to n bytes; fewer if the timeout expires first. */
  readBytes(n, timeoutMs) {
    return this._wait(
      () => (this.rx.length >= n ? this.rx.splice(0, n) : undefined),
      timeoutMs,
      () => this.rx.splice(0),
    );
  }

  /** One line ended by CR or LF, trimmed; blank lines are skipped. "" on timeout. */
  readLine(timeoutMs) {
    return this._wait(
      () => {
        for (;;) {
          const i = this.rx.findIndex((b) => b === 13 || b === 10);
          if (i < 0) return undefined;
          const line = String.fromCharCode(...this.rx.splice(0, i + 1)).trim();
          if (line) return line;
        }
      },
      timeoutMs,
      () => "",
    );
  }
}

export class SerialLink extends ByteLink {
  constructor(port, options) {
    super();
    this.port = port;
    this.options = options;
    this.closing = false;
  }

  async open() {
    await this.port.open(this.options);
    // Same line state as pyserial. Some adapters do not support it.
    try {
      await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
    } catch { /* optional */ }
    this.writer = this.port.writable.getWriter();
    this.pump = this._pump();
  }

  async _pump() {
    // After a framing or overrun error the port hands out a fresh readable stream;
    // after an unplug, readable becomes null.
    while (this.port.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this._push(value);
        }
      } catch { /* checked by the loop condition */ } finally {
        this.reader.releaseLock();
      }
      if (!this.closing) await sleep(1); // never spin on a repeating error
    }
    if (!this.closing) this.onLost?.();
  }

  setSignals(signals) { return this.port.setSignals(signals); }

  async write(bytes) {
    await this.writer.write(Uint8Array.from(bytes));
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    try { await this.reader?.cancel(); } catch { /* already gone */ }
    await this.pump;
    try { this.writer?.releaseLock(); } catch { /* already gone */ }
    try { await this.port.close(); } catch { /* already closed */ }
  }
}
