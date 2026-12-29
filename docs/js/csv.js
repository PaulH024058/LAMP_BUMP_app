// Same file format as the desktop app, so files open in either one.

import { parseNumber } from "./devices.js";

export const COLUMNS = [
  "t_epoch", "elapsed_s",
  "Vdc_V", "RFpeak_V", "CL_permil", "CT_permil", "P_fwd_W", "P_refl_W",
  "I0_A", "I2_A", "B_T",
];

export function toCsv(rows) {
  const cell = (v) => (Number.isNaN(v) ? "nan" : String(v));
  return [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(",")), ""].join("\r\n");
}

export function fromCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new Error("The file is empty.");
  const split = (l) => l.split(",").map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
  const header = split(lines[0]);
  const index = Object.fromEntries(COLUMNS.map((c) => [c, header.indexOf(c)]));
  for (const c of COLUMNS) {
    if (index[c] < 0 && c !== "t_epoch") throw new Error(`Missing column: ${c}`);
  }
  return lines.slice(1).map((l) => {
    const cells = split(l);
    return Object.fromEntries(COLUMNS.map((c) => [c, parseNumber(cells[index[c]] ?? "")]));
  });
}
