// Owns the devices: command queue, telemetry loop, RF match optimizer, recording state.
// Emits "telemetry", "status", "rfConnected", "magConnected", "recording", "matchMode",
// "autoPc", "linkLost" as events with the payload in event.detail.

import { mono, sleep, after } from "./timers.js";
import { RFGenerator, LampMagnet, BumpMagnet } from "./devices.js";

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
    this.lamp = null;
    this.bump = null;
    this.rfLastOk = this.magLastOk = -Infinity;
    this.cycleS = 0;
    this.lastR2 = NaN;

    this.recording = false;
    this.t0 = 0;

    this.matchMode = "Manual";
    this.auto = { enabled: false, step: 20, interval: 0.4, last: -Infinity, abort: 0 };
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _status(text, level = "info") { this._emit("status", { text, level }); }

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
          await this.rf.rfOff();
          this._status("RF OFF sent");
        });
        return;
      case "mag_activity":
        if (cmd.a !== 0) break;
        this._cancel((c) => c.kind === "mag_activity");
        this._guard(cmd, () => this._activity(cmd, { urgent: true }));
        return;
      case "auto_pc_stop":
        this._cancel((c) => c.kind === "auto_pc_start");
        this._setAuto(false);
        this._status("Auto(Computer) optimizer stopped");
        return;
      case "start_recording": this._setRecording(true); return;
      case "stop_recording": this._setRecording(false); return;
    }
    this.queue.push(cmd);
    this.wake();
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

  _needLamp() {
    if (!this.lamp) throw new Error("LAMP magnet not connected");
    return this.lamp;
  }

  /** Reports what the magnet answered: it echoes accepted commands and starts refusals with "?". */
  _lampReply(reply, text) {
    if (reply === null) return;
    if (reply.startsWith("?")) this._status(`${text}: REFUSED by the magnet (${reply})`, "error");
    else if (reply === "") this._status(`${text}: sent, but the magnet did not answer`, "error");
    else this._status(text);
  }

  async _activity(cmd, opts) {
    const reply = await this._needLamp().setActivity(cmd.a, opts);
    this._lampReply(reply, `Magnet activity A${cmd.a}`);
  }

  async _execute(cmd) {
    const opts = { cancelled: () => cmd.cancelled === true };
    switch (cmd.kind) {
      case "connect_rf": return this._connectRf(cmd);
      case "disconnect_rf": return this._disconnectRf();
      case "connect_mag": return this._connectMag(cmd);
      case "disconnect_mag": return this._disconnectMag();

      case "rf_on":
        if (await this._needRf().rfOn(opts)) this._status("RF ON sent");
        return;
      case "set_power":
        await this._needRf().setPowerW(cmd.power_w);
        this._status(`Power set: ${cmd.power_w} W`);
        return;
      case "set_match_mode": return this._setMatchMode(cmd.mode);
      case "set_manual_ctcl":
        if (this.matchMode !== "Manual") {
          this._status("CL/CT write ignored (not in Manual mode)", "error");
          return;
        }
        await this._needRf().setCtCl(cmd.ct, cmd.cl);
        this._status(`Manual CT/CL set: CT=${cmd.ct} ‰, CL=${cmd.cl} ‰`);
        return;

      case "auto_pc_start":
        if (this.matchMode !== "Automatic (Computer)") {
          this._status("Auto(Computer) start ignored (mode not applied)", "error");
          return;
        }
        this._setAuto(true);
        this._status("Auto(Computer) optimizer enabled");
        return;
      case "auto_pc_params":
        this.auto.step = cmd.step;
        this.auto.interval = cmd.interval;
        this._status(`Auto(Computer) params: step=${cmd.step} ‰, interval=${cmd.interval.toFixed(2)}s`);
        return;

      case "set_timing":
        this.pollS = cmd.poll_s;
        this.rfGapS = cmd.rf_gap_s;
        this.magGapS = cmd.mag_gap_s;
        if (this.rf) this.rf.lane.gapS = this.rfGapS;
        if (this.lamp) this.lamp.lane.gapS = this.magGapS;
        this._status(`Timing set: poll=${this.pollS.toFixed(2)}s, RF gap=${this.rfGapS.toFixed(2)}s, magnet gap=${this.magGapS.toFixed(2)}s`);
        return;

      case "mag_control_state":
        return this._lampReply(await this._needLamp().setControl(cmd.c), `Magnet control C${cmd.c}`);
      case "mag_activity": return this._activity(cmd, opts);
      case "mag_setpoint":
        return this._lampReply(await this._needLamp().setSetpointA(cmd.i_set_A),
          `Magnet setpoint ${cmd.i_set_A.toFixed(3)} A`);
      case "mag_sweeprate": {
        const s = Math.max(0, Math.min(cmd.s_Amin, LampMagnet.maxSweepRate(this.lastR2)));
        const clamped = s !== cmd.s_Amin ? ` (clamped, requested ${cmd.s_Amin.toFixed(0)})` : "";
        return this._lampReply(await this._needLamp().setSweepRate(s),
          `Magnet sweep rate ${s.toFixed(0)} A/min${clamped}`);
      }
      case "mag_polarity":
        if (![0, 1, 2, 4].includes(cmd.p)) throw new Error("Polarity must be P0/P1/P2/P4");
        return this._lampReply(await this._needLamp().setPolarity(cmd.p), `Magnet polarity P${cmd.p}`);
      default: throw new Error("unknown command");
    }
  }

  // ---------- connections ----------

  async _connectRf({ link, label, addr_mb }) {
    await this._disconnectRf(true);
    const rf = new RFGenerator(link, { addrMb: addr_mb, gapS: this.rfGapS });
    link.onLost = () => this._lost("rf", rf);
    try {
      await rf.open();
    } catch (e) {
      await rf.close().catch(() => {});
      this._emit("rfConnected", { ok: false });
      this._status(`RF connect failed: ${e.message}`, "error");
      return;
    }
    this.rf = rf;
    this._emit("rfConnected", { ok: true });
    this._status(`RF connected on ${label} (MB addr 0x${addr_mb.toString(16).padStart(2, "0")})`);
  }

  async _disconnectRf(quiet = false) {
    const rf = this.rf;
    this.rf = null;
    this.rfLastOk = -Infinity;
    this._setAuto(false);
    if (rf) await rf.close();
    this._emit("rfConnected", { ok: false });
    if (!quiet) this._status("RF disconnected");
  }

  async _connectMag({ mode, link, label }) {
    await this._disconnectMag(true);
    const lamp = mode === "LAMP";
    const mag = lamp ? new LampMagnet(link, { gapS: this.magGapS }) : new BumpMagnet(link);
    link.onLost = () => this._lost("mag", mag);
    try {
      await mag.open();
    } catch (e) {
      await mag.close().catch(() => {});
      this._emit("magConnected", { ok: false });
      this._status(`Magnet connect failed: ${e.message}`, "error");
      return;
    }
    if (lamp) {
      this.lamp = mag;
      // Known before the first command, because the sweep-rate limit depends on it.
      const r2 = await mag.readR2A();
      if (!Number.isNaN(r2)) this.lastR2 = r2;
    } else {
      this.bump = mag;
    }
    this._emit("magConnected", { ok: true, mode });
    this._status(`Magnet ${mode} connected on ${label}`);
  }

  async _disconnectMag(quiet = false) {
    const mag = this.lamp ?? this.bump;
    this.lamp = this.bump = null;
    this.magLastOk = -Infinity;
    if (mag) await mag.close();
    this._emit("magConnected", { ok: false });
    if (!quiet) this._status("Magnet disconnected");
  }

  _lost(which, device) {
    if (which === "rf" && this.rf === device) {
      this._disconnectRf(true);
      this._emit("linkLost", { which, text: "RF generator link lost. RF may still be ON: check the generator." });
      this._status("RF generator link lost", "error");
    } else if (which === "mag" && (this.lamp === device || this.bump === device)) {
      const lamp = this.lamp === device;
      this._disconnectMag(true);
      this._emit("linkLost", {
        which,
        text: lamp
          ? "Magnet link lost. A running sweep continues: check the power supply."
          : "BUMP probe link lost.",
      });
      this._status("Magnet link lost", "error");
    }
  }

  // ---------- recording ----------

  _setRecording(on) {
    if (this.recording === on) return;
    this.recording = on;
    if (on) this.t0 = Date.now() / 1000;
    this._emit("recording", { on });
    this._status(on ? "Recording started" : "Recording stopped");
  }

  // ---------- RF matching ----------

  _setAuto(on) {
    this.auto.enabled = on;
    if (!on) this.auto.abort++;
    this._emit("autoPc", { on });
  }

  async _setMatchMode(mode) {
    const rf = this._needRf();
    if (mode === "Automatic") {
      this._setAuto(false);
      await rf.setMatchboxMode(2);
      this._status("Match mode set: Automatic (matchbox controls CL/CT)");
    } else {
      this._setAuto(false);
      await rf.setMatchboxMode(1);
      if (mode === "Automatic (Computer)") {
        this._setAuto(true);
        this._status("Match mode set: Automatic (Computer), optimizer running");
      } else {
        this._status("Match mode set: Manual (computer/user controls CL/CT)");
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

    const { rf, lamp, bump } = this;
    if (rf) {
      try {
        t.Vdc_V = await rf.readVdcV();
        t.RFpeak_V = await rf.readRfPeakV();
        t.CL_permil = await rf.readClPermil();
        t.CT_permil = await rf.readCtPermil();
        t.P_fwd_W = await rf.readForwardW();
        t.P_refl_W = await rf.readReflectedW();
      } catch { /* shown by the communication light */ }
      if (this.rf === rf && anyNumber(t.Vdc_V, t.RFpeak_V, t.CL_permil, t.CT_permil, t.P_fwd_W, t.P_refl_W)) {
        this.rfLastOk = mono();
      }
    }
    if (lamp) {
      try {
        t.I0_A = await lamp.readR0A();
        t.I2_A = await lamp.readR2A();
      } catch { /* shown by the communication light */ }
      if (!Number.isNaN(t.I2_A)) this.lastR2 = t.I2_A;
      t.B_T = t.I0_A * LampMagnet.B_PER_AMP_T;
      if (this.lamp === lamp && anyNumber(t.I0_A, t.I2_A)) this.magLastOk = mono();
    } else if (bump) {
      t.B_T = bump.readB();
      if (!Number.isNaN(t.B_T)) this.magLastOk = mono();
    }

    // Long command gaps make long cycles; do not call that a lost link.
    const grace = Math.max(COMM_GRACE_S, 2 * this.cycleS);
    const now = mono();
    this._emit("telemetry", {
      row: t,
      cycleS: this.cycleS,
      // A recording started or restarted during this cycle must not get its data.
      recorded: recording && this.recording && t.t_epoch >= this.t0,
      rfOk: now - this.rfLastOk <= grace,
      magOk: now - this.magLastOk <= grace,
    });
  }
}
