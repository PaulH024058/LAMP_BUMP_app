import { useWorkerTimers } from "./timers.js";
import { SerialLink } from "./links.js";
import { SERIAL_OPTIONS } from "./devices.js";
import { DeviceManager } from "./manager.js";
import { simLink } from "./sim.js";
import { LivePlot } from "./plot.js";
import { openStore } from "./store.js";
import { toCsv, fromCsv } from "./csv.js";

const $ = (id) => document.getElementById(id);
const on = (id, fn) => $(id).addEventListener("click", () => attempt(fn));

const READOUTS = [
  ["P_fwd_W", "Forward [W]", 0], ["P_refl_W", "Reflected [W]", 0],
  ["Vdc_V", "Vdc [V]", 0], ["RFpeak_V", "RFpeak [V]", 0],
  ["CL_permil", "CL [‰]", 0], ["CT_permil", "CT [‰]", 0],
  ["I0_A", "R0 demand [A]", 3], ["I2_A", "R2 measured [A]", 3], ["B_T", "B [T]", 4],
];
const fmt = (v, digits) => (Number.isNaN(v) ? "—" : v.toFixed(digits));

let rows = [];
let unsaved = false;
let simulatedRows = false;
let recording = false;
let store = null;
const ports = { rf: null, mag: null }; // chosen in this session
const connected = { rf: false, mag: false };
const connecting = { rf: false, mag: false };

// ---------- messages ----------

function log(text, level = "info") {
  const li = document.createElement("li");
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString([], { hour12: false });
  li.append(time, text);
  li.className = level;
  $("log").prepend(li);
  while ($("log").children.length > 200) $("log").lastChild.remove();
}

async function attempt(fn) {
  try {
    await fn();
  } catch (e) {
    log(e.message, "error");
  }
}

function alertBanner(text) {
  $("alert-text").textContent = text;
  $("alert").hidden = false;
}

/** In-page dialog: the browser's own confirm() would freeze the control loop. */
function ask(text, okLabel, cancelLabel = "Cancel") {
  const d = $("dialog");
  $("dialog-text").textContent = text;
  $("dialog-ok").textContent = okLabel;
  $("dialog-cancel").textContent = cancelLabel;
  d.returnValue = "cancel";
  d.showModal();
  return new Promise((r) => d.addEventListener("close", () => r(d.returnValue === "ok"), { once: true }));
}

// ---------- inputs ----------

/** Value of a number field. Refuses empty or out-of-range input instead of guessing. */
function num(id, { int = false } = {}) {
  const el = $(id);
  const v = el.valueAsNumber;
  if (Number.isNaN(v) || v < Number(el.min) || v > Number(el.max) || (int && !Number.isInteger(v))) {
    el.focus();
    const label = document.querySelector(`label[for="${id}"]`).textContent;
    throw new Error(`Not sent. ${label} must be a ${int ? "whole " : ""}number from ${el.min} to ${el.max}.`);
  }
  return v;
}

// Scrolling the page must not change a setpoint.
document.addEventListener("wheel", (e) => {
  if (e.target === document.activeElement && e.target.type === "number") e.target.blur();
});

// ---------- timing settings ----------

const TIMING = { poll: ["poll_s", 0.2], "rf-gap": ["rf_gap_s", 0.2], "mag-gap": ["mag_gap_s", 0] };
for (const [id, [key, def]] of Object.entries(TIMING)) {
  $(id).value = localStorage.getItem(`timing/${key}`) ?? def;
  if (!$(id).checkValidity() || $(id).value === "") $(id).value = def;
}
const readTiming = () => Object.fromEntries(Object.entries(TIMING).map(([id, [key]]) => [key, num(id)]));

// ---------- setup ----------

useWorkerTimers();
const t = readTiming();
const mgr = new DeviceManager({ pollS: t.poll_s, rfGapS: t.rf_gap_s, magGapS: t.mag_gap_s });
const plot = new LivePlot($("plot"), $("tooltip"));
const readout = {};
for (const [key, label] of READOUTS) {
  const div = document.createElement("div");
  const dt = document.createElement("dt");
  dt.textContent = label;
  readout[key] = document.createElement("dd");
  readout[key].textContent = "—";
  div.append(dt, readout[key]);
  $("readouts").append(div);
}

function setRows(next) {
  rows = next;
  plot.setRows(rows);
  $("empty").hidden = rows.length > 0;
}

function refresh() {
  const busy = connected.rf || connected.mag || connecting.rf || connecting.mag;
  $("sim").disabled = busy || recording;
  for (const w of ["rf", "mag"]) {
    $(`btn-${w}-connect`).disabled = connected[w] || connecting[w];
    $(`btn-${w}-disconnect`).disabled = !connected[w];
    $(`btn-${w}-port`).disabled = connected[w] || connecting[w] || $("sim").checked;
    $(`${w}-port`).textContent = $("sim").checked ? "Simulated" : ports[w] ? portLabel(ports[w]) : "No port chosen";
  }
  $("rf-controls").disabled = !connected.rf;
  $("btn-rf-off").disabled = !connected.rf;
  $("mb-addr").disabled = connected.rf || connecting.rf;
  const lamp = connected.mag && $("mag-mode").value === "LAMP";
  $("lamp-controls").disabled = !lamp;
  $("btn-hold").disabled = !lamp;
  $("mag-mode").disabled = connected.mag || connecting.mag;
  $("btn-start").disabled = recording;
  $("btn-stop").disabled = !recording;
  $("btn-load").disabled = recording;
  $("badge").textContent = recording ? "Recording" : "Stopped";
  $("badge").classList.toggle("on", recording);
  $("sim-banner").hidden = !$("sim").checked;
  $("manual-controls").hidden = $("match").value !== "Manual";
  $("auto-controls").hidden = $("match").value !== "Automatic (Computer)";
}

// ---------- ports ----------

function portLabel(port) {
  const { usbVendorId: v, usbProductId: p } = port.getInfo();
  const hex = (n) => n.toString(16).padStart(4, "0");
  return v === undefined ? "Serial port" : `USB ${hex(v)}:${hex(p)}`;
}

async function choosePort(which) {
  if (!navigator.serial) throw new Error("This browser has no serial port access. Use Chrome or Edge on a computer.");
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    if (e.name === "NotFoundError") return false; // chooser closed
    throw e;
  }
  const other = which === "rf" ? "mag" : "rf";
  if (ports[other] === port) {
    throw new Error(`That port is already chosen for the ${other === "rf" ? "RF generator" : "magnet"}.`);
  }
  ports[which] = port;
  refresh();
  return true;
}

async function connect(which) {
  const type = which === "rf" ? "RF" : $("mag-mode").value;
  const sim = $("sim").checked;
  let addr = 0;
  if (which === "rf") {
    const text = $("mb-addr").value.trim();
    if (!/^[0-9a-f]{1,2}$/i.test(text)) throw new Error("Matchbox address must be hexadecimal, 00 to FF.");
    addr = parseInt(text, 16);
  }
  if (!sim && !ports[which] && !(await choosePort(which))) return;
  connecting[which] = true;
  refresh();
  mgr.send({
    kind: `connect_${which}`,
    mode: type,
    addr_mb: addr,
    link: sim ? simLink(type) : new SerialLink(ports[which], SERIAL_OPTIONS[type]),
    label: sim ? "simulated port" : portLabel(ports[which]),
  });
}

on("btn-rf-port", () => choosePort("rf"));
on("btn-mag-port", () => choosePort("mag"));
on("btn-rf-connect", () => connect("rf"));
on("btn-mag-connect", () => connect("mag"));
on("btn-rf-disconnect", () => mgr.send({ kind: "disconnect_rf" }));
on("btn-mag-disconnect", () => mgr.send({ kind: "disconnect_mag" }));

// ---------- instrument commands ----------

on("btn-rf-on", () => mgr.send({ kind: "rf_on" }));
on("btn-rf-off", () => mgr.send({ kind: "rf_off" }));
on("btn-power", () => mgr.send({ kind: "set_power", power_w: num("power", { int: true }) }));
on("btn-match", () => mgr.send({ kind: "set_match_mode", mode: $("match").value }));
on("btn-ctcl", () => mgr.send({ kind: "set_manual_ctcl", ct: num("ct", { int: true }), cl: num("cl", { int: true }) }));
on("btn-auto-params", () => mgr.send({ kind: "auto_pc_params", step: num("auto-step", { int: true }), interval: num("auto-interval") }));
on("btn-auto-start", () => mgr.send({ kind: "auto_pc_start" }));
on("btn-auto-stop", () => mgr.send({ kind: "auto_pc_stop" }));
on("btn-timing", () => {
  const timing = readTiming();
  for (const [k, v] of Object.entries(timing)) localStorage.setItem(`timing/${k}`, v);
  mgr.send({ kind: "set_timing", ...timing });
});

on("btn-control", () => mgr.send({ kind: "mag_control_state", c: Number($("control").value) }));
on("btn-polarity", () => mgr.send({ kind: "mag_polarity", p: Number($("polarity").value) }));
on("btn-setpoint", () => mgr.send({ kind: "mag_setpoint", i_set_A: num("setpoint") }));
on("btn-sweep", () => mgr.send({ kind: "mag_sweeprate", s_Amin: num("sweep", { int: true }) }));
on("btn-hold", () => mgr.send({ kind: "mag_activity", a: 0 }));
on("btn-goto-set", () => mgr.send({ kind: "mag_activity", a: 1 }));
on("btn-goto-zero", () => mgr.send({ kind: "mag_activity", a: 2 }));

$("match").addEventListener("change", refresh);
$("sim").addEventListener("change", refresh);
on("alert-close", () => { $("alert").hidden = true; });

// ---------- manager events ----------

const listen = (type, fn) => mgr.addEventListener(type, (e) => fn(e.detail));
listen("status", ({ text, level }) => log(text, level));
listen("linkLost", ({ text }) => alertBanner(text));
listen("rfConnected", ({ ok }) => setConnected("rf", ok));
listen("magConnected", ({ ok }) => setConnected("mag", ok));
listen("matchMode", ({ mode }) => { $("match-active").textContent = mode; });
listen("autoPc", ({ on: running }) => {
  $("btn-auto-start").disabled = running;
  $("btn-auto-stop").disabled = !running;
});
listen("recording", ({ on: isOn }) => {
  recording = isOn;
  if (isOn) {
    simulatedRows = $("sim").checked;
    unsaved = false;
    $("recover").hidden = true;
    setRows([]);
    storeDo(() => store.clear());
  }
  refresh();
});
listen("telemetry", ({ row, cycleS, recorded, rfOk, magOk }) => {
  for (const [key, , digits] of READOUTS) readout[key].textContent = fmt(row[key], digits);
  $("cycle").textContent = cycleS.toFixed(2);
  led("rf", rfOk);
  led("mag", magOk);
  if (!recorded) return;
  rows.push(row);
  unsaved = true;
  $("empty").hidden = true;
  plot.redraw();
  storeDo(() => store.add({ ...row, simulated: simulatedRows }));
});

function setConnected(which, ok) {
  connected[which] = ok;
  connecting[which] = false;
  if (!ok) led(which, false);
  refresh();
}

function led(which, ok) {
  const el = $(`led-${which}`);
  el.classList.toggle("ok", ok);
  el.textContent = ok ? "Comm OK" : "No comm";
}

/** Runs a storage operation; if storage fails, says so once and carries on without it. */
async function storeDo(fn) {
  if (!store) return;
  try {
    await fn();
  } catch (e) {
    if (store) log(`Crash recovery is off, save your data by hand: ${e.message}`, "error");
    store = null;
  }
}

// ---------- recording and files ----------

const okToDiscard = async () =>
  !unsaved || ask(`${rows.length} recorded rows are not saved. Discard them?`, "Discard");

on("btn-start", async () => {
  if (await okToDiscard()) mgr.send({ kind: "start_recording" });
});
on("btn-stop", () => mgr.send({ kind: "stop_recording" }));

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/** Returns false if the person closed the save dialog. */
async function saveFile(name, type, ext, makeBlob) {
  if (window.showSaveFilePicker) {
    let handle;
    try {
      handle = await showSaveFilePicker({ suggestedName: name, types: [{ accept: { [type]: [ext] } }] });
    } catch (e) {
      if (e.name === "AbortError") return false;
      throw e;
    }
    const out = await handle.createWritable();
    await out.write(await makeBlob());
    await out.close();
    return true;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await makeBlob());
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return true;
}

on("btn-save", async () => {
  if (!rows.length) throw new Error("No data to save.");
  const source = rows;
  let count = 0;
  const saved = await saveFile(`${simulatedRows ? "simulation" : "scan"}_${stamp()}.csv`, "text/csv", ".csv", () => {
    count = source.length;
    return new Blob([toCsv(source)], { type: "text/csv" });
  });
  if (!saved) return;
  log(`Saved ${count} rows to CSV.`);
  if (rows === source && rows.length === count && !recording) {
    unsaved = false;
    await storeDo(() => store.clear());
  }
});

on("btn-load", async () => {
  if (await okToDiscard()) $("file").click();
});
$("file").addEventListener("change", () => attempt(async () => {
  const file = $("file").files[0];
  $("file").value = "";
  if (!file) return;
  const loaded = fromCsv(await file.text());
  if (recording) throw new Error("Stop the recording before loading a file.");
  unsaved = false;
  simulatedRows = false;
  setRows(loaded);
  log(`Loaded ${rows.length} rows from ${file.name}.`);
}));

on("btn-reset", () => plot.resetView());
on("btn-png", () => saveFile(`plot_${stamp()}.png`, "image/png", ".png", () => plot.toBlob()));

window.addEventListener("beforeunload", (e) => {
  if (connected.rf || connected.mag || recording || unsaved) e.preventDefault();
});

// ---------- start ----------

async function offerRecovery() {
  const old = await store.all();
  if (!old.length || recording) return;
  const when = new Date(old[0].t_epoch * 1000).toLocaleString();
  $("recover-text").textContent = `A recording from ${when} (${old.length} rows) was not saved.`;
  $("recover").hidden = false;
  on("btn-recover", () => {
    $("recover").hidden = true;
    if (recording) return;
    simulatedRows = old[0].simulated;
    setRows(old);
    unsaved = true;
    log(`Restored ${old.length} rows. Save them to keep them.`);
  });
  on("btn-forget", async () => {
    $("recover").hidden = true;
    await storeDo(() => store.clear());
  });
}

async function start() {
  refresh();
  if (!navigator.serial) {
    $("sim").checked = true;
    refresh();
    alertBanner("This browser cannot reach serial ports. Use Chrome or Edge on a computer to control instruments. Simulation still works.");
  }
  try {
    store = await openStore();
  } catch (e) {
    log(`Crash recovery is off, save your data by hand: ${e.message}`, "error");
  }
  if (store) await storeDo(offerRecovery);
  log("Ready.");
  mgr.run();
  navigator.serviceWorker?.register("sw.js").catch((e) => log(`Offline use is not available: ${e.message}`, "error"));
}

// One tab only: two would share the recovery store and compete for the ports.
navigator.locks.request("plasma-control", { ifAvailable: true }, async (lock) => {
  if (!lock) {
    document.querySelector("main").inert = true;
    document.querySelector("header").inert = true;
    alertBanner("Plasma Control is already open in another tab. Use that one, or close it and reload this page.");
    return;
  }
  start();
  await new Promise(() => {}); // held until the tab closes
});
