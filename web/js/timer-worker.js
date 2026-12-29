// Browsers slow down timers in background tabs, but not inside workers.
// This worker only counts time, so polling keeps its pace when the tab is hidden.
const running = new Map();
self.onmessage = ({ data: { id, ms } }) => {
  if (ms === undefined) {
    clearTimeout(running.get(id));
    running.delete(id);
    return;
  }
  running.set(id, setTimeout(() => {
    running.delete(id);
    self.postMessage(id);
  }, ms));
};
