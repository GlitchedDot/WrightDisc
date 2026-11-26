// planner.js — the unified bitrate assignment logic, ported
// faithfully from the verified prototype planner
// (wrightdisc-bitrates/webtest/fill.mjs, verified 2026-11-20 in
// filltest/*.mjs). One planner for all modes:
//
//   fixed   — every track at the chosen rung (pins still win)
//   uniform — highest single rung that fits (pins held out first)
//   mixed   — min..max fill with per-track refinement:
//               auto    ride the disc range
//               target  soft preference: starts there, fill reaches
//                       for it first, may end higher or lower
//               floor   never below this rung
//               ceiling never above this rung
//               pin     exactly this rung, overrides the disc range
//
// Sizes mirror the author core's own accounting (isoSectorCount
// over the estimated file set), so plan numbers match an authored
// disc's meter. The only changes from the prototype are the import
// paths (this file lives inside core/) — the logic is line-for-line.

import { isoSectorCount } from "./iso.js";
import { SESSION_OVERHEAD_SECTORS } from "./capacity.js";
import { writeNdb } from "./ndb.js";

export const LADDER = [
  [48, 280], [64, 376], [96, 560], [128, 744], [160, 928],
  [192, 1112], [256, 1480], [320, 1848], [352, 2048],
];
export const frameSizeOf = kbps => LADDER.find(r => r[0] === kbps)?.[1];
const idxOf = kbps => LADDER.findIndex(r => r[0] === kbps);

export function usedSectors(samplesList, frameSizes, titles) {
  const sizes = new Map();
  samplesList.forEach((samples, i) => {
    const frames = samples !== 0 ? Math.floor(samples / 2048) + 1 : 0;
    sizes.set(`/HIFI/TRK${String(i + 1).padStart(5, "0")}.ATP`, frames * frameSizes[i] + 1120);
  });
  const names = titles ?? samplesList.map((_, i) => `Track ${i + 1}`);
  sizes.set("/TRACK.NDB", writeNdb(names).length);
  sizes.set("/ALBUM.NDB", writeNdb(names.map(() => "Album")).length);
  sizes.set("/ARTIST.NDB", writeNdb(names.map(() => "Artist")).length);
  sizes.set("/GROUP.NDB", writeNdb(["Group 1"]).length);
  sizes.set("/PLLIST.NDB", 256);
  sizes.set("/TOC00000.STI", 0x900 + 16 * samplesList.length);
  sizes.set("/TOC00001.STI", 2176);
  sizes.set("/0001000E.STK", 172);
  return isoSectorCount(sizes) + SESSION_OVERHEAD_SECTORS;
}

// perTrack[i]: { mode: "auto"|"target"|"floor"|"ceiling"|"pin", kbps }
// Returns { assignments: [kbps], usedSectors, fits }.
export function plan(samplesList, blankSectors, opts, titles) {
  const { mode } = opts;
  const n = samplesList.length;
  const per = i => opts.perTrack?.[i] ?? { mode: "auto" };
  const isPin = i => per(i).mode === "pin";
  const used = rungs => usedSectors(samplesList, rungs.map(r => LADDER[r][1]), titles);

  if (mode === "fixed") {
    const base = idxOf(opts.fixedKbps ?? 64);
    const rungs = samplesList.map((_, i) => isPin(i) ? idxOf(per(i).kbps) : base);
    const u = used(rungs);
    return { assignments: rungs.map(r => LADDER[r][0]), usedSectors: u, fits: u <= blankSectors };
  }

  if (mode === "uniform") {
    // Highest rung that fits with pins held at their rungs.
    for (let cand = LADDER.length - 1; cand >= 0; cand--) {
      const rungs = samplesList.map((_, i) => isPin(i) ? idxOf(per(i).kbps) : cand);
      const u = used(rungs);
      if (u <= blankSectors)
        return { assignments: rungs.map(r => LADDER[r][0]), usedSectors: u, fits: true };
    }
    const rungs = samplesList.map((_, i) => isPin(i) ? idxOf(per(i).kbps) : 0);
    return { assignments: rungs.map(r => LADDER[r][0]), usedSectors: used(rungs), fits: false };
  }

  // mixed
  const dMin = idxOf(opts.minKbps ?? 64), dMax = idxOf(opts.maxKbps ?? 352);
  const lo = new Array(n), hi = new Array(n), tgt = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const p = per(i);
    lo[i] = dMin; hi[i] = dMax;
    if (p.mode === "floor") lo[i] = Math.max(lo[i], idxOf(p.kbps));
    if (p.mode === "ceiling") hi[i] = Math.min(hi[i], idxOf(p.kbps));
    if (p.mode === "target") tgt[i] = idxOf(p.kbps);
    if (p.mode === "pin") { lo[i] = hi[i] = idxOf(p.kbps); }
    if (lo[i] > hi[i]) lo[i] = hi[i]; // contradictory walls: ceiling wins
  }
  // Start at target (clamped inside the walls) or at the floor.
  const rung = samplesList.map((_, i) =>
    Math.min(Math.max(tgt[i] ?? lo[i], lo[i]), hi[i]));
  // Fit phase: step down round-robin, never below a floor.
  let guard = 100000;
  while (used(rung) > blankSectors && guard-- > 0) {
    let moved = false;
    for (let i = 0; i < n && used(rung) > blankSectors; i++) {
      if (rung[i] > lo[i]) { rung[i]--; moved = true; }
    }
    if (!moved) return { assignments: rung.map(r => LADDER[r][0]), usedSectors: used(rung), fits: false };
  }
  // Fill A: reach everyone's target first.
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (let i = 0; i < n; i++) {
      const want = Math.min(tgt[i] ?? hi[i], hi[i]);
      if (rung[i] < want) {
        rung[i]++;
        if (used(rung) <= blankSectors) progressed = true; else rung[i]--;
      }
    }
  }
  // Fill B: spend what's left, round-robin up to the ceilings.
  progressed = true;
  while (progressed) {
    progressed = false;
    for (let i = 0; i < n; i++) {
      if (rung[i] < hi[i]) {
        rung[i]++;
        if (used(rung) <= blankSectors) progressed = true; else rung[i]--;
      }
    }
  }
  const u = used(rung);
  return { assignments: rung.map(r => LADDER[r][0]), usedSectors: u, fits: u <= blankSectors };
}
