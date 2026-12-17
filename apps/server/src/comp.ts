/**
 * Server copy of the web app's comp renderer (apps/web/src/audio/comp.ts), so a version can be validated without the
 * phone uploading the whole render: segments [start, end) of takes, equal-power cross-fades of `fadeMs` centred on
 * touching boundaries, 6 ms fades on free edges. Keep the two in step.
 */
export interface Segment {
  take: string;
  start: number;
  end: number;
}
export interface Comp {
  fadeMs: number;
  segments: Segment[];
}
export interface TakeAudio {
  startFrame: number;
  data: Float32Array;
}

const EDGE_MS = 6;

export function normalize(segs: Segment[]): Segment[] {
  const s = segs.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Segment[] = [];
  for (const x0 of s) {
    const x = { ...x0 };
    const last = out[out.length - 1];
    if (last && x.start < last.end) x.start = last.end;
    if (x.end <= x.start) continue;
    if (last && last.take === x.take && last.end === x.start) last.end = x.end;
    else out.push(x);
  }
  return out;
}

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
