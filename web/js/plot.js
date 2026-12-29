// Live plot on a canvas: voltages above, magnetic field below, one shared time axis.

const M = { left: 62, right: 14, top: 26, bottom: 40, gap: 34 };
const PANELS = [
  { title: "Vdc, RFpeak [V]", share: 0.6, digits: 1, series: [
    { key: "Vdc_V", label: "Vdc", color: "--series-1" },
    { key: "RFpeak_V", label: "RFpeak", color: "--series-2" },
  ] },
  { title: "B [T]", share: 0.4, digits: 4, series: [{ key: "B_T", label: "B", color: "--series-3" }] },
];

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
    this.rows = [];
    this.view = null; // [t0, t1] when zoomed, null to follow the data
    this.hoverX = null;
    this.drag = null;
    this.queued = false;

    new ResizeObserver(() => this.redraw()).observe(canvas);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => this.redraw());

    const x = (e) => e.clientX - canvas.getBoundingClientRect().left;
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this.rows.length) return;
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

  setRows(rows) {
    this.rows = rows;
    this.resetView();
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
    const { rows } = this;
    const a = rows.length ? rows[0].elapsed_s : 0;
    const b = rows.length ? rows[rows.length - 1].elapsed_s : 0;
    return [a, Math.max(b, a + 10)];
  }

  tAt(px) {
    const [a, b] = this.range();
    const w = this.canvas.clientWidth - M.left - M.right;
    return a + Math.max(0, Math.min(1, (px - M.left) / w)) * (b - a);
  }

  draw() {
    const { canvas, rows } = this;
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
    const i0 = Math.max(0, lowerBound(rows, t0) - 1);
    const i1 = Math.min(rows.length, lowerBound(rows, t1) + 2);
    const usable = H - M.top - M.bottom - M.gap;
    const xt = ticks(t0, t1, Math.max(3, w / 110));

    let top = M.top;
    for (const p of PANELS) {
      const h = usable * p.share;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = i0; i < i1; i++) {
        for (const s of p.series) {
          const v = rows[i][s.key];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (lo > hi) [lo, hi] = [0, 1];
      const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.05 || 0.5;
      lo -= pad;
      hi += pad;
      const Y = (v) => top + h - ((v - lo) / (hi - lo)) * h;

      c.lineWidth = 1;
      c.strokeStyle = color("--grid");
      c.fillStyle = color("--text-2");
      c.font = font(11);
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.beginPath();
      for (const k of ticks(lo, hi, Math.max(2, h / 48))) {
        const y = Math.round(Y(k.v)) + 0.5;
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
      if (p.series.length > 1) {
        let lx = M.left + c.measureText(p.title).width + 18;
        c.font = font(12);
        for (const s of p.series) {
          c.fillStyle = color(s.color);
          c.fillRect(lx, top - 14, 14, 3);
          c.fillStyle = color("--text-2");
          c.fillText(s.label, lx + 19, top - 9);
          lx += 19 + c.measureText(s.label).width + 16;
        }
      }

      c.save();
      c.beginPath();
      c.rect(M.left, top, w, h);
      c.clip();
      c.lineWidth = 2;
      c.lineJoin = "round";
      for (const s of p.series) this.line(c, s.key, color(s.color), i0, i1, X, Y);
      c.restore();
      p.box = { top, h, Y };
      top += h + M.gap;
    }

    c.fillStyle = color("--text-2");
    c.font = font(11);
    c.textAlign = "center";
    c.textBaseline = "top";
    for (const k of xt) c.fillText(k.text, X(k.v), H - M.bottom + 7);
    c.fillText("Time [s]", M.left + w / 2, H - 16);

    if (this.drag) {
      const [a, b] = [...this.drag].sort((p, q) => p - q);
      c.fillStyle = color("--select");
      c.fillRect(a, M.top, b - a, H - M.top - M.bottom);
    }
    this.hover(c, color, X, H);
  }

  /** Min/max per pixel column, so long recordings stay fast and keep their spikes. */
  line(c, key, stroke, i0, i1, X, Y) {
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
      const v = this.rows[i][key];
      if (Number.isNaN(v)) { // a gap in the data is a gap in the line
        flush();
        pen = false;
        continue;
      }
      const alone = Number.isNaN(this.rows[i - 1]?.[key] ?? NaN) && Number.isNaN(this.rows[i + 1]?.[key] ?? NaN);
      const px = X(this.rows[i].elapsed_s);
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

  hover(c, color, X, H) {
    const { rows, tooltip } = this;
    const W = this.canvas.clientWidth;
    tooltip.hidden = true;
    if (this.hoverX === null || this.drag || !rows.length) return;
    if (this.hoverX < M.left || this.hoverX > W - M.right) return;
    const t = this.tAt(this.hoverX);
    let i = Math.min(lowerBound(rows, t), rows.length - 1);
    if (i > 0 && t - rows[i - 1].elapsed_s < rows[i].elapsed_s - t) i--;
    const row = rows[i];
    const x = X(row.elapsed_s);
    if (x < M.left - 1 || x > W - M.right + 1) return;

    c.strokeStyle = color("--text-2");
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(x, M.top);
    c.lineTo(x, H - M.bottom);
    c.stroke();
    const lines = [`t = ${row.elapsed_s.toFixed(2)} s`];
    for (const p of PANELS) {
      for (const s of p.series) {
        const v = row[s.key];
        lines.push(`${s.label}: ${Number.isNaN(v) ? "—" : v.toFixed(p.digits)}`);
        if (Number.isNaN(v)) continue;
        c.beginPath();
        c.arc(x, p.box.Y(v), 4, 0, 7);
        c.fillStyle = color(s.color);
        c.strokeStyle = color("--surface");
        c.lineWidth = 2;
        c.fill();
        c.stroke();
      }
    }
    tooltip.textContent = lines.join("\n");
    tooltip.hidden = false;
    const flip = x + tooltip.offsetWidth + 20 > W;
    tooltip.style.left = `${flip ? x - tooltip.offsetWidth - 12 : x + 12}px`;
    tooltip.style.top = `${M.top + 8}px`;
  }

  toBlob() {
    this.hoverX = null;
    this.draw();
    return new Promise((r) => this.canvas.toBlob(r, "image/png"));
  }
}
