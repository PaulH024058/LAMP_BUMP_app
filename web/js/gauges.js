// Pressure gauge controllers. Everything here only reads: no setting is ever written.
// Each controller is polled on its own port, so it does not slow the RF and magnet cycle.
// Protocols: manuals Pfeiffer BG 5510 (TPG 36x), Pfeiffer BG 805 186 (TPG 256 A) and MKS
// Y-1954001 (PR4000B-S); the open-source driver MSL-Equipment for the two-channel PR4000B.

import { mono, sleep } from "./timers.js";
import { parseNumber } from "./devices.js";

const SERIAL = { baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" };
export const GAUGES = {
  TPG: { name: "TPG 362", short: "TPG", channels: 2, serial: SERIAL },
  MAXI: { name: "MaxiGauge", short: "Maxi", channels: 6, serial: SERIAL },
  MKS: { name: "PR4000B", short: "MKS", channels: 2, serial: { ...SERIAL, dataBits: 7, parity: "odd" } },
};
/** Every possible channel: "TPG1", "TPG2", "MAXI1"... */
export const PRESSURE_CHANNELS = Object.entries(GAUGES).flatMap(([type, g]) =>
  Array.from({ length: g.channels }, (_, i) => ({ type, key: `${type}${i + 1}`, channel: i + 1, label: `${g.name} ch. ${i + 1}`, short: `${g.short} ${i + 1}` })));

/** Pfeiffer's factors for Pirani gauges (TPR 280, PCR 280 manuals), valid below 1 mbar. */
export const GASES = {
  N2: { label: "N2, air, O2, CO", factor: 1 },
  Ar: { label: "Argon", factor: 1.7 },
  He: { label: "Helium", factor: 0.8 },
  H2: { label: "Hydrogen", factor: 0.5 },
  Ne: { label: "Neon", factor: 1.4 },
  Kr: { label: "Krypton", factor: 2.4 },
  Xe: { label: "Xenon", factor: 3 },
  CO2: { label: "CO2", factor: 0.9 },
  H2O: { label: "Water vapor", factor: 0.5 },
  R12: { label: "Freon 12", factor: 0.7 },
};
export const GAS_LIMIT_MBAR = 1;

export function correctForGas(mbar, gas) {
  return mbar < GAS_LIMIT_MBAR ? mbar * GASES[gas].factor : mbar;
}

export function formatPressure(v) {
  if (v === undefined || Number.isNaN(v)) return "—";
  const a = Math.abs(v);
  return a >= 1 && a < 1e4 ? v.toPrecision(4) : v.toExponential(2);
}

const TORR = 1.333224; // mbar
const MAX_AGE_S = 2;
const REFRESH_S = 5; // how often units, gauge types and corrections are read again

class GaugeController {
  constructor(type, link, { pollMs = 200 } = {}) {
    this.type = type;
    this.link = link;
    this.pollMs = pollMs;
    // { key, label, sensor, pirani, already, mbar, status, t }
    this.channels = [];
  }

  async open() {
    await this.link.open();
    await this._start();
    await this._refresh();
    this.refreshed = mono();
    await this._poll();
    this.running = true;
    this.loop = this._run();
  }

  async close() {
    this.running = false;
    await this.link.close();
    await this.loop;
  }

  async _start() {}

  async _run() {
    while (this.running) {
      await sleep(this.pollMs);
      if (!this.running) return;
      try {
        if (mono() - this.refreshed > REFRESH_S) {
          await this._refresh();
          this.refreshed = mono();
        }
        await this._poll();
      } catch { /* values grow old and disappear; the next round tries again */ }
    }
  }

  _setChannels(list) {
    this.channels = list.map(({ n, ...c }) => {
      const { key, label } = PRESSURE_CHANNELS.find((p) => p.type === this.type && p.channel === n);
      const old = this.channels.find((o) => o.key === key);
      return { mbar: NaN, status: "", t: -Infinity, ...old, key, label, n, pirani: false, already: "", sensor: "", ...c };
    });
  }

  _set(ch, mbar, status) { Object.assign(ch, { mbar, status, t: mono() }); }

  /** Channels with their newest value; too old a value is NaN. */
  read() {
    return this.channels.map((c) => (mono() - c.t <= MAX_AGE_S ? { ...c } : { ...c, mbar: NaN, status: "No answer" }));
  }

  get ok() { return this.channels.some((c) => mono() - c.t <= MAX_AGE_S); }
}

const STATUS = ["", "Underrange", "Overrange", "Sensor error", "Sensor off", "No sensor", "Identification error"];

/** Pfeiffer / Balzers mnemonic protocol: command, ACK or NAK, ENQ, data. */
export class PfeifferGauge extends GaugeController {
  static UNITS = { 0: 1, 1: TORR, 2: 0.01, 3: TORR / 1000, 4: 1 }; // to mbar; 5 is volts
  static GAS_NAMES = ["", "Argon", "Hydrogen", "Helium", "Neon", "Krypton", "Xenon"];
  static REPLY_TIMEOUT_MS = 500;

  async _start() {
    await this.link.write([3]); // ETX: ends the stream sent after power-up
    await sleep(200);
  }

  /** Sends a read command. Resolves to the reply, or null if the controller refused it. */
  async _ask(cmd) {
    const { REPLY_TIMEOUT_MS } = PfeifferGauge;
    this.link.flush();
    await this.link.write([...cmd].map((c) => c.charCodeAt(0)).concat(13));
    let line;
    for (let i = 0; i < 4; i++) { // an echo or a streamed line may come first
      line = await this.link.readLine(REPLY_TIMEOUT_MS);
      if (!line || line.endsWith("\x06") || line.endsWith("\x15")) break;
    }
    if (!line) throw new Error("the controller did not answer");
    const refused = line.endsWith("\x15");
    if (!refused && !line.endsWith("\x06")) throw new Error("the controller's answer was not understood");
    await this.link.write([5]); // ENQ: asks for the data, or for the error after a refusal
    const data = (await this.link.readLine(REPLY_TIMEOUT_MS)).replace(/[^ -~]/g, "").trim();
    if (!data) throw new Error("the controller did not answer");
    return refused ? null : data;
  }

  /** What the controller already corrects by itself, per channel ("" for nothing). */
  async _corrections(ids) {
    if (this.type === "MAXI") {
      const out = [];
      for (const [i, id] of ids.entries()) {
        const f = /^(TPR|PCR)/i.test(id) ? parseNumber(await this._ask(`CA${i + 1}`) ?? "") : NaN;
        out.push(Number.isNaN(f) || f === 1 ? "" : `factor ${f}`);
      }
      return out;
    }
    const gas = (await this._ask("GAS") ?? "").split(",").map(Number);
    const cor = gas.includes(7) ? (await this._ask("COR") ?? "").split(",").map(parseNumber) : [];
    return ids.map((_, i) => (gas[i] === 7 ? (cor[i] === 1 ? "" : `factor ${cor[i]}`) : PfeifferGauge.GAS_NAMES[gas[i]] ?? ""));
  }

  async _refresh() {
    const ids = (await this._ask("TID") ?? "").split(",").map((s) => s.trim()).slice(0, GAUGES[this.type].channels);
    const unit = Number(await this._ask("UNI") ?? NaN);
    this.toMbar = PfeifferGauge.UNITS[unit] ?? NaN;
    const already = await this._corrections(ids);
    this._setChannels(ids.map((sensor, i) => ({ n: i + 1, sensor, already: already[i], pirani: /^(TPR|PCR)/i.test(sensor) }))
      .filter((c) => c.sensor && !/^no\s?sen/i.test(c.sensor)));
  }

  _take(ch, status, value) {
    const s = Number(status);
    const v = s === 0 ? parseNumber(value) * this.toMbar : NaN;
    this._set(ch, v, Number.isNaN(this.toMbar) ? "Set a pressure unit in the controller" : STATUS[s] ?? `Status ${status}`);
  }

  async _poll() {
    if (this.type === "TPG") {
      const r = (await this._ask("PRX") ?? "").split(",");
      for (const ch of this.channels) if (r.length >= 2 * ch.n) this._take(ch, r[2 * ch.n - 2], r[2 * ch.n - 1]);
      return;
    }
    for (const ch of this.channels) {
      const r = (await this._ask(`PR${ch.n}`) ?? "").split(",");
      if (r.length === 2) this._take(ch, ...r);
    }
  }
}

/**
 * MKS PR4000B-S (one channel) and PR4000B (two channels), told apart when connecting.
 * Commands and replies end with CR. The two models have nothing else in common:
 * - PR4000B-S: one-letter commands, replies in ASCII or in a "special binary format"
 * - PR4000B: commands like ?AV1, errors that start with "#"
 */
export class MksGauge extends GaugeController {
  static REPLY_TIMEOUT_MS = 500;
  // Unit codes to mbar. The other codes (flow, volts...) are not pressures.
  static UNITS = [0.001, 1, 1000, TORR / 1000, TORR, TORR * 1000, 0.01, 10, 98.0665, 0.980665, 68.94757, 0.01];

  async _ask(cmd) {
    this.link.flush();
    await this.link.write([...cmd].map((c) => c.charCodeAt(0)).concat(13));
    const line = await this.link.readLine(MksGauge.REPLY_TIMEOUT_MS);
    if (!line) throw new Error("the controller did not answer");
    return line;
  }

  async _start() {
    // Read sensor type: a digit from a PR4000B-S, a syntax error from a PR4000B
    this.single = /^\d$/.test(await this._ask("r"));
  }

  /** Number in the special binary format: a float cut in pieces of 6 bits, two bytes at a time. */
  static decodeFloat(text) {
    const c = [...text].map((x) => x.charCodeAt(0) & 0x3f);
    if (c.length !== 8) return NaN;
    const pair = (i) => [((c[i] & 3) << 6) | c[i + 1], (((c[i] >> 2) & 3) << 6) | c[i + 2]];
    return new DataView(Uint8Array.from([...pair(0), ...pair(4)]).buffer).getFloat32(0);
  }

  _number(text) {
    if (this.binary) return MksGauge.decodeFloat(text);
    return /^[+-]?\d+(\.\d*)?(E[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
  }

  async _refreshSingle() {
    const pressure = await this._ask("r") === "0";
    const unit = await this._ask("c"); // digits in ASCII, one character "@" + code in binary
    this.binary = !/^\d+$/.test(unit);
    const code = this.binary ? unit.charCodeAt(0) & 0x3f : Number(unit);
    if ((this.binary && unit.length !== 1) || !(this._number(await this._ask("b")) > 0)) { // range, as a check
      throw new Error("the controller's answer was not understood");
    }
    this._setChannels([{ n: 1, toMbar: pressure ? MksGauge.UNITS[code] ?? NaN : NaN }]);
  }

  async _pollSingle() {
    const [ch] = this.channels;
    if (Number.isNaN(ch.toMbar)) {
      this._set(ch, NaN, "Set SENSOR to PRES and a pressure unit in the controller");
      return;
    }
    // "!" is the only way to read the value. It also takes an ON/OFF state for the valve
    // output: read it first and give the same one back, so that nothing changes.
    const on = await this._ask("a");
    if (!/^[01]$/.test(on)) throw new Error("the controller's answer was not understood");
    const r = await this._ask(on === "1" ? "!b" : "!`"); // 0x60: send the value; 0x62: same, with ON
    const overflow = r.charCodeAt(0) & 0x10 && (await this._ask("'")).charCodeAt(0) & 0x03;
    const v = this._number(r.slice(1));
    if (overflow) this._set(ch, NaN, "Out of range");
    else if (!Number.isNaN(v)) this._set(ch, v * ch.toMbar, "");
  }

  async _refresh() {
    if (this.single) return this._refreshSingle();
    const list = [];
    for (const n of [1, 2]) {
      const m = /^[\d.+-]+\s*,\s*(\d+)$/.exec(await this._ask(`?RG${n}`)); // "1000.000,4": range, unit
      if (m) list.push({ n, toMbar: MksGauge.UNITS[Number(m[1])] ?? NaN });
    }
    if (!list.length) throw new Error("the controller's answer was not understood");
    this._setChannels(list);
  }

  async _poll() {
    if (this.single) return this._pollSingle();
    for (const ch of this.channels) {
      let r = await this._ask(`${this.prefix ?? "?"}AV${ch.n}`);
      if (r.startsWith("#E010") && this.prefix === undefined) { // both forms are documented
        this.prefix = "";
        r = await this._ask(`AV${ch.n}`);
      }
      if (Number.isNaN(ch.toMbar)) this._set(ch, NaN, "Not set to a pressure unit");
      else if (r.startsWith("#")) this._set(ch, NaN, r.startsWith("#E002") ? "Out of range" : `Error ${r}`);
      else this._set(ch, parseNumber(r) * ch.toMbar, "");
    }
  }
}

export const makeGauge = (type, link, opts) => new (type === "MKS" ? MksGauge : PfeifferGauge)(type, link, opts);
