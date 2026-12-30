import { useWorkerTimers } from "./timers.js";
import { SerialLink } from "./links.js";
import { SERIAL_OPTIONS, B3TMagnet, CitoGenerator } from "./devices.js";
import { uploadSketch } from "./uploader.js";
import { GAUGES, GASES, GAS_LIMIT_MBAR, PRESSURE_CHANNELS, formatPressure } from "./gauges.js";
import { DeviceManager } from "./manager.js";
import { simLink } from "./sim.js";
import { LivePlot, PANELS, MAX_COMPARE } from "./plot.js";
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
let events = []; // commands sent during the recording: { t, text }
let fileName = ""; // set when the data came from a file
let unsaved = false;
let simulatedRows = false;
let recording = false;
let store = null;
// By "rf", "mag" or type of pressure controller
const ports = {}; // chosen in this session
const connected = {};
const connecting = {};
const DEVICE_NAMES = { rf: "RF generator", mag: "magnet", ...Object.fromEntries(Object.entries(GAUGES).map(([k, g]) => [k, g.name])) };
const anyOf = (o) => Object.values(o).some(Boolean);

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
for (const id of ["rf-mode", "cito-baud", "cito-parity"]) {
  const saved = localStorage.getItem(id);
  if ([...$(id).options].some((o) => o.value === saved)) $(id).value = saved;
  $(id).addEventListener("change", () => {
    localStorage.setItem(id, $(id).value);
    refresh();
  });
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

/** Replaces the current data. The sample and notes fields always describe this data. */
function setData(data, name = "") {
  rows = data.rows;
  events = data.events;
  fileName = name;
  $("sample").value = data.sample;
  $("notes").value = data.notes;
  plot.setMain({ name: name || "Current recording", rows, events });
  sizePlot();
  $("empty").hidden = plot.files().length > 0;
}
const readMeta = () => ({ sample: $("sample").value, notes: $("notes").value });

const GAUGE_NOTES = {
  TPG: "By USB, or RS-485 with an adapter. This model has no RS-232.",
  MAXI: "By RS-232, with a crossed (null-modem) cable.",
  MKS: "By RS-232, with a crossed (null-modem) cable. In the controller, set IFACE to RS232, and the same baud rate and parity as here.",
};

function refresh() {
  const busy = anyOf(connected) || anyOf(connecting);
  $("sim").disabled = busy || recording;
  for (const w of ["rf", "mag"]) {
    $(`btn-${w}-connect`).disabled = !!(connected[w] || connecting[w]);
    $(`btn-${w}-disconnect`).disabled = !connected[w];
    $(`btn-${w}-port`).disabled = !!(connected[w] || connecting[w]) || $("sim").checked;
    $(`${w}-port`).textContent = $("sim").checked ? "Simulated" : ports[w] ? portLabel(ports[w]) : "No port chosen";
  }
  const gauge = $("gauge-mode").value;
  const gaugeBusy = !!(connected[gauge] || connecting[gauge]);
  $("btn-gauge-connect").disabled = gaugeBusy;
  $("btn-gauge-disconnect").disabled = !connected[gauge];
  $("btn-gauge-port").disabled = gaugeBusy || $("sim").checked;
  $("gauge-port").textContent = $("sim").checked ? "Simulated" : ports[gauge] ? portLabel(ports[gauge]) : "No port chosen";
  $("gauge-baud").disabled = $("gauge-parity").disabled = gaugeBusy;
  $("gauge-parity-row").hidden = gauge !== "MKS";
  $("gauge-note").textContent = GAUGE_NOTES[gauge];
  $("rf-controls").disabled = !connected.rf;
  $("btn-rf-off").disabled = !connected.rf;
  for (const id of ["rf-mode", "mb-addr", "cito-baud", "cito-parity"]) $(id).disabled = connected.rf || connecting.rf;
  const cito = $("rf-mode").value === "CITO";
  $("mb-options").hidden = $("match-controls").hidden = cito;
  $("cito-options").hidden = !cito;
  $("power").max = cito ? CitoGenerator.MAX_W : 5000;
  $("bump-options").hidden = $("mag-mode").value !== "BUMP";
  $("btn-upload").disabled = connected.mag || connecting.mag || $("sim").checked;
  const b3t = connected.mag && $("mag-mode").value === "B3T";
  $("b3t-controls").disabled = !b3t;
  $("btn-hold").disabled = !b3t;
  $("mag-status").hidden = !b3t;
  $("btn-quench").hidden = !(b3t && $("sim").checked);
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
  const other = Object.keys(ports).find((w) => w !== which && ports[w] === port);
  if (other) throw new Error(`That port is already chosen for the ${DEVICE_NAMES[other]}.`);
  ports[which] = port;
  refresh();
  return true;
}

const serialOptions = (type) => (type === "CITO"
  ? { ...SERIAL_OPTIONS.CITO, baudRate: Number($("cito-baud").value), parity: $("cito-parity").value }
  : SERIAL_OPTIONS[type]);

async function upload() {
  if (!ports.mag && !(await choosePort("mag"))) return;
  const port = ports.mag;
  const go = await ask(`Replace the program on the Arduino on "${portLabel(port)}" with the BUMP sketch? Only for an Arduino Uno R3. `
    + "Make sure this port is the Arduino and not another instrument.", "Upload");
  if (!go) return;
  connecting.mag = true;
  refresh();
  const note = $("upload-note");
  const before = note.textContent;
  note.textContent = "Uploading: waiting for the Arduino…";
  let done = false;
  try {
    await uploadSketch(
      (baudRate) => new SerialLink(port, { ...SERIAL_OPTIONS.BUMP, baudRate }),
      (part) => { note.textContent = `Uploading: ${Math.round(part * 100)} %. Do not unplug.`; },
    );
    done = true;
    log("Sketch uploaded and checked.");
  } catch (e) {
    log(`Upload failed. ${e.message}`, "error");
  } finally {
    note.textContent = before;
    connecting.mag = false;
    refresh();
  }
  if (done) await connect("mag");
}

async function connect(which) {
  const type = $(`${which}-mode`).value;
  const sim = $("sim").checked;
  let addr = 0;
  if (type === "RF") {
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
    link: sim ? simLink(type) : new SerialLink(ports[which], serialOptions(type)),
    label: sim ? "simulated port" : portLabel(ports[which]),
  });
}

// ---------- pressure ----------

for (const { key } of PRESSURE_CHANNELS) {
  const saved = localStorage.getItem(`gas/${key}`);
  if (saved in GASES) mgr.gas[key] = saved;
}
/** Each controller keeps its own serial settings. */
function showGaugeSerial() {
  const type = $("gauge-mode").value;
  const { serial } = GAUGES[type];
  $("gauge-baud").value = localStorage.getItem(`gauge/${type}/baud`) ?? serial.baudRate;
  $("gauge-parity").value = localStorage.getItem(`gauge/${type}/parity`) ?? serial.parity;
}
const savedGauge = localStorage.getItem("gauge-mode");
if (savedGauge in GAUGES) $("gauge-mode").value = savedGauge;
showGaugeSerial();
$("gauge-mode").addEventListener("change", () => {
  localStorage.setItem("gauge-mode", $("gauge-mode").value);
  showGaugeSerial();
  led("gauge", false);
  refresh();
});
for (const what of ["baud", "parity"]) {
  $(`gauge-${what}`).addEventListener("change", () =>
    localStorage.setItem(`gauge/${$("gauge-mode").value}/${what}`, $(`gauge-${what}`).value));
}
on("btn-gauge-port", () => choosePort($("gauge-mode").value));
on("btn-gauge-connect", async () => {
  const type = $("gauge-mode").value;
  const sim = $("sim").checked;
  const options = { ...GAUGES[type].serial, baudRate: Number($("gauge-baud").value) };
  if (type === "MKS") options.parity = $("gauge-parity").value;
  if (!sim && !ports[type] && !(await choosePort(type))) return;
  connecting[type] = true;
  refresh();
  mgr.send({
    kind: "connect_gauge",
    type,
    link: sim ? simLink(type) : new SerialLink(ports[type], options),
    label: sim ? "simulated port" : portLabel(ports[type]),
  });
});
on("btn-gauge-disconnect", () => mgr.send({ kind: "disconnect_gauge", type: $("gauge-mode").value }));

/** One block per connected channel, all controllers together. */
const pressureBlocks = new Map();
function showPressures(list) {
  for (const [key, b] of pressureBlocks) {
    if (list.some((c) => c.key === key)) continue;
    b.el.remove();
    pressureBlocks.delete(key);
  }
  for (const c of list) {
    if (!pressureBlocks.has(c.key)) pressureBlocks.set(c.key, pressureBlock(c));
    const b = pressureBlocks.get(c.key);
    b.name.textContent = c.sensor ? `${c.label} (${c.sensor})` : c.label;
    b.value.textContent = Number.isNaN(c.mbar) ? c.status || "—" : `${formatPressure(c.mbar)} mbar`;
    b.gasRow.hidden = !c.pirani || !!c.already;
    const converted = c.mbar !== c.indicated && !Number.isNaN(c.mbar);
    const chosen = b.gas.value !== "N2" && !b.gasRow.hidden;
    b.note.textContent = c.pirani && c.already ? `The controller already corrects (${c.already}), so the app does not.`
      : converted ? `Controller shows ${formatPressure(c.indicated)} mbar`
        : chosen && c.indicated >= GAS_LIMIT_MBAR ? `Not converted: the factors are valid only below ${GAS_LIMIT_MBAR} mbar.` : "";
    b.note.hidden = !b.note.textContent;
  }
}
function pressureBlock({ key }) {
  const make = (tag, className) => Object.assign(document.createElement(tag), { className });
  const el = make("div", "pressure");
  const name = make("div", "note");
  const value = make("div", "value");
  const gasRow = make("div", "row");
  const label = Object.assign(make("label", "grow"), { textContent: "Gas (Pirani)", htmlFor: `gas-${key}` });
  const gas = Object.assign(document.createElement("select"), { id: `gas-${key}` });
  for (const [id, g] of Object.entries(GASES)) gas.add(new Option(`${g.label} (×${g.factor})`, id));
  gas.value = mgr.gas[key] ?? "N2";
  gas.addEventListener("change", () => {
    localStorage.setItem(`gas/${key}`, gas.value);
    mgr.send({ kind: "set_gas", key, gas: gas.value });
  });
  const note = make("p", "note");
  gasRow.append(label, gas);
  el.append(name, value, gasRow, note);
  $("pressures").append(el);
  return { el, name, value, gasRow, gas, note };
}

on("btn-upload", upload);
on("btn-rf-port", () => choosePort("rf"));
on("btn-mag-port", () => choosePort("mag"));
on("btn-rf-connect", () => connect("rf"));
on("btn-mag-connect", () => connect("mag"));
on("btn-rf-disconnect", () => mgr.send({ kind: "disconnect_rf" }));
on("btn-mag-disconnect", () => mgr.send({ kind: "disconnect_mag" }));

// ---------- instrument commands ----------

on("btn-rf-on", () => mgr.send({ kind: mgr.rfOn ? "rf_off" : "rf_on" }));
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
on("btn-setpoint", () => mgr.send({ kind: "mag_setpoint", i_set_A: setpointA() }));
on("btn-sweep", () => mgr.send({ kind: "mag_sweeprate", s_Amin: num("sweep", { int: true }) }));
on("btn-hold", () => mgr.send({ kind: "mag_activity", a: 0 }));
on("btn-goto-set", () => mgr.send({ kind: "mag_activity", a: 1 }));
on("btn-goto-zero", () => mgr.send({ kind: "mag_activity", a: 2 }));

$("match").addEventListener("change", refresh);
$("sim").addEventListener("change", refresh);
$("mag-mode").addEventListener("change", refresh);
on("btn-quench", () => mgr.b3t?.link.quench?.());
on("alert-close", () => { $("alert").hidden = true; });

// ---------- setpoint unit ----------

const perUnit = () => ($("setpoint-unit").value === "T" ? B3TMagnet.B_PER_AMP_T : 1); // unit per ampere
const setpointA = () => num("setpoint") / perUnit();

function showEquivalent() {
  const v = $("setpoint").valueAsNumber;
  const tesla = $("setpoint-unit").value === "T";
  const other = tesla ? `${(v / perUnit()).toFixed(3)} A` : `${(v * B3TMagnet.B_PER_AMP_T).toFixed(4)} T`;
  $("setpoint-equiv").textContent = Number.isNaN(v) ? "" : `= ${other}`;
}
let setpointUnit = 1;
$("setpoint-unit").addEventListener("change", () => {
  const el = $("setpoint");
  const digits = $("setpoint-unit").value === "T" ? 4 : 3;
  const amps = el.valueAsNumber / setpointUnit;
  setpointUnit = perUnit();
  el.max = (200 * setpointUnit).toFixed(digits);
  el.min = -el.max;
  el.step = 10 ** -digits;
  if (!Number.isNaN(amps)) el.value = (amps * setpointUnit).toFixed(digits);
  showEquivalent();
});
$("setpoint").addEventListener("input", showEquivalent);
showEquivalent();

// ---------- manager events ----------

const listen = (type, fn) => mgr.addEventListener(type, (e) => fn(e.detail));
listen("status", ({ text, level }) => log(text, level));
listen("warning", ({ text }) => alertBanner(text));
listen("rfConnected", ({ ok }) => setConnected("rf", ok));
listen("magConnected", ({ ok }) => setConnected("mag", ok));
listen("gaugeConnected", ({ type, ok }) => {
  connected[type] = ok;
  connecting[type] = false;
  if (!ok && type === $("gauge-mode").value) led("gauge", false);
  refresh();
});
listen("rfState", ({ on: isOn }) => {
  const button = $("btn-rf-on");
  button.textContent = isOn ? "RF OFF" : "RF ON";
  button.classList.toggle("stop", isOn);
  // The second click of a double-click on RF OFF must not switch RF on again
  button.disabled = !isOn;
  if (!isOn) setTimeout(() => { button.disabled = false; }, 1000);
});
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
    // Text typed for this recording stays; text that came with a loaded file does not.
    const meta = fileName ? { sample: "", notes: "" } : readMeta();
    setData({ rows: [], events: [], ...meta });
    storeDo(async () => {
      await store.clear();
      await store.add({ meta });
    });
  }
  refresh();
});
listen("history", (event) => {
  events.push(event);
  storeDo(() => store.add({ event }));
  plot.redraw();
});
listen("telemetry", ({ row, cycleS, magStatus, pressures, gaugeOk, recorded, rfOk, magOk }) => {
  for (const [key, , digits] of READOUTS) readout[key].textContent = fmt(row[key], digits);
  $("cycle").textContent = cycleS.toFixed(2);
  led("rf", rfOk);
  led("mag", magOk);
  led("gauge", !!gaugeOk[$("gauge-mode").value]);
  showMagStatus(magStatus);
  showPressures(pressures);
  if (!recorded) return;
  rows.push(row);
  unsaved = true;
  $("empty").hidden = true;
  sizePlot();
  storeDo(() => store.add({ ...row, simulated: simulatedRows }));
});

function setConnected(which, ok) {
  connected[which] = ok;
  connecting[which] = false;
  if (!ok) led(which, false);
  if (which === "mag") showMagStatus(null);
  refresh();
}

function showMagStatus(s) {
  const set = (id, text, warn = false) => {
    $(`st-${id}`).textContent = text;
    $(`st-${id}`).classList.toggle(id === "system" ? "bad" : "warn", warn);
  };
  set("system", s ? s.system.join(", ") || "Normal" : "—", !!s?.system.length);
  set("activity", s?.activity ?? "—", !!s?.clamped);
  set("sweep", s?.sweep ?? "—");
  set("control", s?.control ?? "—", !!s && !s.remote);
  set("limits", s ? s.limits.join(", ") || "None" : "—", !!s?.limits.length);
  set("heater", s?.heater ?? "—", !!s?.heaterFault);
  const hints = [];
  if (s && !s.remote) hints.push("In local control the magnet refuses commands. Apply C3 to take control.");
  if (s?.clamped) hints.push("While clamped, Go to setpoint and Go to zero are ignored. Use Hold first.");
  if (s?.switchClosed) hints.push("The persistent switch is closed: R0 and B describe the power supply, not the field in the magnet.");
  $("st-hint").textContent = hints.join(" ");
  $("st-hint").hidden = !hints.length;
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
  let meta;
  const sample = $("sample").value.trim().replace(/[^\p{L}\p{N}.-]+/gu, "-").replace(/^[-.]+|-+$/g, "").slice(0, 40);
  const saved = await saveFile(`${simulatedRows ? "simulation" : "scan"}_${sample && `${sample}_`}${stamp()}.csv`, "text/csv", ".csv", () => {
    count = source.length;
    meta = readMeta();
    return new Blob([toCsv({ rows, events, ...meta })], { type: "text/csv" });
  });
  if (!saved) return;
  log(`Saved ${count} rows to CSV.`);
  const now = readMeta();
  const same = now.sample === meta.sample && now.notes === meta.notes;
  if (rows === source && rows.length === count && !recording && same) {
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
  setData(loaded, file.name);
  log(`Loaded ${rows.length} rows from ${file.name}.`);
}));

on("btn-compare", () => $("compare-files").click());
$("compare-files").addEventListener("change", () => attempt(async () => {
  const files = [...$("compare-files").files];
  $("compare-files").value = "";
  const next = [...plot.compare];
  for (const f of files) {
    if (next.length === MAX_COMPARE) {
      log(`Only ${MAX_COMPARE} files can be compared at once. ${f.name} and later files were not added.`, "error");
      break;
    }
    try {
      const { rows: r } = fromCsv(await f.text());
      if (r.length) next.push({ name: f.name, rows: r });
      else log(`${f.name}: no data.`, "error");
    } catch (e) {
      log(`${f.name}: ${e.message}`, "error");
    }
  }
  showCompare(next);
}));
on("btn-uncompare", () => showCompare([]));
function showCompare(files) {
  plot.setCompare(files);
  sizePlot();
  $("btn-uncompare").hidden = !files.length;
  $("empty").hidden = plot.files().length > 0;
}

for (const id of ["sample", "notes"]) {
  $(id).addEventListener("change", () => {
    if (!rows.length && !recording) return;
    unsaved = true;
    if (!fileName) storeDo(() => store.add({ meta: readMeta() }));
  });
}

// ---------- choice of curves ----------

const saveCurves = () =>
  localStorage.setItem("curves", JSON.stringify({ shown: [...plot.shown], events: plot.showEvents, pressure: true }));
try {
  const c = JSON.parse(localStorage.getItem("curves"));
  if (c) {
    // A choice saved before pressures existed says nothing about them
    plot.shown = new Set(c.pressure ? c.shown : [...c.shown, ...[...plot.shown].filter((k) => k.startsWith("p_"))]);
    plot.showEvents = c.events;
  }
} catch { /* keep the default */ }

function checkbox(label, checked, onChange) {
  const el = document.createElement("label");
  el.className = "check";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.addEventListener("change", () => {
    onChange(box.checked);
    saveCurves();
    sizePlot();
  });
  el.append(box, label);
  $("curve-list").append(el);
  return el;
}
function sizePlot() {
  const height = `${Math.max(420, 80 + 165 * plot.panels().length)}px`;
  if ($("plot").parentElement.style.minHeight !== height) $("plot").parentElement.style.minHeight = height;
  plot.redraw();
}
const pressureBoxes = [];
$("curves").addEventListener("toggle", () => {
  const seen = plot.pressures();
  for (const [key, el] of pressureBoxes) el.hidden = !seen.has(key);
  pressureTitle.hidden = !seen.size;
});
let pressureTitle;
for (const p of PANELS) {
  const title = document.createElement("p");
  title.textContent = p.title;
  $("curve-list").append(title);
  if (p.log) pressureTitle = title;
  for (const s of p.series) {
    const el = checkbox(s.label, plot.shown.has(s.key), (v) => (v ? plot.shown.add(s.key) : plot.shown.delete(s.key)));
    if (p.log) pressureBoxes.push([s.key, el]);
  }
}
$("curve-list").append(document.createElement("hr"));
checkbox("Event markers", plot.showEvents, (v) => { plot.showEvents = v; });
document.addEventListener("pointerdown", (e) => {
  if (!$("curves").contains(e.target)) $("curves").open = false;
});
sizePlot();

on("btn-reset", () => plot.resetView());
on("btn-png", () => saveFile(`plot_${stamp()}.png`, "image/png", ".png", () => plot.toBlob()));

window.addEventListener("beforeunload", (e) => {
  if (anyOf(connected) || connecting.mag || recording || unsaved) e.preventDefault();
});

// ---------- start ----------

async function offerRecovery() {
  const records = await store.all();
  const old = records.filter((r) => !r.meta && !r.event);
  if (!old.length || recording) return;
  const when = new Date(old[0].t_epoch * 1000).toLocaleString();
  $("recover-text").textContent = `A recording from ${when} (${old.length} rows) was not saved.`;
  $("recover").hidden = false;
  on("btn-recover", () => {
    $("recover").hidden = true;
    if (recording) return;
    simulatedRows = old[0].simulated;
    setData({
      rows: old,
      events: records.filter((r) => r.event).map((r) => r.event),
      sample: "",
      notes: "",
      ...records.findLast((r) => r.meta)?.meta,
    });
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
