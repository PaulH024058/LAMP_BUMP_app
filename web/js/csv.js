// The desktop app's file format plus three text columns: event, sample and notes.
// Either app opens files from the other.

import { parseNumber } from "./devices.js";
import { PRESSURE_CHANNELS } from "./gauges.js";

export const COLUMNS = [
  "t_epoch", "elapsed_s",
  "Vdc_V", "RFpeak_V", "CL_permil", "CT_permil", "P_fwd_W", "P_refl_W",
  "I0_A", "I2_A", "B_T",
];
// Written only for the channels that were connected. "indicated" is what the controller
// showed, before the gas conversion.
const PRESSURE_COLUMNS = PRESSURE_CHANNELS.flatMap(({ key }) => [`p_${key}_mbar`, `p_${key}_indicated_mbar`]);
const TEXT_COLUMNS = ["event", "sample", "notes"];

const quote = (s) => (/[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
const oneLine = (s) => s.trim().split(/\s*[\r\n]+\s*/).join(" | ");

/**
 * Each event goes on the first row taken after it, as "12.34 s: RF ON sent", several
 * separated by "; ". Sample and notes are on the first row only.
 */
export function toCsv({ rows, events = [], sample = "", notes = "" }) {
  const present = new Set(rows.flatMap((r) => Object.keys(r)));
  const columns = [...COLUMNS, ...PRESSURE_COLUMNS.filter((c) => present.has(c))];
  const lines = [[...columns, ...TEXT_COLUMNS].join(",")];
  let e = 0;
  rows.forEach((r, i) => {
    const here = [];
    const last = i === rows.length - 1;
    while (e < events.length && (last || events[e].t <= r.elapsed_s)) {
      here.push(`${events[e].t.toFixed(2)} s: ${oneLine(events[e].text)}`);
      e++;
    }
    const cells = columns.map((c) => (Number.isNaN(r[c] ?? NaN) ? "nan" : String(r[c])));
    cells.push(quote(here.join("; ")), i ? "" : quote(oneLine(sample)), i ? "" : quote(oneLine(notes)));
    lines.push(cells.join(","));
  });
  return [...lines, ""].join("\r\n");
}

function split(line) {
  if (!line.includes('"')) return line.split(",");
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)]
    .map((m) => (m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2]));
}

export function fromCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error("The file is empty.");
  const header = split(lines[0]).map((c) => c.trim());
  const index = Object.fromEntries([...COLUMNS, ...PRESSURE_COLUMNS, ...TEXT_COLUMNS].map((c) => [c, header.indexOf(c)]));
  const columns = [...COLUMNS, ...PRESSURE_COLUMNS.filter((c) => index[c] >= 0)];
  for (const c of COLUMNS) {
    if (index[c] < 0 && c !== "t_epoch") throw new Error(`Missing column: ${c}`);
  }
  const out = { rows: [], events: [], sample: "", notes: "" };
  for (const line of lines.slice(1)) {
    const cells = split(line);
    out.rows.push(Object.fromEntries(columns.map((c) => [c, parseNumber(cells[index[c]] ?? "")])));
    for (const part of (cells[index.event] ?? "").split("; ")) {
      const m = part.match(/^(-?[\d.]+) s: (.*)$/);
      if (m) out.events.push({ t: Number(m[1]), text: m[2] });
    }
    if (out.rows.length === 1) {
      out.sample = cells[index.sample] ?? "";
      out.notes = cells[index.notes] ?? "";
    }
  }
  return out;
}
