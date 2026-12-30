// Live plot on a canvas: one panel per unit, stacked on a shared time axis.
// One file: color tells the curves of a panel apart. Several files: color is the file,
// and the second curve of a panel is dashed.

import { PRESSURE_CHANNELS, formatPressure } from "./gauges.js";

const M = { left: 62, right: 14, bottom: 40, gap: 34 };
const STRIP = 18; // height of the file legend and of the event strip
export const PANELS = [
  { title: "Voltage [V]", digits: 1, series: [
    { key: "Vdc_V", label: "Vdc", color: "--series-1" },
    { key: "RFpeak_V", label: "RFpeak", color: "--series-2" },
  ] },
  { title: "Power [W]", digits: 0, series: [
    { key: "P_fwd_W", label: "Forward", color: "--series-1" },
    { key: "P_refl_W", label: "Reflected", color: "--series-2" },
  ] },
  { title: "Matching [‰]", digits: 0, series: [
    { key: "CL_permil", label: "CL", color: "--series-1" },
    { key: "CT_permil", label: "CT", color: "--series-2" },
  ] },
  { title: "Magnet current [A]", digits: 3, series: [
    { key: "I0_A", label: "R0 demand", color: "--series-1" },
    { key: "I2_A", label: "R2 measured", color: "--series-2" },
  ] },
  { title: "Magnetic field [T]", digits: 4, series: [{ key: "B_T", label: "B", color: "--series-3" }] },
  // Color is the channel, dashes are the controller
  { title: "Pressure [mbar]", log: true, series: PRESSURE_CHANNELS.map(({ type, key, channel, short }) => ({
    key: `p_${key}_mbar`, label: short, color: channel <= 5 ? `--series-${channel}` : "--text",
    dash: { TPG: [], MAXI: [6, 4], MKS: [2, 3] }[type],
  })) },
];
const PRESSURES = PANELS.at(-1).series;
export const MAX_COMPARE = 4;
const DASH = [6, 4];
const COMPARE_DASHES = [[], DASH, [2, 3], [10, 3, 2, 3]];

function ticks(lo, hi, n) {
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw);
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const out = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) {
    out.push({ v: i * step, text: (i * step).toFixed(digits).replace(/^-(0(\.0+)?)$/, "$1") });
  }
  return out;
}

/** Ticks of a log axis; lo and hi are powers of ten. */
function logTicks(lo, hi, n) {
  const every = Math.max(1, Math.ceil((hi - lo) / n));
  const out = [];
  for (let e = Math.floor(lo); e <= hi; e++) {
    if (e % every) continue;
    for (const k of hi - lo < 1.5 ? [1, 2, 5] : [1]) {
      const v = Math.log10(k) + e;
      if (v >= lo && v <= hi) out.push({ v, text: `${k}e${e}` });
    }
  }
  return out;
}

/** A value to draw, NaN if there is none. A log axis has no place for zero or less. */
const valueOf = (row, key, log) => {
  const v = row?.[key] ?? NaN;
  return log && !(v > 0) ? NaN : v;
};

/** Text cut to a width in pixels. */
function fit(c, text, width) {
  if (c.measureText(text).width <= width) return text;
  let n = text.length;
  while (n > 0 && c.measureText(`${text.slice(0, n)}…`).width > width) n--;
  return n ? `${text.slice(0, n)}…` : "";
}

/** Row nearest to t, or null if t is outside the data. */
function nearest(rows, t) {
  if (t < rows[0].elapsed_s || t > rows[rows.length - 1].elapsed_s) return null;
  const i = lowerBound(rows, t);
  return i > 0 && t - rows[i - 1].elapsed_s < rows[i].elapsed_s - t ? rows[i - 1] : rows[i];
}

/** First index whose elapsed_s is >= t. */
function lowerBound(rows, t) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].elapsed_s < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class LivePlot {
  constructor(canvas, tooltip) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.main = { name: "", rows: [], events: [] };
    this.compare = []; // [{ name, rows }]
    this.shown = new Set(["Vdc_V", "RFpeak_V", "B_T", ...PRESSURES.map((s) => s.key)]);
    this.scanned = new WeakMap(); // rows -> pressure columns seen so far
    this.showEvents = true;
    this.view = null; // [t0, t1] when zoomed, null to follow the data
    this.hoverX = null;
    this.drag = null;
    this.queued = false;

    new ResizeObserver(() => this.redraw()).observe(canvas);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.redraw());

    const x = (e) => e.clientX - canvas.getBoundingClientRect().left;
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this.files().length) return;
      canvas.setPointerCapture(e.pointerId);
      this.drag = [x(e), x(e)];
    });
    canvas.addEventListener("pointermove", (e) => {
      this.hoverX = x(e);
      if (this.drag) this.drag[1] = x(e);
      this.redraw();
    });
    canvas.addEventListener("pointerup", () => {
      const d = this.drag;
      this.drag = null;
      if (d && Math.abs(d[1] - d[0]) > 6) this.view = d.map((p) => this.tAt(p)).sort((a, b) => a - b);
      this.redraw();
    });
    canvas.addEventListener("pointercancel", () => { this.drag = null; this.redraw(); });
    canvas.addEventListener("pointerleave", () => { this.hoverX = null; this.redraw(); });
    canvas.addEventListener("dblclick", () => this.resetView());
  }

  /** The files that have data, the current recording first. */
  files() {
    return [this.main, ...this.compare].filter((f) => f.rows.length);
  }

  setMain(main) {
    this.main = main;
    this.resetView();
  }

  setCompare(files) {
    this.compare = files;
    this.resetView();
  }

  /** Pressure columns that have data: the others are not offered. */
  pressures() {
    const all = new Set();
    for (const { rows } of this.files()) {
      let s = this.scanned.get(rows);
      if (!s) this.scanned.set(rows, s = { n: 0, keys: new Set() });
      for (; s.n < rows.length; s.n++) {
        for (const { key } of PRESSURES) if (rows[s.n][key] > 0) s.keys.add(key);
      }
      for (const k of s.keys) all.add(k);
    }
    return all;
  }

  panels() {
    const pressures = this.pressures();
    return PANELS
      .map((p) => ({ ...p, series: p.series.filter((s) => this.shown.has(s.key) && (!p.log || pressures.has(s.key))) }))
      .filter((p) => p.series.length);
  }

  resetView() {
    this.view = null;
    this.redraw();
  }

  redraw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.draw();
    });
  }

  range() {
    if (this.view && this.view[1] > this.view[0]) return this.view;
    const files = this.files();
    const starts = files.map((f) => f.rows[0].elapsed_s);
    if (this.showEvents && this.main.rows.length && this.main.events.length) starts.push(this.main.events[0].t);
    const a = files.length ? Math.min(...starts) : 0;
    const b = files.length ? Math.max(...files.map((f) => f.rows[f.rows.length - 1].elapsed_s)) : 0;
    return [a, Math.max(b, a + 10)];
  }

  tAt(px) {
    const [a, b] = this.range();
    const w = this.canvas.clientWidth - M.left - M.right;
    return a + Math.max(0, Math.min(1, (px - M.left) / w)) * (b - a);
  }

  draw() {
    const { canvas } = this;
    const files = this.files();
    const panels = this.panels();
    const comparing = this.compare.length > 0;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (W < 120 || H < 120) return;
    const dpr = devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const c = canvas.getContext("2d");
    c.scale(dpr, dpr);
    const css = getComputedStyle(canvas);
    const color = (n) => css.getPropertyValue(n).trim();
    const font = (px, weight = 400) => `${weight} ${px}px ${css.fontFamily}`;

    c.fillStyle = color("--surface");
    c.fillRect(0, 0, W, H);

    const [t0, t1] = this.range();
    const w = W - M.left - M.right;
    const X = (t) => M.left + ((t - t0) / (t1 - t0)) * w;
    const spans = files.map(({ rows }) => [
      Math.max(0, lowerBound(rows, t0) - 1),
      Math.min(rows.length, lowerBound(rows, t1) + 2),
    ]);
    const fileColor = (f) => color(`--series-${[this.main, ...this.compare].indexOf(f) + 1}`);
    const events = this.showEvents ? this.main.events.filter((e) => e.t >= t0 && e.t <= t1) : [];
    let top = 26;
    const plotTop = (this.plotTop = top + (comparing ? STRIP : 0) + (events.length ? STRIP : 0));
    if (comparing) this.fileLegend(c, files, fileColor, color, font, w);
    if (!panels.length) return;
    const h = (H - plotTop - M.bottom - M.gap * (panels.length - 1)) / panels.length;
    const xt = ticks(t0, t1, Math.max(3, w / 110));

    top = plotTop;
    for (const p of panels) {
      let lo = Infinity;
      let hi = -Infinity;
      files.forEach(({ rows }, n) => {
        for (let i = spans[n][0]; i < spans[n][1]; i++) {
          for (const s of p.series) {
            const v = valueOf(rows[i], s.key, p.log);
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
      });
      if (lo > hi) [lo, hi] = p.log ? [1e-3, 1] : [0, 1];
      if (p.log) {
        [lo, hi] = [Math.log10(lo), Math.log10(hi)];
        if (hi - lo < 0.5) [lo, hi] = [lo - 0.25, hi + 0.25];
      }
      const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.05 || 0.5;
      lo -= pad;
      hi += pad;
      const bottom = top + h; // fixed here: top moves on, and hover() uses Y later
      const Yaxis = (v) => bottom - ((v - lo) / (hi - lo)) * h;
      const Y = p.log ? (v) => Yaxis(Math.log10(v)) : Yaxis;

      c.lineWidth = 1;
      c.strokeStyle = color("--grid");
      c.fillStyle = color("--text-2");
      c.font = font(11);
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.beginPath();
      for (const k of (p.log ? logTicks : ticks)(lo, hi, Math.max(2, h / 48))) {
        const y = Math.round(Yaxis(k.v)) + 0.5;
        c.moveTo(M.left, y);
        c.lineTo(W - M.right, y);
        c.fillText(k.text, M.left - 8, y);
      }
      for (const k of xt) {
        const x = Math.round(X(k.v)) + 0.5;
        c.moveTo(x, top);
        c.lineTo(x, top + h);
      }
      c.stroke();

      // Panel title, then the legend
      c.textAlign = "left";
      c.textBaseline = "alphabetic";
      c.fillStyle = color("--text");
      c.font = font(12, 600);
      c.fillText(p.title, M.left, top - 9);
      const dash = (s) => (p.log ? (comparing ? COMPARE_DASHES[p.series.indexOf(s) % COMPARE_DASHES.length] : s.dash) : comparing && PANELS.some((q) => q.series[1]?.key === s.key) ? DASH : []);
      {
        let lx = M.left + c.measureText(p.title).width + 18;
        c.font = font(12);
        for (const s of p.series) {
          c.strokeStyle = comparing ? color("--text-2") : color(s.color);
          c.lineWidth = 2;
          c.setLineDash(dash(s));
          c.beginPath();
          c.moveTo(lx, top - 13);
          c.lineTo(lx + 16, top - 13);
          c.stroke();
          c.setLineDash([]);
          c.fillStyle = color("--text-2");
          c.fillText(s.label, lx + 21, top - 9);
          lx += 21 + c.measureText(s.label).width + 16;
        }
      }

      c.save();
      c.beginPath();
      c.rect(M.left, top, w, h);
      c.clip();
      c.lineWidth = 2;
      c.lineJoin = "round";
      files.forEach((f, n) => {
        for (const s of p.series) {
          c.setLineDash(dash(s));
          this.line(c, f.rows, s.key, comparing ? fileColor(f) : color(s.color), ...spans[n], X, Y, p.log);
        }
      });
      c.restore();
      p.Y = Y;
      top += h + M.gap;
    }

    c.fillStyle = color("--text-2");
    c.font = font(11);
    c.textAlign = "center";
    c.textBaseline = "top";
    for (const k of xt) c.fillText(k.text, X(k.v), H - M.bottom + 7);
    c.fillText("Time [s]", M.left + w / 2, H - 16);

    this.eventMarks(c, events, color, font, X, W, H);
    if (this.drag) {
      const [a, b] = [...this.drag].sort((p, q) => p - q);
      c.fillStyle = color("--select");
      c.fillRect(a, plotTop, b - a, H - plotTop - M.bottom);
    }
    this.hover(c, color, X, H, files, panels, comparing ? fileColor : null, events);
  }

  fileLegend(c, files, fileColor, color, font, w) {
    c.font = font(12);
    c.textAlign = "left";
    c.textBaseline = "alphabetic";
    const room = w / files.length;
    files.forEach((f, n) => {
      const x = M.left + n * room;
      c.fillStyle = fileColor(f);
      c.fillRect(x, 9, 14, 4);
      c.fillStyle = color("--text");
      c.fillText(fit(c, f.name, room - 34), x + 19, 15);
    });
  }

  /** A dashed line per event, with its text above the plot where there is room. */
  eventMarks(c, events, color, font, X, W, H) {
    if (!events.length) return;
    const y = this.plotTop - 26 - 4;
    c.font = font(11);
    c.textAlign = "left";
    c.textBaseline = "alphabetic";
    c.lineWidth = 1;
    events.forEach((e, i) => {
      const x = Math.round(X(e.t)) + 0.5;
      c.strokeStyle = c.fillStyle = color("--text-2");
      c.setLineDash([2, 3]);
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x, H - M.bottom);
      c.stroke();
      c.setLineDash([]);
      c.beginPath();
      c.moveTo(x - 4, y - 5);
      c.lineTo(x + 4, y - 5);
      c.lineTo(x, y);
      c.fill();
      const room = (i + 1 < events.length ? X(events[i + 1].t) - 6 : W - M.right) - x - 8;
      if (room > 40) c.fillText(fit(c, e.text, room), x + 7, y);
    });
  }

  /** Min/max per pixel column, so long recordings stay fast and keep their spikes. */
  line(c, rows, key, stroke, i0, i1, X, Y, log) {
    c.strokeStyle = c.fillStyle = stroke;
    c.beginPath();
    let pen = false;
    let col = null;
    const flush = () => {
      if (!col) return;
      const pts = col.n > 2 ? [col.first, col.min, col.max, col.last] : [col.first, col.last];
      for (const v of pts) {
        if (pen) c.lineTo(col.x, Y(v));
        else c.moveTo(col.x, Y(v));
        pen = true;
      }
      col = null;
    };
    const dots = [];
    for (let i = i0; i < i1; i++) {
      const v = valueOf(rows[i], key, log);
      if (Number.isNaN(v)) { // a gap in the data is a gap in the line
        flush();
        pen = false;
        continue;
      }
      const alone = Number.isNaN(valueOf(rows[i - 1], key, log)) && Number.isNaN(valueOf(rows[i + 1], key, log));
      const px = X(rows[i].elapsed_s);
      if (alone) dots.push([px, Y(v)]);
      if (col && Math.floor(px) === Math.floor(col.x)) {
        col.min = Math.min(col.min, v);
        col.max = Math.max(col.max, v);
        col.last = v;
        col.n++;
      } else {
        flush();
        col = { x: px, first: v, last: v, min: v, max: v, n: 1 };
      }
    }
    flush();
    c.stroke();
    for (const [x, y] of dots) {
      c.beginPath();
      c.arc(x, y, 2.5, 0, 7);
      c.fill();
    }
  }

  hover(c, color, X, H, files, panels, fileColor, events) {
    const { tooltip } = this;
    const W = this.canvas.clientWidth;
    tooltip.hidden = true;
    if (this.hoverX === null || this.drag || !files.length) return;
    if (this.hoverX < M.left || this.hoverX > W - M.right) return;
    const t = this.tAt(this.hoverX);

    c.strokeStyle = color("--text-2");
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(this.hoverX, this.plotTop);
    c.lineTo(this.hoverX, H - M.bottom);
    c.stroke();
    const lines = [`t = ${t.toFixed(2)} s`];
    for (const f of files) {
      const row = nearest(f.rows, t);
      if (!row) continue;
      if (fileColor) lines.push("", f.name);
      const x = X(row.elapsed_s);
      for (const p of panels) {
        for (const s of p.series) {
          const v = row[s.key] ?? NaN;
          lines.push(`${s.label}: ${Number.isNaN(v) ? "—" : p.log ? formatPressure(v) : v.toFixed(p.digits)}`);
          if (Number.isNaN(valueOf(row, s.key, p.log))) continue;
          c.beginPath();
          c.arc(x, p.Y(v), 4, 0, 7);
          c.fillStyle = fileColor ? fileColor(f) : color(s.color);
          c.strokeStyle = color("--surface");
          c.lineWidth = 2;
          c.fill();
          c.stroke();
        }
      }
    }
    const near = events.filter((e) => Math.abs(X(e.t) - this.hoverX) <= 6);
    if (near.length) lines.push("", ...near.map((e) => `${e.t.toFixed(2)} s: ${e.text}`));
    tooltip.textContent = lines.join("\n");
    tooltip.hidden = false;
    const flip = this.hoverX + tooltip.offsetWidth + 20 > W;
    tooltip.style.left = `${flip ? Math.max(4, this.hoverX - tooltip.offsetWidth - 12) : this.hoverX + 12}px`;
    tooltip.style.top = `${this.plotTop + 8}px`;
  }

  toBlob() {
    this.hoverX = null;
    this.draw();
    return new Promise((r) => this.canvas.toBlob(r, "image/png"));
  }
}
