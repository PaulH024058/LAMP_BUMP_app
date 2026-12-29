// setTimeout replacement that can be backed by timer-worker.js.

let worker = null;
let nextId = 1;
const pending = new Map();

export function useWorkerTimers() {
  try {
    worker = new Worker(new URL("./timer-worker.js", import.meta.url));
  } catch {
    worker = null;
    return;
  }
  worker.onmessage = ({ data: id }) => {
    const entry = pending.get(id);
    pending.delete(id);
    entry?.fn();
  };
  worker.onerror = () => {
    // Fall back to normal timers rather than leaving the control loop waiting.
    worker = null;
    for (const [id, entry] of pending) {
      pending.delete(id);
      setTimeout(entry.fn, entry.ms);
    }
  };
}

/** Runs fn after ms; returns a function that cancels it. */
export function after(ms, fn) {
  if (!worker) {
    const h = setTimeout(fn, ms);
    return () => clearTimeout(h);
  }
  const id = nextId++;
  pending.set(id, { fn, ms });
  worker.postMessage({ id, ms });
  return () => {
    if (pending.delete(id)) worker?.postMessage({ id });
  };
}

export const sleep = (ms) => (ms > 0 ? new Promise((r) => after(ms, r)) : Promise.resolve());

/** Monotonic seconds. */
export const mono = () => performance.now() / 1000;
