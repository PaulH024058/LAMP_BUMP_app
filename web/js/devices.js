// Instrument protocols. Ported from main.py; see README for the calibration sources.

import { mono, sleep } from "./timers.js";

export const SERIAL_OPTIONS = {
  RF: { baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" },
  CITO: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "even", flowControl: "none" },
  B3T: { baudRate: 9600, dataBits: 8, stopBits: 2, parity: "none", flowControl: "none" },
  BUMP: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" },
};

/** Like Python float() for plain decimals: anything else, "" included, is NaN. */
export function parseNumber(s) {
  return /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(s) ? Number(s) : NaN;
}

const clampInt = (v, lo, hi) => Math.max(lo, Math.min(Math.trunc(v), hi));

/**
 * One command at a time per device, with a minimum gap between commands.
 * Urgent commands go ahead of any that are waiting.
 */
export class CommandLane {
  constructor(gapS = 0) {
    this.gapS = gapS;
    this.last = -Infinity;
    this.busy = false;
    this.queue = [];
  }

  /**
   * Runs fn alone. cancelled() is checked last thing before fn, after the gap:
   * if true, fn is skipped and the result is null.
   */
  async run(fn, { urgent = false, cancelled = () => false } = {}) {
    if (this.busy) {
      await new Promise((r) => (urgent ? this.queue.unshift(r) : this.queue.push(r)));
    }
    this.busy = true;
    try {
      await sleep((this.gapS - (mono() - this.last)) * 1000);
      if (cancelled()) return null;
      this.last = mono();
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next(); // lane stays busy, handed to the next one
      else this.busy = false;
    }
  }
}

/** 5-byte protocol: [ADDR][FUNC][DATA_HI][DATA_LO][XOR of the first four]. */
export class RFGenerator {
  hasMatchbox = true;
  static ADDR_GEN = 0x00;
  static REPLY_TIMEOUT_MS = 100;

  constructor(link, { addrMb = 0x01, gapS = 0.2 } = {}) {
    this.link = link;
    this.addrMb = addrMb;
    this.lane = new CommandLane(gapS);
  }

  static frame(addr, func, data) {
    const f = [addr & 0xff, func & 0xff, (data >> 8) & 0xff, data & 0xff];
    return [...f, f[0] ^ f[1] ^ f[2] ^ f[3]];
  }

  async open() {
    await this.link.open();
    return "13.56 MHz";
  }
  close() { return this.link.close(); }

  /** Fills in the RF columns of a telemetry row. */
  async readInto(row) {
    row.Vdc_V = await this.readVdcV();
    row.RFpeak_V = await this.readRfPeakV();
    row.CL_permil = await this.readClPermil();
    row.CT_permil = await this.readCtPermil();
    row.P_fwd_W = await this.readForwardW();
    row.P_refl_W = await this.readReflectedW();
  }

  _read(addr, func) {
    return this.lane.run(async () => {
      this.link.flush();
      await this.link.write(RFGenerator.frame(addr, func, 0));
      const r = await this.link.readBytes(5, RFGenerator.REPLY_TIMEOUT_MS);
      return r.length >= 4 ? (r[2] << 8) | r[3] : NaN;
    });
  }

  /** Resolves to false if the command was cancelled before being sent. */
  async _write(addr, func, data, opts) {
    const sent = await this.lane.run(async () => {
      this.link.flush();
      await this.link.write(RFGenerator.frame(addr, func, data));
      // Take in the reply, if one comes: left behind, it would pass for the next reading
      await this.link.readBytes(5, RFGenerator.REPLY_TIMEOUT_MS);
      return true;
    }, opts);
    return sent === true;
  }

  readForwardW() { return this._read(RFGenerator.ADDR_GEN, 0xd1); }
  readReflectedW() { return this._read(RFGenerator.ADDR_GEN, 0xd4); }
  readVdcV() { return this._read(RFGenerator.ADDR_GEN, 0xd2); }
  readRfPeakV() { return this._read(RFGenerator.ADDR_GEN, 0xd9); }
  readCtPermil() { return this._read(this.addrMb, 0xd5); }
  readClPermil() { return this._read(this.addrMb, 0xd6); }

  rfOn(opts) { return this._write(RFGenerator.ADDR_GEN, 0x4f, 1, opts); }
  rfOff() { return this._write(RFGenerator.ADDR_GEN, 0x4f, 0, { urgent: true }); }
  setPowerW(w) { return this._write(RFGenerator.ADDR_GEN, 0x41, clampInt(w, 0, 65535)); }
  setMatchboxMode(m) { return this._write(this.addrMb, 0x4d, m); }

  async setCtCl(ct, cl) {
    await this._write(this.addrMb, 0x45, clampInt(ct, 0, 1000));
    await sleep(250);
    await this._write(this.addrMb, 0x46, clampInt(cl, 0, 1000));
    await sleep(250);
  }
}

export function crc16(bytes) { // Modbus polynomial, but starting from 0
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc;
}

/**
 * Comet cito generator over RS-232, from its manual UM-cito-Air Cooled-A00 rev. 04 (A.7.11
 * and A.8). The unit of the power readings (mW) comes from the open-source InstrumentKit driver.
 * Read:  [0A][41][parameter, 2 bytes][00 01][CRC]        -> [0A][41][n][n bytes][CRC]
 * Write: [0A][42][parameter, 2 bytes][value, 4 bytes][CRC] -> the same bytes back
 * Refused: [0A][other function][reason][CRC]
 */
export class CitoGenerator {
  static ADDR = 0x0a;
  static MAX_W = 600;
  static REPLY_TIMEOUT_MS = 300;
  static PARAM = { NAME: 10, NOMINAL_W: 15, NOMINAL_KHZ: 16, RF: 1001, POWER_MW: 1206, FORWARD_MW: 8021, REFLECTED_MW: 8022 };
  static REASONS = {
    0x01: "unknown function", 0x02: "unknown parameter", 0x03: "value out of range",
    0x04: "device failure", 0x05: "device busy", 0x08: "memory error", 0x80: "device exception",
  };
  hasMatchbox = false;
  maxW = CitoGenerator.MAX_W;

  constructor(link, { gapS = 0 } = {}) {
    this.link = link;
    this.lane = new CommandLane(gapS);
  }

  static frame(body) {
    const crc = crc16(body);
    return [...body, crc & 0xff, crc >> 8];
  }

  /** Checks that a generator answers, and resolves to its name. */
  async open() {
    await this.link.open();
    await this._readNumber(CitoGenerator.PARAM.FORWARD_MW);
    let name = "";
    try {
      name = String.fromCharCode(...await this._read(CitoGenerator.PARAM.NAME)).replace(/[^ -~]/g, "").trim();
    } catch { /* only a label */ }
    let rating = "";
    try {
      const w = await this._readNumber(CitoGenerator.PARAM.NOMINAL_W);
      if (w > 0) this.maxW = Math.min(w, CitoGenerator.MAX_W);
      rating = `, ${w} W, ${await this._readNumber(CitoGenerator.PARAM.NOMINAL_KHZ) / 1000} MHz`;
    } catch { /* only a label */ }
    return `Comet cito${name && ` "${name}"`}${rating}`;
  }
  close() { return this.link.close(); }

  async readInto(row) {
    row.P_fwd_W = await this.readForwardW();
    row.P_refl_W = await this.readReflectedW();
  }

  /** Sends one request and resolves to the checked reply. replyLength(third byte) is the whole length. */
  async _exchange(body, replyLength) {
    const { ADDR, REPLY_TIMEOUT_MS, REASONS } = CitoGenerator;
    this.link.flush();
    await this.link.write(CitoGenerator.frame(body));
    const head = await this.link.readBytes(3, REPLY_TIMEOUT_MS);
    if (!head.length) throw new Error("the generator did not answer");
    const refused = head[1] !== body[1];
    const rest = head.length === 3 ? await this.link.readBytes((refused ? 5 : replyLength(head[2])) - 3, REPLY_TIMEOUT_MS) : [];
    const r = [...head, ...rest];
    // The CRC of a message followed by its own CRC is zero
    if (r.length < 5 || head[0] !== ADDR || crc16(r) !== 0) throw new Error("the generator's answer was not understood");
    if (refused) throw new Error(`the generator refused: ${REASONS[head[2]] ?? `reason ${head[2]}`}`);
    return r;
  }

  _read(param) {
    return this.lane.run(async () => {
      const r = await this._exchange([CitoGenerator.ADDR, 0x41, param >> 8, param & 0xff, 0, 1], (n) => n + 5);
      return r.slice(3, -2);
    });
  }

  async _readNumber(param) {
    return (await this._read(param)).reduce((n, b) => n * 256 + b, 0);
  }

  /** Resolves to false if the command was cancelled before being sent. Throws if not confirmed. */
  async _write(param, value, opts) {
    const body = [CitoGenerator.ADDR, 0x42, param >> 8, param & 0xff,
      (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    const sent = await this.lane.run(async () => {
      const r = await this._exchange(body, () => body.length + 2);
      if (body.some((b, i) => b !== r[i])) throw new Error("the generator confirmed something else");
      return true;
    }, opts);
    return sent === true;
  }

  async _watts(param) {
    try {
      return await this._readNumber(param) / 1000;
    } catch {
      return NaN;
    }
  }

  readForwardW() { return this._watts(CitoGenerator.PARAM.FORWARD_MW); }
  readReflectedW() { return this._watts(CitoGenerator.PARAM.REFLECTED_MW); }

  rfOn(opts) { return this._write(CitoGenerator.PARAM.RF, 1, opts); }
  async rfOff() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._write(CitoGenerator.PARAM.RF, 0, { urgent: true });
      } catch (e) {
        if (attempt === 3) throw e;
      }
    }
  }
  setPowerW(w) {
    if (!(w >= 0 && w <= this.maxW)) throw new Error(`Power must be from 0 to ${this.maxW} W`);
    return this._write(CitoGenerator.PARAM.POWER_MW, Math.round(w * 1000));
  }
}

/** Oxford IPS120-10, ASCII commands ended by CR. */
export class B3TMagnet {
  static B_PER_AMP_T = 0.032458; // B[T] = R0[A] * 0.032458
  static REPLY_TIMEOUT_MS = 200;

  constructor(link, { gapS = 0 } = {}) {
    this.link = link;
    this.lane = new CommandLane(gapS);
  }

  async open() {
    await this.link.open();
    await this.ask("V");
  }
  close() { return this.link.close(); }

  /** Reply text, "" if none came, null if cancelled before being sent. */
  ask(cmd, opts) {
    return this.lane.run(async () => {
      this.link.flush(); // a late reply must never be taken for this one
      await this.link.write([...cmd].map((c) => c.charCodeAt(0)).concat(13));
      return this.link.readLine(B3TMagnet.REPLY_TIMEOUT_MS);
    }, opts);
  }

  setControl(c) { return this.ask(`C${c}`); }
  setActivity(a, opts) { return this.ask(`A${a}`, opts); }
  setSetpointA(i) { return this.ask(`I${i.toFixed(3)}`); }
  setSweepRate(aPerMin) { return this.ask(`S${Math.round(aPerMin)}`); }
  setPolarity(p) { return this.ask(`P${p}`); }

  async readR0A() { return parseNumber((await this.ask("R0")).slice(1)); }
  async readR2A() { return parseNumber((await this.ask("R2")).slice(1)); }
  /** Sweep rate set in the power supply [A/min], also when set on its front panel. */
  async readSweepRate() { return parseNumber((await this.ask("R6")).slice(1)); }

  /** Current at the last quench or voltage limit [A]. */
  async readTripA() { return parseNumber((await this.ask("R17")).slice(1)); }
  /** Raw reply to "examine status". Read-only; see decodeB3TStatus. */
  readStatus() { return this.ask("X"); }

  static MAX_SWEEP = 25; // A/min
  static MAX_SWEEP_HIGH = 20; // A/min above HIGH_CURRENT_A
  static HIGH_CURRENT_A = 10;

  /** Sweep-rate limit [A/min] for the last measured current. */
  static maxSweepRate(r2A) {
    return Math.abs(r2A) > B3TMagnet.HIGH_CURRENT_A ? B3TMagnet.MAX_SWEEP_HIGH : B3TMagnet.MAX_SWEEP;
  }
}

const flags = (n, names) => Object.entries(names).filter(([bit]) => n & bit).map(([, name]) => name);

/**
 * Decodes "XmnAnCnHnMmnPmn" (IPS120-10 handbook, section 6.1), or returns null.
 * P is left out: the handbook says to ignore it on this model.
 */
export function decodeB3TStatus(reply) {
  const m = /^X(\d)(\d)A(\d)C(\d)H(\d)M(\d)(\d)P\d\d$/.exec(reply);
  if (!m) return null;
  const [sys, lim, a, c, h, mode, sweep] = m.slice(1).map(Number);
  return {
    quenched: (sys & 1) !== 0,
    system: flags(sys, { 1: "Quenched", 2: "Overheated", 4: "Warming up", 8: "Fault" }),
    limits: flags(lim, {
      1: "Positive voltage limit", 2: "Negative voltage limit",
      4: "Outside negative current limit", 8: "Outside positive current limit",
    }),
    clamped: a === 4,
    activity: { 0: "Hold", 1: "To setpoint", 2: "To zero", 4: "Clamped" }[a] ?? `Unknown (${a})`,
    remote: c === 1 || c === 3,
    control: ["Local & Locked", "Remote & Locked", "Local & Unlocked", "Remote & Unlocked"][c] ?? "Auto-run-down",
    heaterFault: h === 5,
    switchClosed: h === 0 || h === 2,
    heater: {
      0: "Off, magnet at zero", 1: "On", 2: "Off, magnet at field", 5: "Heater fault", 8: "No switch fitted",
    }[h] ?? `Unknown (${h})`,
    sweep: ["At rest", "Sweeping", "Sweep limiting", "Sweeping, limited by the supply"][sweep] ?? `Unknown (${sweep})`,
    profile: mode & 4 ? "slow" : "fast",
  };
}

/** Arduino streaming the A0 voltage, one ASCII line every 100 ms. */
export class BumpMagnet {
  static MAX_AGE_S = 1;

  constructor(link, { bootMs = 2000 } = {}) {
    this.link = link;
    this.bootMs = bootMs;
    this.latest = null;
    this.bootBytes = 0;
    this.other = ""; // last thing received that is not a voltage
  }

  static fieldFromVolts(v) {
    return ((v - 2.462) / 0.06365) * 0.0189 + 0.0037;
  }

  async open() {
    await this.link.open();
    await sleep(this.bootMs); // opening the port resets the Arduino
    this.bootBytes = this.link.rx.length;
    this.link.flush();
    this.running = true;
    this.openedAt = mono();
    this._listen();
  }

  async _listen() {
    await this.link.readLine(1000); // may be cut by the flush
    while (this.running) {
      const line = await this.link.readLine(1000);
      const v = parseNumber(line);
      if (v >= 0 && v <= 5.1) this.latest = { v, t: mono() };
      // Bytes without any line end are not the sketch's either
      else this.other = line || String.fromCharCode(...this.link.rx) || this.other;
    }
  }

  /** Why no voltage has ever arrived, or "" if one has or it is too early to tell. */
  problem() {
    if (this.latest || mono() - this.openedAt < 3) return "";
    if (this.other) {
      const shown = this.other.slice(0, 30).replace(/[^ -~]/g, "\u00b7");
      return `The Arduino sends something other than voltages ("${shown}"). It probably runs another sketch.`;
    }
    if (this.bootBytes) return "The Arduino sent something when it started, then nothing. It probably runs another sketch.";
    return "The port is open but nothing arrives. The sketch is not on the Arduino, or this is not the Arduino's port.";
  }

  async close() {
    this.running = false;
    await this.link.close();
  }

  /** Field from the newest line, or NaN if the stream has stopped. */
  readB() {
    const l = this.latest;
    return l && mono() - l.t <= BumpMagnet.MAX_AGE_S ? BumpMagnet.fieldFromVolts(l.v) : NaN;
  }
}
