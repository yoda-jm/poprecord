/**
 * Count-in before a recording: `beatsPerBar` clicks at the local tempo, ending one beat before the
 * first beat at or after the punch point. Songs may change tempo: with a beat map (`meta.beats`) the
 * tempo is the beat interval at that point (so a chorus at 60 bpm after a slower verse counts in at
 * 60), extrapolated before the song's first beat; otherwise a regular grid from `bpm`/`beatFrame`.
 */
import type { Meta } from "../api";

export interface Click {
  frame: number;
  /** first click of the count-in */
  acc: boolean;
}

export function countIn(meta: Meta, punch: number, rate: number): Click[] {
  const n = Math.max(1, meta.beatsPerBar ?? 4);
  const tol = 0.05 * rate;
  let B: number;
  let period: number;
  const beats = (meta.beats ?? []).map((b) => b.frame).sort((a, b) => a - b);
  if (beats.length >= 2) {
    let i = beats.findIndex((b) => b >= punch - tol);
    if (i < 0) i = beats.length - 1;
    period = i + 1 < beats.length ? beats[i + 1]! - beats[i]! : beats[i]! - beats[i - 1]!;
    B = beats[i]!;
    if (B < punch - tol) B += Math.ceil((punch - tol - B) / period) * period; // past the last beat: keep its tempo
  } else if (meta.bpm) {
    period = (60 / meta.bpm) * rate;
    const b0 = meta.beatFrame ?? 0;
    B = b0 + Math.ceil((punch - tol - b0) / period) * period;
  } else return [];
  return Array.from({ length: n }, (_, k) => ({
    frame: Math.round(B - (n - k) * period),
    acc: k === 0,
  }));
}

/** Bar starts (frames) over [0, total): the `acc` beats of the beat map, else the regular grid; [] without tempo. */
export function barStarts(meta: Meta, total: number, rate: number): number[] {
  const acc = (meta.beats ?? [])
    .filter((b) => b.acc)
    .map((b) => b.frame)
    .sort((a, b) => a - b);
  const out: number[] = [];
  if (acc.length >= 2) {
    const first = acc[1]! - acc[0]!;
    for (let f = acc[0]! - first; f >= 0; f -= first) out.unshift(Math.round(f));
    out.push(...acc.filter((f) => f >= 0 && f < total));
    const last = acc[acc.length - 1]! - acc[acc.length - 2]!;
    for (let f = acc[acc.length - 1]! + last; f < total; f += last) out.push(Math.round(f));
  } else if (meta.bpm) {
    const bar = (60 / meta.bpm) * rate * Math.max(1, meta.beatsPerBar ?? 4);
    const b0 = meta.beatFrame ?? 0;
    for (let f = b0 - Math.floor(b0 / bar) * bar; f < total; f += bar) out.push(Math.round(f));
  }
  return out;
}
