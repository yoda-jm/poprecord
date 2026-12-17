/**
 * Comping: a track's comp is a list of non-overlapping segments [start, end) (project frames), each
 * taken from one take. Where two segments touch, the takes cross-fade over `fadeMs` centred on the
 * boundary (equal power); free edges get a short fade inside the segment.
 */
import type { Comp, Segment } from "../api";

export interface TakeAudio {
  id: string;
  startFrame: number;
  data: Float32Array;
}

const EDGE_MS = 6;

export function renderComp(
  comp: Comp,
  takes: Map<string, TakeAudio>,
  total: number,
  rate: number,
): Float32Array {
  const out = new Float32Array(total);
  const segs = normalize(comp.segments);
  const F = Math.round((comp.fadeMs / 1000) * rate);
  const E = Math.round((EDGE_MS / 1000) * rate);
  segs.forEach((s, i) => {
    const t = takes.get(s.take);
    if (!t) return;
    const prev = segs[i - 1];
    const next = segs[i + 1];
    const joinL = !!prev && prev.end === s.start && F > 0;
    const joinR = !!next && next.start === s.end && F > 0;
    const a = Math.max(0, joinL ? s.start - (F >> 1) : s.start);
    const b = Math.min(total, joinR ? s.end + (F >> 1) : s.end);
    for (let f = a; f < b; f++) {
      const k = f - t.startFrame;
      if (k < 0 || k >= t.data.length) continue;
      let g = 1;
      if (joinL) {
        const x = (f - (s.start - (F >> 1))) / F;
        if (x < 1) g *= Math.sin((Math.PI / 2) * Math.max(0, x));
      } else if (f - s.start < E) g *= (f - s.start) / E;
      if (joinR) {
        const x = (s.end + (F >> 1) - f) / F;
        if (x < 1) g *= Math.sin((Math.PI / 2) * Math.max(0, x));
      } else if (s.end - f < E) g *= (s.end - f) / E;
      out[f]! += t.data[k]! * g;
    }
  });
  return out;
}

/** Sorted, non-overlapping, empty segments dropped, touching segments of the same take merged. */
export function normalize(segs: Segment[]): Segment[] {
  const s = segs.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Segment[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.start < last.end) x.start = last.end;
    if (x.end <= x.start) continue;
    if (last && last.take === x.take && last.end === x.start) last.end = x.end;
    else out.push({ ...x });
  }
  return out;
}

/** Puts `take` in [a, b), cutting whatever was there. */
export function setRange(comp: Comp, take: string, a: number, b: number): Comp {
  if (b < a) [a, b] = [b, a];
  const out: Segment[] = [];
  for (const s of comp.segments) {
    if (s.end <= a || s.start >= b) out.push({ ...s });
    else {
      if (s.start < a) out.push({ ...s, end: a });
      if (s.end > b) out.push({ ...s, start: b });
    }
  }
  out.push({ take, start: a, end: b });
  return { ...comp, segments: normalize(out) };
}

/** Removes [a, b) from the comp (silence there). */
export function clearRange(comp: Comp, a: number, b: number): Comp {
  if (b < a) [a, b] = [b, a];
  const out: Segment[] = [];
  for (const s of comp.segments) {
    if (s.end <= a || s.start >= b) out.push({ ...s });
    else {
      if (s.start < a) out.push({ ...s, end: a });
      if (s.end > b) out.push({ ...s, start: b });
    }
  }
  return { ...comp, segments: normalize(out) };
}

/**
 * A click on a take at `frame`. With a `section` (the song's markers around the click), that whole section now
 * comes from this take, within the take's own extent. Without one, the comp segment under the click comes from
 * this take (same range); in a gap, the take fills the gap.
 */
export function pickAt(
  comp: Comp,
  take: TakeAudio,
  frame: number,
  total: number,
  section?: { a: number; b: number },
): Comp {
  const t0 = take.startFrame;
  const t1 = take.startFrame + take.data.length;
  if (section) {
    const a = Math.max(section.a, t0, 0);
    const b = Math.min(section.b, t1, total);
    return b > a ? dropSlivers(setRange(comp, take.id, a, b), 480) : comp;
  }
  const segs = normalize(comp.segments);
  const hit = segs.find((s) => s.start <= frame && frame < s.end);
  if (hit) return setRange(comp, take.id, hit.start, hit.end);
  const before = segs.filter((s) => s.end <= frame).pop();
  const after = segs.find((s) => s.start > frame);
  const a = Math.max(before ? before.end : 0, t0);
  const b = Math.min(after ? after.start : total, t1);
  return b > a ? setRange(comp, take.id, a, b) : comp;
}

/** Drops segments shorter than `min` frames (left over when two takes end a few samples apart). */
export function dropSlivers(comp: Comp, min: number): Comp {
  return { ...comp, segments: normalize(comp.segments.filter((x) => x.end - x.start >= min)) };
}

/** One colour per take number (comp lane and take lanes). */
export function takeColor(n: number): string {
  const palette = [
    "#ff3d9a",
    "#2f9bff",
    "#ffb000",
    "#22b573",
    "#9b5cff",
    "#ff6b2c",
    "#00b8c4",
    "#d6336c",
  ];
  return palette[(n - 1) % palette.length]!;
}
