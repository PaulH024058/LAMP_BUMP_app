import test from "node:test";
import assert from "node:assert/strict";
import { DeviceManager } from "../web/js/manager.js";
import { RFGenerator, CitoGenerator, B3TMagnet, BumpMagnet, CommandLane, parseNumber, decodeB3TStatus } from "../web/js/devices.js";
import { SerialLink } from "../web/js/links.js";
import { SimRF, SimCito, SimB3T, SimBump } from "../web/js/sim.js";
import { uploadSketch } from "../web/js/uploader.js";
import { FIRMWARE } from "../web/js/bump-firmware.js";
import { ByteLink } from "../web/js/links.js";
import { correctForGas, formatPressure, GAUGES, MksGauge } from "../web/js/gauges.js";
import { SimPfeiffer, SimMks, SimMks2 } from "../web/js/sim.js";
import { sleep } from "../web/js/timers.js";
import { toCsv, fromCsv, COLUMNS } from "../web/js/csv.js";

const until = async (cond, ms = 4000) => {
  for (const end = Date.now() + ms; !cond();) {
    if (Date.now() > end) throw new Error(`timed out: ${cond}`);
    await sleep(5);
  }
};

async function withManager(opts, fn) {
  const m = new DeviceManager({ pollS: 0.05, rfGapS: 0, magGapS: 0, ...opts });
  m.messages = [];
  m.telemetry = [];
  m.addEventListener("status", (e) => m.messages.push(e.detail.text));
  m.addEventListener("telemetry", (e) => m.telemetry.push(e.detail));
  const loop = m.run();
  try {
    await fn(m);
  } finally {
    await m.stop();
    await loop;
    await m._disconnectRf(true);
    await m._disconnectMag(true);
    for (const type of [...m.gauges.keys()]) await m._disconnectGauge(type, true);
  }
}
const connectRf = async (m, link = new SimRF()) => {
  m.send({ kind: "connect_rf", link, label: "sim", addr_mb: 1 });
  await until(() => m.rf);
  return link;
};
const connectB3T = async (m, link = new SimB3T()) => {
  m.send({ kind: "connect_mag", mode: "B3T", link, label: "sim" });
  await until(() => m.b3t && !m.current);
  return link;
};

test("RF frames match the Python app byte for byte", () => {
  assert.deepEqual(RFGenerator.frame(0, 0x4f, 1), [0x00, 0x4f, 0x00, 0x01, 0x4e]);
  assert.deepEqual(RFGenerator.frame(0, 0x41, 300), [0x00, 0x41, 0x01, 0x2c, 0x6c]);
  assert.deepEqual(RFGenerator.frame(1, 0xd5, 0), [0x01, 0xd5, 0x00, 0x00, 0xd4]);
});

test("numbers: an empty or refused reply is NaN, never zero", () => {
  for (const s of ["", " ", "R0", "0x10", "1.2.3", "Infinity"]) assert.ok(Number.isNaN(parseNumber(s)), s);
  assert.equal(parseNumber("+12.345"), 12.345);
  assert.equal(parseNumber("-0.5"), -0.5);
});

test("lane: urgent goes first, gap is kept, cancelled commands are not sent", async () => {
  const lane = new CommandLane(0.05);
  const order = [];
  const times = [];
  const job = (n) => () => { order.push(n); times.push(performance.now()); };
  let stop = false;
  await Promise.all([
    lane.run(job("a")),
    lane.run(job("b"), { cancelled: () => stop }),
    lane.run(job("c")),
    lane.run(() => { job("urgent")(); stop = true; }, { urgent: true }),
  ]);
  assert.deepEqual(order, ["a", "urgent", "c"]);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 45);
});

test("RF commands and telemetry", () => withManager({}, async (m) => {
  const link = await connectRf(m);
  m.send({ kind: "set_power", power_w: 100 });
  m.send({ kind: "rf_on" });
  await until(() => m.telemetry.at(-1)?.row.P_fwd_W === 100);
  const { row, rfOk } = m.telemetry.at(-1);
  assert.equal(row.CT_permil, 500);
  assert.ok(row.Vdc_V > 0 && row.RFpeak_V > row.Vdc_V);
  assert.ok(Number.isNaN(row.B_T));
  assert.ok(rfOk);
  assert.ok(link.state.on);
}));

test("RF OFF right after other clicks is sent, and cancels a waiting RF ON", () =>
  withManager({ rfGapS: 0.03 }, async (m) => {
    const link = await connectRf(m);
    m.send({ kind: "set_power", power_w: 50 });
    m.send({ kind: "rf_on" });
    m.send({ kind: "rf_off" });
    m.send({ kind: "set_match_mode", mode: "Automatic" });
    await until(() => link.state.mode === 2);
    const onOff = link.log.filter((f) => f[1] === 0x4f).map((f) => f[3]);
    assert.deepEqual(onOff, [0]);
    assert.equal(link.state.power, 50);
  }));

test("RF OFF does not wait for a slow telemetry cycle", () => withManager({ rfGapS: 0.2 }, async (m) => {
  const link = await connectRf(m);
  await sleep(300); // in the middle of a cycle that takes over 1.2 s
  const t = Date.now();
  m.send({ kind: "rf_off" });
  await until(() => link.log.some((f) => f[1] === 0x4f));
  assert.ok(Date.now() - t < 500, `${Date.now() - t} ms`);
}));

test("optimizer lowers reflected power, stops on RF OFF and never parks on a worse point", { timeout: 60000 }, () =>
  withManager({}, async (m) => {
    const link = await connectRf(m);
    m.send({ kind: "set_power", power_w: 1000 });
    m.send({ kind: "rf_on" });
    m.send({ kind: "auto_pc_params", step: 60, interval: 0.05 });
    m.send({ kind: "set_match_mode", mode: "Automatic (Computer)" });
    const before = link.mismatch();
    // Telemetry runs between optimizer steps, so it sees where each step ended.
    await until(() => {
      const row = m.telemetry.at(-1)?.row;
      return row?.P_fwd_W === 1000 && row.P_refl_W < (before * 1000) / 3;
    }, 30000);
    m.send({ kind: "rf_off" });
    await until(() => !link.state.on);
    m.send({ kind: "auto_pc_stop" });
    await sleep(1500);
    assert.ok(link.mismatch() < before / 3);
    const n = link.log.filter((f) => f[1] === 0x45).length;
    await sleep(400);
    assert.equal(link.log.filter((f) => f[1] === 0x45).length, n);
  }));

test("B3T: exact commands, refusals are reported, field comes from R0", () => withManager({}, async (m) => {
  const link = await connectB3T(m);
  m.send({ kind: "mag_setpoint", i_set_A: 1.5 });
  await until(() => m.messages.some((s) => s.includes("REFUSED")));
  link.log.length = 0;
  m.send({ kind: "mag_control_state", c: 3 });
  link.state.activity = 0;
  m.send({ kind: "mag_setpoint", i_set_A: 0.01 });
  m.send({ kind: "mag_sweeprate", s_Amin: 24 });
  m.send({ kind: "mag_polarity", p: 4 });
  m.send({ kind: "mag_activity", a: 1 });
  await until(() => link.state.i === 0.01);
  assert.deepEqual(link.log.filter((c) => !"RX".includes(c[0])), ["C3", "I0.010", "S24", "P4", "A1"]);
  await until(() => m.telemetry.at(-1)?.row.I0_A === 0.01);
  assert.equal(m.telemetry.at(-1).row.B_T, 0.01 * B3TMagnet.B_PER_AMP_T);
}));

test("B3T sweep rate: 25 A/min, 20 above 10 A, either polarity", () => withManager({}, async (m) => {
  const link = await connectB3T(m);
  link.state.control = 3;
  for (const [i, asked, sent] of [[5, 100, 25], [10.5, 100, 20], [-10.5, 25, 20], [10.5, 12, 12]]) {
    link.state.i = i;
    await until(() => Math.abs(m.lastR2 - i) < 0.01);
    m.send({ kind: "mag_sweeprate", s_Amin: asked });
    await until(() => link.state.rate === sent);
  }
}));

test("B3T: the limit is right for a command sent just after connecting", () => withManager({}, async (m) => {
  const link = new SimB3T();
  Object.assign(link.state, { control: 3, i: 50 });
  m.send({ kind: "connect_mag", mode: "B3T", link, label: "sim" });
  m.send({ kind: "mag_sweeprate", s_Amin: 25 });
  await until(() => link.state.rate !== 5);
  assert.equal(link.state.rate, 20);
}));

test("Hold wins over a waiting Go to setpoint", () => withManager({ magGapS: 0.03 }, async (m) => {
  const link = await connectB3T(m);
  link.state.control = 3;
  m.send({ kind: "mag_activity", a: 1 });
  m.send({ kind: "mag_activity", a: 0 });
  await until(() => link.log.includes("A0"));
  await sleep(200);
  assert.ok(!link.log.includes("A1"));
}));

test("C3, Hold, Go to setpoint clicked quickly work from power-up", () => withManager({ magGapS: 0.02 }, async (m) => {
  const link = await connectB3T(m); // local and clamped
  await sleep(60); // in the middle of a cycle
  m.send({ kind: "mag_control_state", c: 3 });
  m.send({ kind: "mag_activity", a: 0 });
  m.send({ kind: "mag_activity", a: 1 });
  await until(() => link.state.activity === 1);
  assert.deepEqual(link.log.filter((c) => "CA".includes(c[0])), ["A0", "C3", "A0", "A1"]);
}));

test("a late magnet reply is not taken for the next one", async () => {
  const link = new SimB3T();
  const b3t = new B3TMagnet(link);
  await b3t.open();
  link._push([..."R+99.0\r"].map((c) => c.charCodeAt(0)));
  assert.equal(await b3t.readR0A(), 0);
});

test("BUMP: calibration, newest value only, NaN when the stream stops", async () => {
  const link = new SimBump();
  link.open = async () => { link.isOpen = true; };
  const bump = new BumpMagnet(link, { bootMs: 0 });
  const line = (s) => link._push([...s].map((c) => c.charCodeAt(0)));
  await bump.open();
  line("8730\r\n2.10000\r\n2.20000\r\n2.4");
  await sleep(20);
  line("8730\r\n");
  await sleep(20);
  assert.ok(Math.abs(bump.readB() - ((2.4873 - 2.462) / 0.06365 * 0.0189 + 0.0037)) < 1e-12);
  await sleep(1050);
  assert.ok(Number.isNaN(bump.readB()));
  await bump.close();
});

test("recording contains only rows taken after it starts", () => withManager({}, async (m) => {
  await connectB3T(m);
  m.send({ kind: "start_recording" });
  await until(() => m.telemetry.filter((t) => t.recorded).length >= 3);
  m.send({ kind: "stop_recording" });
  const rec = m.telemetry.filter((t) => t.recorded).map((t) => t.row.elapsed_s);
  assert.ok(rec[0] >= 0 && rec[0] < 0.5);
  assert.ok(rec.every((v, i) => i === 0 || v > rec[i - 1]));
}));

/** Minimal Web Serial port. */
class FakePort {
  options = null;
  async open(o) {
    this.options = o;
    this.written = [];
    this._fresh();
    this.writable = new WritableStream({ write: (b) => { this.written.push(...b); } });
  }
  _fresh() { this.readable = new ReadableStream({ start: (c) => { this.ctl = c; } }); }
  async setSignals() { throw new Error("not supported"); }
  async close() {
    if (this.readable?.locked || this.writable?.locked) throw new Error("locked");
    this.closed = true;
  }
}

test("SerialLink: survives a framing error, reports an unplug, closes cleanly", async () => {
  const port = new FakePort();
  const link = new SerialLink(port, { baudRate: 9600 });
  let lost = 0;
  link.onLost = () => lost++;
  await link.open();
  await link.write([1, 2]);
  assert.deepEqual(port.written, [1, 2]);
  port.ctl.enqueue(new Uint8Array([7]));
  port.ctl.enqueue(new Uint8Array([8, 9]));
  assert.deepEqual(await link.readBytes(3, 200), [7, 8, 9]);

  const old = port.ctl;
  port._fresh();
  old.error(new Error("framing"));
  await sleep(20);
  port.ctl.enqueue(new Uint8Array([5]));
  assert.deepEqual(await link.readBytes(1, 200), [5]);
  assert.equal(lost, 0);

  const last = port.ctl;
  port.readable = null;
  last.error(new Error("unplugged"));
  await sleep(20);
  assert.equal(lost, 1);

  const p2 = new FakePort();
  const l2 = new SerialLink(p2, {});
  l2.onLost = () => assert.fail("a normal close is not a lost link");
  await l2.open();
  await l2.close();
  assert.ok(p2.closed);
});

test("an unplugged generator is reported and released", () => withManager({}, async (m) => {
  const link = await connectRf(m);
  let text = "";
  m.addEventListener("warning", (e) => { text = e.detail.text; });
  link.onLost();
  await until(() => !m.rf);
  assert.match(text, /may still be ON/);
}));

test("sweep is slowed down near 10 A, also when the rate was set on the front panel", () => withManager({}, async (m) => {
  const link = await connectB3T(m);
  Object.assign(link.state, { control: 3, i: 9.9, rate: 25, set: 50, activity: 1 });
  await until(() => link.state.rate === 20);
  assert.ok(Math.abs(link.state.i) < 10.2);
  assert.equal(link.log.filter((c) => c[0] === "S").length, 1);
  link.state.i = 2; // back down: not sped up again
  await sleep(300);
  assert.equal(link.state.rate, 20);
  Object.assign(link.state, { i: -30, rate: 24 });
  await until(() => link.state.rate === 20);
}));

test("no slowdown at low current or at an allowed rate", () => withManager({}, async (m) => {
  const link = await connectB3T(m);
  Object.assign(link.state, { control: 3, i: 5, rate: 25 });
  await sleep(300);
  link.state.rate = 12;
  link.state.i = 60;
  await sleep(300);
  assert.equal(link.log.filter((c) => c[0] === "S").length, 0);
}));

test("a refused slowdown is reported once", () => withManager({}, async (m) => {
  const warnings = [];
  m.addEventListener("warning", (e) => warnings.push(e.detail.text));
  const link = await connectB3T(m); // local mode
  Object.assign(link.state, { i: 30, rate: 25 });
  await sleep(500);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /refused/);
}));

test("history: settings at the start, then each command with its time", () => withManager({}, async (m) => {
  const history = [];
  m.addEventListener("history", (e) => history.push(e.detail));
  await connectRf(m);
  await connectB3T(m);
  m.send({ kind: "set_power", power_w: 80 });
  await until(() => m.rf && m.messages.some((s) => s.includes("80 W")));
  assert.equal(history.length, 0);
  m.send({ kind: "start_recording" });
  m.send({ kind: "set_manual_ctcl", ct: 400, cl: 300 });
  m.send({ kind: "rf_off" });
  m.send({ kind: "mag_setpoint", i_set_A: 1 }); // refused: local mode
  await until(() => history.length === 4);
  assert.match(history[0].text, /Set before start: RF generator: 13.56 MHz \| Power set: 80 W/);
  assert.equal(history[1].text, "RF OFF sent");
  assert.equal(history[2].text, "Manual CT/CL set: CT=400 permil, CL=300 permil");
  assert.match(history[3].text, /REFUSED/);
  assert.ok(history.every((h, i) => h.t >= 0 && (i === 0 || h.t >= history[i - 1].t)));
}));

test("status: every field of the handbook", () => {
  const s = decodeB3TStatus("X00A1C3H1M11P03");
  assert.deepEqual([s.system, s.limits, s.activity, s.control, s.heater, s.sweep, s.remote, s.clamped, s.switchClosed],
    [[], [], "To setpoint", "Remote & Unlocked", "On", "Sweeping", true, false, false]);
  const q = decodeB3TStatus("X12A4C2H2M40P00");
  assert.ok(q.quenched && q.clamped && q.switchClosed && !q.remote);
  assert.deepEqual([q.system, q.limits, q.profile, q.sweep], [["Quenched"], ["Negative voltage limit"], "slow", "At rest"]);
  assert.deepEqual(decodeB3TStatus("X48A0C5H5M02P00").system, ["Warming up"]);
  assert.deepEqual(decodeB3TStatus("X48A0C5H5M02P00").limits, ["Outside positive current limit"]);
  assert.equal(decodeB3TStatus("X48A0C5H5M02P00").control, "Auto-run-down");
  assert.ok(decodeB3TStatus("X80A0C1H5M03P00").heaterFault);
  for (const bad of ["", "X", "?X", "R+1.0", "X00A1C3H1M11", "X00A1C3H1M11P031"]) assert.equal(decodeB3TStatus(bad), null);
});

test("quench alarm: raised once with the trip current, logged, and cleared", () => withManager({}, async (m) => {
  const warnings = [];
  const history = [];
  m.addEventListener("warning", (e) => warnings.push(e.detail.text));
  m.addEventListener("history", (e) => history.push(e.detail.text));
  const link = await connectB3T(m);
  Object.assign(link.state, { control: 3, activity: 0, i: 42 });
  m.send({ kind: "start_recording" });
  await until(() => m.telemetry.at(-1)?.magStatus?.activity === "Hold");
  assert.equal(warnings.length, 0);
  link.quench();
  await until(() => warnings.length);
  await sleep(300);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /QUENCH.*42\.000 A/);
  assert.ok(m.telemetry.at(-1).magStatus.quenched);
  m.send({ kind: "mag_activity", a: 0 });
  await until(() => history.includes("Magnet alarm cleared: Quenched"));
  assert.ok(history.some((h) => h.startsWith("MAGNET QUENCH")));
}));

test("an unreadable status leaves the readings alone and is reported once", () => withManager({}, async (m) => {
  const link = new SimB3T();
  const handle = link.handle.bind(link);
  link.handle = (c) => (c === "X" ? "?X" : handle(c));
  await connectB3T(m, link);
  await until(() => m.telemetry.length > 6);
  assert.equal(m.telemetry.at(-1).magStatus, null);
  assert.equal(m.telemetry.at(-1).row.I0_A, 0);
  assert.equal(m.messages.filter((s) => s.includes("not understood")).length, 1);
}));

const makeRow = (t) => ({ ...Object.fromEntries(COLUMNS.map((c, i) => [c, i + 0.5])), elapsed_s: t });

test("CSV round trip with events, sample and notes", () => {
  const data = {
    rows: [makeRow(0.5), { ...makeRow(1), B_T: NaN }, makeRow(1.5)],
    events: [{ t: 0, text: 'Set before start: A | B, "x"' }, { t: 0.7, text: "RF ON sent" }, { t: 0.8, text: "Power set: 5 W" }, { t: 1.9, text: "RF OFF sent" }],
    sample: "Si, no 3",
    notes: "first line | second",
  };
  assert.deepEqual(fromCsv(toCsv(data)), data);
  assert.ok(toCsv({ rows: [makeRow(0)], notes: "a\r\n b" }).includes(",a | b\r\n"));
});

test("CSV files from earlier versions", () => {
  const py = `${COLUMNS.join(",")}\r\n1767225600.25,0.0,120,340,500,480,100,3,nan,nan,0.0123\r\n`;
  const { rows: [r], events } = fromCsv(py);
  assert.equal(r.Vdc_V, 120);
  assert.ok(Number.isNaN(r.I0_A));
  assert.deepEqual(events, []);
  assert.throws(() => fromCsv("a,b\n1,2"), /Missing column/);
});

const hex = (bytes) => bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
const connectCito = async (m, link = new SimCito()) => {
  m.send({ kind: "connect_rf", mode: "CITO", link, label: "sim" });
  await until(() => m.rf);
  return link;
};

test("Cito: frames match the InstrumentKit driver byte for byte", () => withManager({}, async (m) => {
  const link = await connectCito(m);
  m.send({ kind: "set_power", power_w: 10 });
  m.send({ kind: "rf_on" });
  await until(() => m.telemetry.at(-1)?.row.P_fwd_W === 10);
  const { row, rfOk } = m.telemetry.at(-1);
  assert.equal(row.P_refl_W, 0.3);
  assert.ok(rfOk && Number.isNaN(row.Vdc_V) && Number.isNaN(row.CT_permil));
  m.send({ kind: "rf_off" });
  await until(() => m.telemetry.at(-1).row.P_fwd_W === 0);
  const sent = new Set(link.log.map(hex));
  for (const f of ["0a4203e9000000017e5f", "0a4203e900000000bf9f", "0a4204b6000027103019", "0a411f550001eaa1", "0a41000a0001dd67"]) assert.ok(sent.has(f), f);
}));

test("Cito: no matchbox commands, power limit, refusals explained", () => withManager({}, async (m) => {
  const link = await connectCito(m);
  m.send({ kind: "set_power", power_w: 601 });
  m.send({ kind: "set_match_mode", mode: "Manual" });
  m.send({ kind: "set_manual_ctcl", ct: 1, cl: 1 });
  delete link.params[1206];
  m.send({ kind: "set_power", power_w: 5 });
  await until(() => m.messages.some((t) => t.includes("unknown parameter")));
  assert.ok(m.messages.some((t) => t.includes("from 0 to 600 W")));
  assert.equal(m.messages.filter((t) => t.includes("no matchbox")).length, 2);
}));

test("Cito: a silent or garbled generator does not connect, an unconfirmed RF OFF warns", () => withManager({}, async (m) => {
  const warnings = [];
  m.addEventListener("warning", (e) => warnings.push(e.detail.text));
  const silent = new SimCito();
  silent.receive = () => {};
  m.send({ kind: "connect_rf", mode: "CITO", link: silent, label: "sim" });
  await until(() => m.messages.some((t) => /did not answer.*parity/.test(t)));
  const garbled = new SimCito();
  garbled.receive = function () { this.reply([0x0a, 0x41, 4, 0, 0, 0, 1, 9, 9]); };
  m.send({ kind: "connect_rf", mode: "CITO", link: garbled, label: "sim" });
  await until(() => m.messages.some((t) => t.includes("not understood")));
  assert.equal(m.rf, null);

  const link = await connectCito(m);
  const offs = [];
  link.receive = (f) => { if (f[1] === 0x42) offs.push(f); };
  m.send({ kind: "rf_off" });
  await until(() => warnings.length === 1);
  assert.equal(offs.length, 3);
  assert.match(warnings[0], /may still be ON/);
}));

test("BUMP: says what is wrong when no voltage arrives", async () => {
  const problemFor = async (boot, after) => {
    const link = new SimBump();
    link.open = async () => { link.isOpen = true; link._push(boot); };
    const bump = new BumpMagnet(link, { bootMs: 0 });
    await bump.open();
    link._push(after);
    await sleep(50);
    assert.equal(bump.problem(), ""); // too early
    bump.openedAt -= 5;
    await sleep(2100);
    await bump.close();
    return bump.problem();
  };
  const [none, boot, other, good] = await Promise.all([
    problemFor([], []),
    problemFor([0xf9, 2, 5], []), // StandardFirmata announces itself, then is silent
    problemFor([], [..."x\r\nhello\r\n"].map((c) => c.charCodeAt(0))),
    problemFor([], [..."1\r\n2.5\r\n"].map((c) => c.charCodeAt(0))),
  ]);
  assert.match(none, /nothing arrives/);
  assert.match(boot, /then nothing/);
  assert.match(other, /"hello"/);
  assert.equal(good, "");
});

/** Arduino bootloader (STK500v1) that answers only at its own speed. */
class FakeUno extends ByteLink {
  constructor(board, baud) { super(); Object.assign(this, { board, baud }); }
  async open() {}
  async close() {}
  async setSignals() {}
  async write(b) {
    const { board } = this;
    if (this.baud !== board.baud) return;
    const at = board.at;
    let data = [];
    if (b[0] === 0x75) data = board.chip;
    else if (b[0] === 0x55) board.at = (b[1] | (b[2] << 8)) * 2;
    else if (b[0] === 0x64) board.flash.set(b.slice(4, -1), at);
    else if (b[0] === 0x74) data = [...board.flash.slice(at, at + b[2])];
    if (b[0] === 0x74 && board.bad) data[5] ^= 1;
    board.log.push(b[0]);
    this._push([0x14, ...data, 0x10]);
  }
}
const uno = (o) => ({ baud: 115200, chip: [0x1e, 0x95, 0x0f], flash: new Uint8Array(32768).fill(0xff), at: 0, log: [], ...o });

test("sketch upload: written and checked, also with the older bootloader speed", async () => {
  for (const baud of [115200, 57600]) {
    const board = uno({ baud });
    let part = 0;
    await uploadSketch((b) => new FakeUno(board, b), (x) => { part = x; });
    assert.deepEqual(board.flash.slice(0, FIRMWARE.length), FIRMWARE);
    assert.equal(part, 1);
    assert.equal(board.log.at(-1), 0x51);
  }
});

test("sketch upload: one request per reset until answered, restarts after a lost reply", async () => {
  const board = uno();
  let resets = 0;
  let unanswered = 0;
  class Slow extends FakeUno {
    async setSignals(s) { if (s.dataTerminalReady) { resets++; unanswered = 0; } }
    async write(b) {
      if (resets === 1) assert.equal(++unanswered, 1); // still blinking: stays silent
      else if (resets === 2 && b[0] === 0x64) return; // reply lost
      else await super.write(b);
    }
  }
  await uploadSketch((b) => new Slow(board, b));
  assert.equal(resets, 3);
  assert.deepEqual(board.flash.slice(0, FIRMWARE.length), FIRMWARE);
});

test("sketch upload: another chip is left untouched, a bad write is reported", async () => {
  const mega = uno({ chip: [0x1e, 0x98, 0x01] });
  await assert.rejects(uploadSketch((b) => new FakeUno(mega, b)), /another chip \(1e9801\)/);
  assert.ok(!mega.log.includes(0x64));
  await assert.rejects(uploadSketch((b) => new FakeUno(uno({ bad: true }), b)), /read back/);
  await assert.rejects(uploadSketch((b) => new FakeUno(uno({ baud: 1 }), b)), /did not answer/);
});

const connectGauge = async (m, type, link) => {
  m.send({ kind: "connect_gauge", type, link, label: "sim" });
  await until(() => m.gauges.has(type));
  await until(() => m.telemetry.at(-1)?.gaugeOk[type]);
  return link;
};
const close = (a, b) => assert.ok(Math.abs(a / b - 1) < 0.03, `${a} is not about ${b}`);

test("gas conversion: only below 1 mbar", () => {
  assert.equal(correctForGas(0.5, "Ar"), 0.85);
  assert.equal(correctForGas(1, "Ar"), 1);
  assert.equal(correctForGas(1000, "He"), 1000);
  assert.ok(Number.isNaN(correctForGas(NaN, "Ar")));
  assert.deepEqual([0.00123, 12.3, NaN, undefined, -0.002].map(formatPressure), ["1.23e-3", "12.30", "—", "—", "-2.00e-3"]);
});

test("pressure: three controllers at once, mbar, conversion in the app, no setting ever written", () => withManager({}, async (m) => {
  const history = [];
  m.addEventListener("history", (e) => history.push(e.detail.text));
  const tpg = await connectGauge(m, "TPG", new SimPfeiffer());
  const maxi = await connectGauge(m, "MAXI", new SimPfeiffer(true));
  const mks = await connectGauge(m, "MKS", new SimMks2());
  m.send({ kind: "start_recording" });
  m.send({ kind: "set_gas", key: "TPG1", gas: "Ar" });
  m.send({ kind: "set_gas", key: "TPG2", gas: "Ar" }); // PKR: not a plain Pirani
  await until(() => m.telemetry.at(-1).row.p_TPG1_mbar > 0.012);
  const { row, pressures } = m.telemetry.at(-1);
  close(row.p_TPG1_indicated_mbar, 8e-3);
  assert.equal(row.p_TPG1_mbar, row.p_TPG1_indicated_mbar * 1.7);
  assert.equal(row.p_TPG2_mbar, row.p_TPG2_indicated_mbar);
  close(row.p_MAXI2_mbar, 3e-6);
  close(row.p_MKS1_mbar, 0.05 * 1.333224);
  assert.deepEqual(pressures.map((p) => p.key), ["TPG1", "TPG2", "MAXI1", "MAXI2", "MKS1", "MKS2"]);
  assert.match(pressures[5].status, /Not set to a pressure unit/);
  assert.ok(history.includes("TPG 362 ch. 1 gas: Argon (x1.7 below 1 mbar)"));

  const allowed = { TPG: /^(TID|UNI|GAS|COR|PRX)$/, MAXI: /^(TID|UNI|CA\d|PR\d)$/, MKS: /^(r|\?(RG|AV)\d)$/ };
  for (const [type, link] of Object.entries({ TPG: tpg, MAXI: maxi, MKS: mks })) {
    assert.ok(link.log.length > 3 && link.log.every((c) => allowed[type].test(c)), type);
  }
}));

test("pressure: units, gauge errors, and a correction already made by the controller", () => withManager({}, async (m) => {
  const tpg = new SimPfeiffer();
  Object.assign(tpg.state, { ids: ["TPR/PCR", "TPR/PCR"], unit: 2, p: [2, 2], gas: [1, 7], cor: [1, 1.5] });
  await connectGauge(m, "TPG", tpg);
  for (const key of ["TPG1", "TPG2"]) m.send({ kind: "set_gas", key, gas: "He" });
  await until(() => m.telemetry.length > 3);
  const last = () => m.telemetry.at(-1);
  close(last().row.p_TPG1_mbar, 0.02); // Pa, not converted a second time
  close(last().row.p_TPG2_mbar, 0.02);
  assert.deepEqual(last().pressures.map((p) => p.already), ["Argon", "factor 1.5"]);
  assert.ok(m.messages.some((t) => t.includes("already corrects (Argon)")));
  tpg.state.status = [1, 4];
  await until(() => last().pressures[0].status === "Underrange");
  assert.equal(last().pressures[1].status, "Sensor off");
  assert.ok(Number.isNaN(last().row.p_TPG1_mbar));

  const maxi = new SimPfeiffer(true);
  maxi.state.cor[0] = 1.7;
  await connectGauge(m, "MAXI", maxi);
  assert.equal(last().pressures.find((p) => p.key === "MAXI1").already, "factor 1.7");
}));

test("pressure: power-up stream and echo are skipped, a silent controller is reported and its values expire", () => withManager({}, async (m) => {
  const tpg = new SimPfeiffer();
  const receive = tpg.receive.bind(tpg);
  tpg.receive = (b) => { // RS-485 adapter that echoes, after a line of the power-up stream
    tpg._push([...`0,1.0000E+00\r\n`].map((c) => c.charCodeAt(0)).concat(b));
    receive(b);
  };
  // the stream stops at the first byte
  tpg.receive = ((f) => (b) => (b[0] === 5 ? receive(b) : f(b)))(tpg.receive);
  await connectGauge(m, "TPG", tpg);
  close(m.telemetry.at(-1).row.p_TPG1_mbar, 8e-3);
  tpg.receive = () => {};
  await until(() => !m.telemetry.at(-1).gaugeOk.TPG);
  assert.equal(m.telemetry.at(-1).pressures[0].status, "No answer");

  const silent = new SimMks();
  silent.receive = () => {};
  m.send({ kind: "connect_gauge", type: "MKS", link: silent, label: "sim" });
  await until(() => m.messages.some((t) => /PR4000B connect failed.*did not answer/.test(t)));
  assert.ok(!m.gauges.has("MKS"));
}));

test("CSV: pressure columns only when there is a gauge, and kept when the file is saved again", () => {
  const r = { ...makeRow(0.5), p_TPG1_mbar: 1.7e-7, p_TPG1_indicated_mbar: 1e-7 };
  const data = { rows: [r, { ...r, elapsed_s: 1, p_TPG1_mbar: NaN }], events: [], sample: "", notes: "" };
  assert.deepEqual(fromCsv(toCsv(data)), data);
  assert.ok(!toCsv({ rows: [makeRow(0)] }).includes("p_"));
  assert.match(toCsv({ rows: [makeRow(0), r] }).split("\r\n")[1], /,nan,nan,,,$/);
  assert.equal(GAUGES.MKS.serial.dataBits, 7);
});

test("RF: the reply to a command is never taken for a reading", () => withManager({ pollS: 0 }, async (m) => {
  await connectRf(m);
  m.send({ kind: "set_power", power_w: 100 });
  for (let i = 0; i < 15; i++) {
    m.send({ kind: i % 2 ? "rf_off" : "rf_on" });
    await sleep(37);
  }
  const rows = m.telemetry.slice(m.telemetry.findIndex((t) => t.rfOk)); // once connected
  assert.ok(rows.length > 5);
  for (const { row } of rows) {
    assert.ok([0, 100].includes(row.P_fwd_W), `forward ${row.P_fwd_W}`);
    assert.equal(row.CT_permil, 500);
  }
}));

test("RF state: follows commands, power switched on elsewhere, and a disconnect", () => withManager({}, async (m) => {
  const states = [];
  m.addEventListener("rfState", (e) => states.push(e.detail.on));
  const link = await connectRf(m);
  m.send({ kind: "rf_on" }); // at 0 W: known from the command alone
  await until(() => m.rfOn);
  m.send({ kind: "set_power", power_w: 100 });
  await until(() => m.telemetry.at(-1)?.row.P_fwd_W === 100);
  m.send({ kind: "rf_off" });
  await until(() => !m.rfOn);
  const n = m.telemetry.length;
  await until(() => m.telemetry.length > n + 3);
  assert.deepEqual(states, [true, false]); // no flicker from a reading taken before RF OFF
  link.state.on = true; // at the generator's front panel
  await until(() => m.rfOn);
  m.send({ kind: "disconnect_rf" });
  await until(() => !m.rf);
  assert.deepEqual(states, [true, false, true, false]);
}));

test("PR4000B-S: ASCII and binary replies, valve state kept, only reading commands", async () => {
  for (const binary of [false, true]) for (const on of [0, 1]) {
    await withManager({}, async (m) => {
      const mks = new SimMks();
      Object.assign(mks.state, { binary, on, v: 0.123, unit: 6 });
      await connectGauge(m, "MKS", mks);
      const last = () => m.telemetry.at(-1);
      close(last().row.p_MKS1_mbar, 0.00123); // Pa
      assert.equal(last().pressures.length, 1);
      mks.state.overflow = true;
      await until(() => last().pressures[0].status === "Out of range");
      assert.equal(mks.state.on, on);
      assert.ok(mks.log.every((c) => /^([abcr']|![`b])$/.test(c)), String(mks.log));
    });
  }
});

test("PR4000B-S: never asked for its value when it is not set to a pressure sensor", () => withManager({}, async (m) => {
  const mks = new SimMks();
  mks.state.sensor = 1; // flow
  await connectGauge(m, "MKS", mks);
  assert.match(m.telemetry.at(-1).pressures[0].status, /SENSOR to PRES/);
  assert.ok(!mks.log.some((c) => c.startsWith("!")));
}));

test("PR4000B-S: the binary float format of the manual", () => {
  // 1.0 = 3F 80 00 00: head carries bits 7 and 6 of 3F (00) and of 80 (10)
  assert.equal(MksGauge.decodeFloat("\x48\x7f\x40\x40\x40\x40\x40\x40"), 1);
  assert.equal(MksGauge.decodeFloat("\x48\x7f\x40\x00\x40\x40\x40\x00"), 1); // unused bytes sent as 0
});

test("cito: the example messages of the manual", () => {
  const { ADDR, PARAM } = CitoGenerator;
  assert.deepEqual([ADDR, 0x42, PARAM.RF >> 8, PARAM.RF & 255], [0x0a, 0x42, 0x03, 0xe9]);
  assert.deepEqual([ADDR, 0x41, PARAM.FORWARD_MW >> 8, PARAM.FORWARD_MW & 255], [0x0a, 0x41, 0x1f, 0x55]);
});
