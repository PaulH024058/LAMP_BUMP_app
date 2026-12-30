// Simulated instruments. They speak the real byte protocols, so the simulation mode
// and the tests go through the same device code as the hardware.

import { ByteLink } from "./links.js";
import { RFGenerator, CitoGenerator, crc16 } from "./devices.js";
import { after, mono } from "./timers.js";

class SimLink extends ByteLink {
  constructor() {
    super();
    this.log = []; // everything written, for the tests
    this.isOpen = false;
  }
  async open() { this.isOpen = true; }
  async close() { this.isOpen = false; }
  async write(bytes) {
    if (!this.isOpen) throw new Error("port closed");
    this.receive([...bytes]);
  }
  reply(bytes) { after(8, () => this.isOpen && this._push(bytes)); }
}

const noise = (a) => (Math.random() - 0.5) * 2 * a;

export class SimRF extends SimLink {
  constructor() {
    super();
    this.state = { on: false, power: 0, mode: 1, ct: 500, cl: 500 };
  }

  mismatch() {
    const { ct, cl } = this.state;
    return 0.02 + 0.98 * (1 - Math.exp(-((ct - 620) ** 2 + (cl - 380) ** 2) / (2 * 250 ** 2)));
  }

  receive(f) {
    this.log.push(f);
    const [addr, func, hi, lo, chk] = f;
    if ((addr ^ func ^ hi ^ lo) !== chk) return;
    const s = this.state;
    const data = (hi << 8) | lo;
    const fwd = s.on ? s.power : 0;
    const absorbed = fwd * (1 - this.mismatch());
    if (func === 0x4f) s.on = data === 1;
    else if (func === 0x41) s.power = data;
    else if (func === 0x4d) s.mode = data;
    else if (func === 0x45) s.ct = data;
    else if (func === 0x46) s.cl = data;
    else {
      if (s.mode === 2 && s.on) { // the matchbox tunes itself
        s.ct += Math.round((620 - s.ct) / 8);
        s.cl += Math.round((380 - s.cl) / 8);
      }
      const v = {
        0xd1: fwd,
        0xd4: fwd * this.mismatch(),
        0xd2: absorbed > 0 ? 22 * Math.sqrt(absorbed) + noise(1.5) : 0,
        0xd9: absorbed > 0 ? 48 * Math.sqrt(absorbed) + noise(3) : 0,
        0xd5: s.ct,
        0xd6: s.cl,
      }[func];
      if (v !== undefined) this.reply(RFGenerator.frame(addr, func, Math.max(0, Math.round(v))));
      return;
    }
    this.reply(f);
  }
}

export class SimCito extends SimLink {
  constructor() {
    super();
    this.params = { 1001: 0, 1206: 0 };
  }

  receive(f) {
    this.log.push(f);
    if (crc16(f) !== 0 || f[0] !== CitoGenerator.ADDR) return; // as if not understood
    const param = (f[2] << 8) | f[3];
    const answer = (...body) => this.reply(CitoGenerator.frame([f[0], ...body]));
    if (f[1] === 0x42) {
      const value = f.slice(4, 8).reduce((n, b) => n * 256 + b, 0);
      if (!(param in this.params)) return answer(0xc2, 0x02);
      if (param === 1206 && value > CitoGenerator.MAX_W * 1000) return answer(0xc2, 0x03);
      this.params[param] = value;
      return this.reply(f);
    }
    if (param === 10) {
      const name = [..."Simulated cito"].map((c) => c.charCodeAt(0));
      return answer(0x41, name.length, ...name);
    }
    const fwd = this.params[1001] ? this.params[1206] : 0;
    const v = { 15: 600, 16: 60000, 8021: fwd, 8022: Math.round(fwd * 0.03), ...this.params }[param];
    if (v === undefined) return answer(0xc1, 0x02);
    return answer(0x41, 4, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }
}

/** Pfeiffer TPG 362, or MaxiGauge with maxi = true. */
export class SimPfeiffer extends SimLink {
  constructor(maxi = false) {
    super();
    const n = maxi ? 6 : 2;
    const fill = (first, rest) => Array.from({ length: n }, (_, i) => first[i] ?? rest);
    this.state = {
      ids: fill(maxi ? ["TPR", "PKR"] : ["TPR/PCR", "PKR"], maxi ? "noSen" : "noSe"),
      p: fill([8e-3, 3e-6], 0), status: fill([0, 0], 5), unit: 0, gas: fill([], 0), cor: fill([], 1),
    };
    this.maxi = maxi;
    this.data = "";
    this.partial = "";
  }

  say(s) { this.reply([...s].map((c) => c.charCodeAt(0))); }

  receive(bytes) {
    for (const b of bytes) {
      if (b === 3) this.partial = "";
      else if (b === 5) this.say(`${this.data}\r\n`);
      else if (b !== 13) this.partial += String.fromCharCode(b);
      else {
        const cmd = this.partial;
        this.partial = "";
        this.log.push(cmd);
        const data = this.handle(cmd);
        this.data = data ?? "0001";
        this.say(data === undefined ? "\x15\r\n" : "\x06\r\n");
      }
    }
  }

  handle(cmd) {
    const { ids, p, status, unit, gas, cor } = this.state;
    const pr = (i) => `${status[i]},${(p[i] * (1 + noise(0.01))).toExponential(4).replace(/e([+-])(\d)$/, "E$10$2")}`;
    if (cmd === "TID") return ids.join(",");
    if (cmd === "UNI") return String(unit);
    const n = Number(cmd[2]) - 1;
    if (/^PR[1-6]$/.test(cmd) && n < p.length) return pr(n);
    if (this.maxi) return /^CA[1-6]$/.test(cmd) ? cor[n].toFixed(3) : undefined;
    return { PRX: () => p.map((_, i) => pr(i)).join(","), GAS: () => gas.join(","), COR: () => cor.map((c) => c.toFixed(2)).join(",") }[cmd]?.();
  }
}

/** MKS PR4000B-S. */
export class SimMks extends SimLink {
  constructor() {
    super();
    this.state = { sensor: 0, unit: 4, range: 1, v: 0.05, on: 0, overflow: false, binary: false };
    this.partial = "";
  }

  number(v) {
    if (!this.state.binary) return `${v < 0 ? "-" : "+"}${Math.abs(v).toFixed(5)}`;
    const b = new Uint8Array(new Float32Array([v]).buffer).reverse(); // most significant first
    const pair = (x, y) => [((y >> 6) << 2) | (x >> 6), x & 0x3f, y & 0x3f, 0];
    return String.fromCharCode(...[...pair(b[0], b[1]), ...pair(b[2], b[3])].map((x) => x | 0x40));
  }

  receive(bytes) {
    this.partial += String.fromCharCode(...bytes);
    const parts = this.partial.split("\r");
    this.partial = parts.pop();
    for (const cmd of parts) {
      this.log.push(cmd);
      const s = this.state;
      let text = { r: String(s.sensor), c: s.binary ? String.fromCharCode(0x40 | s.unit) : String(s.unit).padStart(3, "0"),
        b: this.number(s.range), a: String(s.on), "'": s.overflow ? "B" : "@" }[cmd] ?? "";
      if (cmd[0] === "!") {
        s.on = (cmd.charCodeAt(1) >> 1) & 1;
        text = String.fromCharCode(0x40 | (s.overflow ? 0x10 : 0) | (s.on ? 0x08 : 0)) + this.number(s.v + noise(0.0002));
      }
      this.reply([...`${text}\r`].map((c) => c.charCodeAt(0)));
    }
  }
}

/** MKS PR4000B with two channels. */
export class SimMks2 extends SimLink {
  constructor() {
    super();
    this.state = { unit: [4, 12], v: [0.05, 0] };
    this.partial = "";
  }

  receive(bytes) {
    this.partial += String.fromCharCode(...bytes);
    const parts = this.partial.split("\r");
    this.partial = parts.pop();
    for (const cmd of parts) {
      this.log.push(cmd);
      const m = /^\?(RG|AV)([12])$/.exec(cmd);
      const i = m ? Number(m[2]) - 1 : 0;
      const text = !m ? "#E010" : m[1] === "RG" ? `1.000,${this.state.unit[i]}` : String(this.state.v[i] === null ? "#E002" : (this.state.v[i] + noise(0.0002)).toFixed(5));
      this.reply([...`${text}\r`].map((c) => c.charCodeAt(0)));
    }
  }
}

export class SimB3T extends SimLink {
  constructor() {
    super();
    // As after power-up: local control, output clamped
    this.state = { control: 0, activity: 4, set: 0, rate: 5, i: 0, trip: 0, system: 0, heater: 8 };
    this.t = mono();
    this.partial = "";
  }

  quench() {
    this.advance();
    Object.assign(this.state, { system: 1, trip: this.state.i, i: 0, activity: 0 });
  }

  advance() {
    const now = mono();
    const s = this.state;
    const target = s.activity === 1 ? s.set : s.activity === 2 ? 0 : s.i;
    const max = (s.rate / 60) * (now - this.t);
    s.i += Math.max(-max, Math.min(max, target - s.i));
    this.t = now;
  }

  receive(bytes) {
    this.partial += String.fromCharCode(...bytes);
    const parts = this.partial.split("\r");
    this.partial = parts.pop();
    for (const cmd of parts) this.reply([...`${this.handle(cmd)}\r`].map((c) => c.charCodeAt(0)));
  }

  handle(cmd) {
    this.log.push(cmd);
    this.advance();
    const s = this.state;
    const arg = Number(cmd.slice(1));
    switch (cmd[0]) {
      case "V": return "IPS120-10  SIMULATED";
      case "R":
        if (arg === 6) return `R+${s.rate.toFixed(3)}`;
        if (arg === 17) return `R${s.trip >= 0 ? "+" : ""}${s.trip.toFixed(3)}`;
        {
          const v = s.i + (arg === 2 ? noise(0.004) : 0);
          return `R${v >= 0 ? "+" : ""}${v.toFixed(3)}`;
        }
      case "C": s.control = arg; return "C";
      case "X": {
        const target = s.activity === 1 ? s.set : s.activity === 2 ? 0 : s.i;
        return `X${s.system}0A${s.activity}C${s.control}H${s.heater}M0${s.i === target ? 0 : 1}P00`;
      }
    }
    if (s.control !== 1 && s.control !== 3) return `?${cmd}`; // local: refuses remote commands
    switch (cmd[0]) {
      case "A":
        if (s.activity === 4 && arg !== 0) return `?${cmd}`; // clamped: only Hold releases it
        if (arg === 0) s.system = 0; // Hold clears a quench
        s.activity = arg;
        return "A";
      case "I": s.set = arg; return "I";
      case "S": s.rate = arg; return "S";
      case "P": return "P";
    }
    return `?${cmd}`;
  }
}

export class SimBump extends SimLink {
  async open() {
    await super.open();
    const t0 = mono();
    const tick = () => {
      if (!this.isOpen) return;
      const v = 2.6 + 0.8 * Math.sin((mono() - t0) / 8) + noise(0.005);
      this._push([...`${v.toFixed(5)}\r\n`].map((c) => c.charCodeAt(0)));
      after(100, tick);
    };
    tick();
  }
}

export const simLink = (type) => new {
  TPG: SimPfeiffer, MAXI: SimPfeiffer.bind(null, true), MKS: SimMks,
  RF: SimRF, CITO: SimCito, B3T: SimB3T, BUMP: SimBump }[type]();
