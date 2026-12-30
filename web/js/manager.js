// Owns the devices: command queue, telemetry loop, RF match optimizer, recording state.
// Emits "telemetry", "status", "rfConnected", "magConnected", "recording", "matchMode",
// "autoPc", "warning", "history" as events with the payload in event.detail.

import { mono, sleep, after } from "./timers.js";
import { RFGenerator, CitoGenerator, B3TMagnet, BumpMagnet, decodeB3TStatus } from "./devices.js";

import { makeGauge, correctForGas, GASES, GAUGES, GAS_LIMIT_MBAR } from "./gauges.js";

const RF_ON_W = 5; // more forward power than this means that RF is on
const COMM_GRACE_S = 2;
const AUTO_MIN_STEP = 1;

const anyNumber = (...v) => v.some((x) => !Number.isNaN(x));

export class DeviceManager extends EventTarget {
  constructor({ pollS = 0.2, rfGapS = 0.2, magGapS = 0 } = {}) {
    super();
    Object.assign(this, { pollS, rfGapS, magGapS });
    this.queue = [];
    this.current = null;
    this.wake = () => {};
    this.running = false;

    this.rf = null;
    this.rfOn = false;
    this.rfOffAt = 0;
    this.b3t = null;
    this.bump = null;
    this.rfLastOk = this.magLastOk = -Infinity;
    this.cycleS = 0;
    this.lastR2 = NaN;
    this.lastSweep = NaN; // last rate the magnet accepted
    this.slowdownFailed = false;
    this.magStatus = null; // decoded status of the B3T supply, null if unknown
    this.magAlarms = new Set(); // alarms now active, each reported once
    this.badStatusSeen = false;

    this.gauges = new Map(); // connected pressure controllers by type
    this.gas = {}; // chosen gas per pressure channel

    this.settings = new Map(); // last command of each kind, for the start of a recording

    this.recording = false;
    this.t0 = 0;

    this.matchMode = "Manual";
    this.auto = { enabled: false, step: 20, interval: 0.4, last: -Infinity, abort: 0 };
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _status(text, level = "info") { this._emit("status", { text, level }); }

  /**
   * A status that belongs in the history of a recording. With a key ("rf.power"),
   * it is also remembered as the setting in force.
   */
  _event(text, level = "info", key = null) {
    this._status(text, level);
    if (key) this.settings.set(key, text);
    if (this.recording) this._history(text);
  }

  _history(text) {
    this._emit("history", {
      t: Date.now() / 1000 - this.t0,
      // ";" separates events in the CSV; plain ASCII opens cleanly in Excel
      text: text.replaceAll(" ‰", " permil").replaceAll(";", ","),
    });
  }

  _setRf(on) {
    if (!on) this.rfOffAt = Date.now() / 1000;
    if (this.rfOn === on) return;
    this.rfOn = on;
    this._emit("rfState", { on });
  }

  _forget(device) {
    for (const k of this.settings.keys()) if (k.startsWith(device)) this.settings.delete(k);
  }

  // ---------- commands ----------

  /**
   * Commands run in order, between telemetry cycles. RF OFF, Hold and Stop optimizer
   * do not wait for that: they go out at once and cancel what they contradict.
   */
  send(cmd) {
    switch (cmd.kind) {
      case "rf_off":
        this._cancel((c) => c.kind === "rf_on");
        this.auto.abort++;
        this._guard(cmd, async () => {
          if (!this.rf) return this._status("RF OFF not sent: RF generator not connected", "error");
          try {
            await this.rf.rfOff();
          } catch (e) {
            this._event(`RF OFF not confirmed: ${e.message}`, "error");
            this._emit("warning", { which: "rf", text: "RF OFF was not confirmed. RF may still be ON: switch it off on the generator." });
            return;
          }
          this._setRf(false);
          this._event("RF OFF sent", "info", "rf.on");
        });
        return;
      case "mag_activity":
        if (cmd.a !== 0) break;
        this._cancel((c) => c.kind === "mag_activity");
        this._repeatHoldAfterControl();
        this._guard(cmd, () => this._activity(cmd, { urgent: true }));
        return;
      case "auto_pc_stop":
        this._cancel((c) => c.kind === "auto_pc_start");
        this._setAuto(false);
        this._event("Auto(Computer) optimizer stopped");
        return;
      // Pressure gauges are only read, on their own ports: no need to queue
      case "connect_gauge": this._guard(cmd, () => this._connectGauge(cmd)); return;
      case "disconnect_gauge": this._guard(cmd, () => this._disconnectGauge(cmd.type)); return;
      case "set_gas":
        this.gas[cmd.key] = cmd.gas;
        this._noteGas(cmd.key, true);
        return;
      case "start_recording": this._setRecording(true); return;
      case "stop_recording": this._setRecording(false); return;
    }
    this.queue.push(cmd);
    this.wake();
  }

  /**
   * Hold overtakes a waiting control command (such as C3) and is then refused by a
   * magnet still in local mode. So it is also sent once more right after that command.
   */
  _repeatHoldAfterControl() {
    const isControl = (c) => c?.kind === "mag_control_state";
    const i = this.queue.findLastIndex(isControl);
    if (i >= 0 || isControl(this.current)) this.queue.splice(i + 1, 0, { kind: "mag_activity", a: 0 });
  }

  _cancel(match) {
    for (const c of [this.current, ...this.queue]) if (c && match(c)) c.cancelled = true;
  }

  async _guard(cmd, fn) {
    try {
      await fn();
    } catch (e) {
      this._status(`Command error (${cmd.kind}): ${e.message}`, "error");
    }
  }

  async _drain() {
    while (this.queue.length) {
      const cmd = (this.current = this.queue.shift());
      if (!cmd.cancelled) await this._guard(cmd, () => this._execute(cmd));
      this.current = null;
    }
  }

  _needRf() {
    if (!this.rf) throw new Error("RF generator not connected");
    return this.rf;
  }

  _needMatchbox() {
    if (!this._needRf().hasMatchbox) throw new Error("no matchbox control with this RF generator");
    return this.rf;
  }

  _needB3T() {
    if (!this.b3t) throw new Error("B3T magnet not connected");
    return this.b3t;
  }

  /** Reports what the magnet answered: it echoes accepted commands and starts refusals with "?". */
  _b3tReply(reply, text, key) {
    if (reply === null) return false;
    if (reply.startsWith("?")) this._event(`${text}: REFUSED by the magnet (${reply})`, "error");
    else if (reply === "") this._event(`${text}: sent, but the magnet did not answer`, "error");
    else {
      this._event(text, "info", key);
      return true;
    }
    return false;
  }

  async _activity(cmd, opts) {
    const reply = await this._needB3T().setActivity(cmd.a, opts);
    this._b3tReply(reply, `Magnet activity A${cmd.a} (${["Hold", "Go to setpoint", "Go to zero"][cmd.a]})`, "mag.activity");
  }

  async _execute(cmd) {
    const opts = { cancelled: () => cmd.cancelled === true };
    switch (cmd.kind) {
      case "connect_rf": return this._connectRf(cmd);
      case "disconnect_rf": return this._disconnectRf();
      case "connect_mag": return this._connectMag(cmd);
      case "disconnect_mag": return this._disconnectMag();

      case "rf_on":
        if (await this._needRf().rfOn(opts)) {
          this._setRf(true);
          this._event("RF ON sent", "info", "rf.on");
        }
        return;
      case "set_power":
        await this._needRf().setPowerW(cmd.power_w);
        this._event(`Power set: ${cmd.power_w} W`, "info", "rf.power");
        return;
      case "set_match_mode": return this._setMatchMode(cmd.mode);
      case "set_manual_ctcl":
        if (this.matchMode !== "Manual") {
          this._status("CL/CT write ignored (not in Manual mode)", "error");
          return;
        }
        await this._needMatchbox().setCtCl(cmd.ct, cmd.cl);
        this._event(`Manual CT/CL set: CT=${cmd.ct} ‰, CL=${cmd.cl} ‰`, "info", "rf.ctcl");
        return;

      case "auto_pc_start":
        this._needMatchbox();
        if (this.matchMode !== "Automatic (Computer)") {
          this._status("Auto(Computer) start ignored (mode not applied)", "error");
          return;
        }
        this._setAuto(true);
        this._event("Auto(Computer) optimizer enabled");
        return;
      case "auto_pc_params":
        this.auto.step = cmd.step;
        this.auto.interval = cmd.interval;
        this._event(`Auto(Computer) params: step=${cmd.step} ‰, interval=${cmd.interval.toFixed(2)}s`);
        return;

      case "set_timing":
        this.pollS = cmd.poll_s;
        this.rfGapS = cmd.rf_gap_s;
        this.magGapS = cmd.mag_gap_s;
        if (this.rf) this.rf.lane.gapS = this.rfGapS;
        if (this.b3t) this.b3t.lane.gapS = this.magGapS;
        this._status(`Timing set: poll=${this.pollS.toFixed(2)}s, RF gap=${this.rfGapS.toFixed(2)}s, magnet gap=${this.magGapS.toFixed(2)}s`);
        return;

      case "mag_control_state":
        return this._b3tReply(await this._needB3T().setControl(cmd.c), `Magnet control C${cmd.c}`, "mag.control");
      case "mag_activity": return this._activity(cmd, opts);
      case "mag_setpoint":
        return this._b3tReply(await this._needB3T().setSetpointA(cmd.i_set_A),
          `Magnet setpoint ${cmd.i_set_A.toFixed(3)} A`, "mag.setpoint");
      case "mag_sweeprate": {
        const s = Math.max(0, Math.min(cmd.s_Amin, B3TMagnet.maxSweepRate(this.lastR2)));
        const clamped = s !== cmd.s_Amin ? ` (clamped, requested ${cmd.s_Amin.toFixed(0)})` : "";
        if (this._b3tReply(await this._needB3T().setSweepRate(s),
          `Magnet sweep rate ${s.toFixed(0)} A/min${clamped}`, "mag.sweep")) this.lastSweep = s;
        return;
      }
      case "mag_polarity":
        if (![0, 1, 2, 4].includes(cmd.p)) throw new Error("Polarity must be P0/P1/P2/P4");
        return this._b3tReply(await this._needB3T().setPolarity(cmd.p), `Magnet polarity P${cmd.p}`, "mag.polarity");
      default: throw new Error("unknown command");
    }
  }

  // ---------- connections ----------

  async _connectRf({ mode = "RF", link, label, addr_mb }) {
    await this._disconnectRf(true);
    const cito = mode === "CITO";
    const rf = cito ? new CitoGenerator(link, { gapS: this.rfGapS })
      : new RFGenerator(link, { addrMb: addr_mb, gapS: this.rfGapS });
    link.onLost = () => this._lost("rf", rf);
    let name;
    try {
      name = await rf.open();
    } catch (e) {
      await rf.close().catch(() => {});
      this._emit("rfConnected", { ok: false });
      const hint = cito ? ". Check the cable, and that the baud rate and parity are those set in the generator." : "";
      this._status(`RF connect failed: ${e.message}${hint}`, "error");
      return;
    }
    this.rf = rf;
    this._emit("rfConnected", { ok: true });
    const mb = cito ? "" : ` (MB addr 0x${addr_mb.toString(16).padStart(2, "0")})`;
    this._event(`RF connected on ${label}${mb}`);
    this.settings.set("rf.generator", `RF generator: ${name}`);
  }

  async _disconnectRf(quiet = false) {
    const rf = this.rf;
    this.rf = null;
    this._setRf(false);
    this.rfLastOk = -Infinity;
    this._setAuto(false);
    if (rf) await rf.close();
    this._emit("rfConnected", { ok: false });
    this._forget("rf.");
    if (!quiet) this._event("RF disconnected");
  }

  async _connectMag({ mode, link, label }) {
    await this._disconnectMag(true);
    const b3t = mode === "B3T";
    const mag = b3t ? new B3TMagnet(link, { gapS: this.magGapS }) : new BumpMagnet(link);
    link.onLost = () => this._lost("mag", mag);
    try {
      await mag.open();
    } catch (e) {
      await mag.close().catch(() => {});
      this._emit("magConnected", { ok: false });
      this._status(`Magnet connect failed: ${e.message}`, "error");
      return;
    }
    if (b3t) {
      this.b3t = mag;
      // Known before the first command, because the sweep-rate limit depends on it.
      const r2 = await mag.readR2A();
      if (!Number.isNaN(r2)) this.lastR2 = r2;
    } else {
      this.bump = mag;
      this.bumpReported = false;
    }
    this._emit("magConnected", { ok: true, mode });
    this._event(`Magnet ${mode} connected on ${label}`);
  }

  async _disconnectMag(quiet = false) {
    const mag = this.b3t ?? this.bump;
    this.b3t = this.bump = null;
    this.magLastOk = -Infinity;
    if (mag) await mag.close();
    this._emit("magConnected", { ok: false });
    this.lastSweep = NaN;
    this.slowdownFailed = false;
    this.magStatus = null;
    this.magAlarms.clear();
    this.badStatusSeen = false;
    this._forget("mag.");
    if (!quiet) this._event("Magnet disconnected");
  }

  async _connectGauge({ type, link, label }) {
    const { name } = GAUGES[type];
    await this._disconnectGauge(type, true);
    const gauge = makeGauge(type, link);
    link.onLost = () => {
      if (this.gauges.get(type) !== gauge) return;
      this._disconnectGauge(type, true);
      this._event(`Pressure link lost: ${name}`, "error");
    };
    try {
      await gauge.open();
    } catch (e) {
      await gauge.close().catch(() => {});
      this._emit("gaugeConnected", { type, ok: false });
      this._status(`${name} connect failed: ${e.message}. Check the cable, the port and the serial settings.`, "error");
      return;
    }
    this.gauges.set(type, gauge);
    this._emit("gaugeConnected", { type, ok: true });
    const found = gauge.channels.map((c) => `ch. ${c.n}${c.sensor && ` ${c.sensor}`}`).join(", ");
    this._event(`${name} connected on ${label}: ${found || "no gauge detected"}`);
    for (const c of gauge.channels) this._noteGas(c.key, false);
  }

  async _disconnectGauge(type, quiet = false) {
    const gauge = this.gauges.get(type);
    this.gauges.delete(type);
    if (gauge) await gauge.close();
    this._emit("gaugeConnected", { type, ok: false });
    this._forget(`gas.${type}`);
    if (!quiet) this._event(`${GAUGES[type].name} disconnected`);
  }

  _channel(key) {
    for (const g of this.gauges.values()) for (const c of g.channels) if (c.key === key) return c;
    return null;
  }

  /** Remembers, and if asked reports, how a Pirani channel is converted. */
  _noteGas(key, report) {
    const c = this._channel(key);
    if (!c?.pirani) return;
    const { label, factor } = GASES[this.gas[key] ?? "N2"];
    let text = `${c.label} gas: ${label}`;
    if (c.already) text += `, not converted here because the controller already corrects (${c.already})`;
    else if (factor !== 1) text += ` (x${factor} below ${GAS_LIMIT_MBAR} mbar)`;
    if (report) this._event(text, "info", `gas.${key}`);
    else if (factor !== 1 || c.already) this.settings.set(`gas.${key}`, text);
  }

  /** Puts the pressures in a telemetry row and returns the details for the display. */
  _readPressures(row) {
    const out = [];
    for (const gauge of this.gauges.values()) {
      for (const c of gauge.read()) {
        const gas = c.pirani && !c.already ? this.gas[c.key] ?? "N2" : "N2";
        const mbar = correctForGas(c.mbar, gas);
        row[`p_${c.key}_mbar`] = mbar;
        row[`p_${c.key}_indicated_mbar`] = c.mbar;
        out.push({ ...c, indicated: c.mbar, mbar });
      }
    }
    return out;
  }

  _lost(which, device) {
    if (which === "rf" && this.rf === device) {
      this._disconnectRf(true);
      this._emit("warning", { which, text: "RF generator link lost. RF may still be ON: check the generator." });
      this._event("RF generator link lost", "error");
    } else if (which === "mag" && (this.b3t === device || this.bump === device)) {
      const b3t = this.b3t === device;
      this._disconnectMag(true);
      this._emit("warning", {
        which,
        text: b3t
          ? "Magnet link lost. A running sweep continues: check the power supply."
          : "BUMP probe link lost.",
      });
      this._event("Magnet link lost", "error");
    }
  }

  // ---------- recording ----------

  _setRecording(on) {
    if (this.recording === on) return;
    this.recording = on;
    if (on) this.t0 = Date.now() / 1000;
    this._emit("recording", { on });
    this._status(on ? "Recording started" : "Recording stopped");
    if (on && this.settings.size) this._history(`Set before start: ${[...this.settings.values()].join(" | ")}`);
  }

  // ---------- RF matching ----------

  _setAuto(on) {
    this.auto.enabled = on;
    if (!on) this.auto.abort++;
    this._emit("autoPc", { on });
  }

  async _setMatchMode(mode) {
    const rf = this._needMatchbox();
    if (mode === "Automatic") {
      this._setAuto(false);
      await rf.setMatchboxMode(2);
      this._event("Match mode set: Automatic (matchbox controls CL/CT)", "info", "rf.match");
    } else {
      this._setAuto(false);
      await rf.setMatchboxMode(1);
      if (mode === "Automatic (Computer)") {
        this._setAuto(true);
        this._event("Match mode set: Automatic (Computer), optimizer running", "info", "rf.match");
      } else {
        this._event("Match mode set: Manual (computer/user controls CL/CT)", "info", "rf.match");
      }
    }
    this.matchMode = mode;
    this._emit("matchMode", { mode });
  }

  /** One coordinate search on CT then CL, minimizing reflected power. */
  async _autotuneStep() {
    const { rf, auto } = this;
    if (!auto.enabled || !rf || mono() - auto.last < auto.interval) return;
    auto.last = mono();
    const token = auto.abort;
    // Stops early on RF OFF, Stop optimizer, disconnect or any waiting command.
    const stop = () => auto.abort !== token || this.rf !== rf || this.queue.length > 0;

    const pr0 = await rf.readReflectedW();
    if (!(pr0 > 0)) return; // no reading, already matched, or RF off
    const ct0 = await rf.readCtPermil();
    const cl0 = await rf.readClPermil();
    if (Number.isNaN(ct0) || Number.isNaN(cl0) || stop()) return;

    const step = auto.step;
    const clamp = (v) => Math.max(0, Math.min(v, 1000));
    let best = { pr: pr0, ct: ct0, cl: cl0 };
    let at = best;

    for (const axis of ["ct", "cl"]) {
      const base = best;
      for (const d of [step, -step]) {
        if (stop()) break;
        const p = { ct: base.ct, cl: base.cl };
        p[axis] = clamp(p[axis] + d);
        await rf.setCtCl(p.ct, p.cl);
        at = p;
        await sleep(100); // let the matchbox settle before measuring
        if (stop()) break; // RF may have gone off: this reading would mislead
        const pr = await rf.readReflectedW();
        if (!stop() && pr < best.pr) best = { pr, ...p };
      }
    }
    // Always finish on the best point, not on the last one tried.
    if (this.rf === rf && (at.ct !== best.ct || at.cl !== best.cl)) await rf.setCtCl(best.ct, best.cl);
    if (!stop() && best.pr >= pr0) auto.step = Math.max(AUTO_MIN_STEP, Math.floor(step / 2));
  }

  // ---------- magnet sweep-rate limit ----------

  /**
   * Slows a running sweep down when it goes above 10 A, or would before the next check.
   * It never speeds the sweep up again. The rate is read back from the power supply,
   * so a rate set on the front panel counts too.
   */
  async _limitSweep(b3t, r2) {
    const { MAX_SWEEP, MAX_SWEEP_HIGH, HIGH_CURRENT_A } = B3TMagnet;
    if (!(Math.abs(r2) + (MAX_SWEEP / 60) * this.cycleS > HIGH_CURRENT_A)) {
      this.slowdownFailed = false;
      return;
    }
    const read = await b3t.readSweepRate();
    const rate = Number.isNaN(read) ? this.lastSweep : read;
    if (rate <= MAX_SWEEP_HIGH) {
      this.slowdownFailed = false;
      return;
    }
    if (this.slowdownFailed) return; // already reported
    const reply = Number.isNaN(rate) ? "" : await b3t.setSweepRate(MAX_SWEEP_HIGH);
    if (reply && !reply.startsWith("?")) {
      this.lastSweep = MAX_SWEEP_HIGH;
      this._event(`Magnet sweep rate ${MAX_SWEEP_HIGH} A/min (slowed automatically near ${HIGH_CURRENT_A} A, was ${rate.toFixed(0)})`, "info", "mag.sweep");
      return;
    }
    this.slowdownFailed = true;
    const why = Number.isNaN(rate) ? "the sweep rate could not be read"
      : reply ? `the magnet refused (${reply}). Is it in local mode?` : "the magnet did not answer";
    const text = `Could not limit the sweep to ${MAX_SWEEP_HIGH} A/min near ${HIGH_CURRENT_A} A: ${why}`;
    this._event(text, "error");
    this._emit("warning", { which: "mag", text: `${text} Check the power supply.` });
  }

  // ---------- magnet status ----------

  /** Reads the status and reports each alarm once, when it appears. */
  async _checkStatus(b3t) {
    const reply = await b3t.readStatus();
    const s = decodeB3TStatus(reply);
    if (this.b3t !== b3t) return;
    this.magStatus = s;
    if (!s) {
      if (reply && !this.badStatusSeen) {
        this.badStatusSeen = true;
        this._status(`Magnet status not understood: "${reply}"`, "error");
      }
      return;
    }
    const active = new Set(s.system.filter((x) => x !== "Warming up"));
    if (s.heaterFault) active.add("Switch heater fault");
    const before = this.magAlarms;
    this.magAlarms = active;
    for (const alarm of active) {
      if (before.has(alarm)) continue;
      let text = `MAGNET ALARM: ${alarm}`;
      if (alarm === "Quenched") {
        const trip = await b3t.readTripA();
        text = `MAGNET QUENCH detected${Number.isNaN(trip) ? "" : ` (trip current ${trip.toFixed(3)} A)`}`;
      }
      this._event(text, "error");
      this._emit("warning", {
        which: "mag",
        text: alarm === "Quenched"
          ? `${text}. The power supply takes the current to zero by itself. Check the magnet before using it again.`
          : `${text}. Check the power supply.`,
      });
    }
    for (const alarm of before) if (!active.has(alarm)) this._event(`Magnet alarm cleared: ${alarm}`);
  }

  // ---------- main loop ----------

  async run() {
    this.running = true;
    let last = mono();
    while (this.running) {
      await this._drain();
      await this._guard({ kind: "optimizer" }, () => this._autotuneStep());

      // Wait for the next cycle, waking up for commands.
      for (let left; (left = this.pollS - (mono() - last)) > 0 && this.running;) {
        await new Promise((resolve) => {
          const cancel = after(left * 1000, resolve);
          this.wake = () => { cancel(); resolve(); };
          if (this.queue.length) this.wake();
        });
        this.wake = () => {};
        await this._drain();
      }
      const now = mono();
      this.cycleS = now - last;
      last = now;
      await this._telemetry();
    }
  }

  async stop() {
    this.running = false;
    this.wake();
  }

  async _telemetry() {
    const tEpoch = Date.now() / 1000;
    const recording = this.recording;
    const t = {
      t_epoch: tEpoch,
      elapsed_s: recording ? tEpoch - this.t0 : 0,
      Vdc_V: NaN, RFpeak_V: NaN, CL_permil: NaN, CT_permil: NaN, P_fwd_W: NaN, P_refl_W: NaN,
      I0_A: NaN, I2_A: NaN, B_T: NaN,
    };

    const { rf, b3t, bump } = this;
    if (rf) {
      try {
        await rf.readInto(t);
      } catch { /* shown by the communication light */ }
      if (this.rf === rf && anyNumber(t.Vdc_V, t.RFpeak_V, t.CL_permil, t.CT_permil, t.P_fwd_W, t.P_refl_W)) {
        this.rfLastOk = mono();
        // Also when it was switched on elsewhere. A reading from before RF OFF does not count.
        if (t.P_fwd_W > RF_ON_W && tEpoch > this.rfOffAt) this._setRf(true);
      }
    }
    if (b3t) {
      try {
        t.I0_A = await b3t.readR0A();
        t.I2_A = await b3t.readR2A();
        await this._limitSweep(b3t, Number.isNaN(t.I2_A) ? t.I0_A : t.I2_A);
        await this._checkStatus(b3t);
      } catch { /* shown by the communication light */ }
      if (!Number.isNaN(t.I2_A)) this.lastR2 = t.I2_A;
      t.B_T = t.I0_A * B3TMagnet.B_PER_AMP_T;
      if (this.b3t === b3t && anyNumber(t.I0_A, t.I2_A)) this.magLastOk = mono();
    } else if (bump) {
      t.B_T = bump.readB();
      if (!Number.isNaN(t.B_T)) this.magLastOk = mono();
      const problem = bump.problem();
      if (problem && !this.bumpReported) {
        this.bumpReported = true;
        this._status(`${problem} Disconnect, then use "Upload sketch".`, "error");
      }
    }

    const pressures = this._readPressures(t);

    // Long command gaps make long cycles; do not call that a lost link.
    const grace = Math.max(COMM_GRACE_S, 2 * this.cycleS);
    const now = mono();
    this._emit("telemetry", {
      row: t,
      cycleS: this.cycleS,
      magStatus: this.magStatus,
      pressures,
      gaugeOk: Object.fromEntries([...this.gauges].map(([type, g]) => [type, g.ok])),
      // A recording started or restarted during this cycle must not get its data.
      recorded: recording && this.recording && t.t_epoch >= this.t0,
      rfOk: now - this.rfLastOk <= grace,
      magOk: now - this.magLastOk <= grace,
    });
  }
}
