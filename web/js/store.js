// Writes the recording to IndexedDB as it runs, so a crash or closed tab loses nothing.

const req = (r) => new Promise((ok, ko) => {
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ko(r.error);
});

export async function openStore() {
  const open = indexedDB.open("plasma-control", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("rows", { autoIncrement: true });
  const db = await req(open);
  const rows = (mode) => db.transaction("rows", mode).objectStore("rows");
  return {
    all: () => req(rows("readonly").getAll()),
    add: (row) => req(rows("readwrite").add(row)),
    clear: () => req(rows("readwrite").clear()),
  };
}
