/** Canvas drawing for the timeline (ruler, lanes, comp, takes). */
import { tr } from "../i18n";
import type { Comp } from "../api";
import type { Peaks } from "../audio/peaks";
import { takeColor } from "../audio/comp";
import type { View } from "./TimeCanvas";

export const INK = "#16161d";
const SEL = "rgba(255, 210, 30, 0.28)";
const SEL_EDGE = "rgba(22, 22, 29, 0.55)";

export interface Sel {
  a: number;
  b: number;
}

const x = (f: number, v: View) => (f - v.start) / v.fpp;

/** Where the "bonus" part of the song starts (meta.bonusFrom): recordable, but hatched so singers see it is optional. */
let bonusFrom: number | null = null;
export function setBonus(f: number | null | undefined): void {
  bonusFrom = f && f > 0 ? f : null;
}
const BONUS_INK = "#8a5cff";
let hatch: CanvasPattern | null = null;
function bonus(g: CanvasRenderingContext2D, w: number, h: number, v: View, frames: number): void {
  if (bonusFrom === null || bonusFrom >= frames) return;
  const a = Math.max(0, x(bonusFrom, v));
  const b = Math.min(w, x(frames, v));
  if (a >= b) return;
  if (!hatch) {
    const c = document.createElement("canvas");
    c.width = c.height = 10;
    const p = c.getContext("2d")!;
    p.strokeStyle = "rgba(138,92,255,0.16)";
    p.lineWidth = 3;
    p.beginPath();
    p.moveTo(-2, 12);
    p.lineTo(12, -2);
    p.stroke();
    hatch = g.createPattern(c, "repeat");
  }
  g.fillStyle = "rgba(138,92,255,0.05)";
  g.fillRect(a, 0, b - a, h);
  if (hatch) {
    g.fillStyle = hatch;
    g.fillRect(a, 0, b - a, h);
  }
  const bx = x(bonusFrom, v);
  if (bx >= 0 && bx <= w) {
    g.fillStyle = BONUS_INK;
    g.fillRect(Math.round(bx) - 1, 0, 2, h);
  }
}

function base(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: View,
  frames: number,
  sel: Sel | null,
): void {
  const end = x(frames, v);
  if (end < w) {
    g.fillStyle = "rgba(22,22,29,0.07)";
    g.fillRect(Math.max(0, end), 0, w - Math.max(0, end), h);
  }
  if (x(0, v) > 0) {
    g.fillStyle = "rgba(22,22,29,0.07)";
    g.fillRect(0, 0, x(0, v), h);
  }
  bonus(g, w, h, v, frames);
  if (sel) {
    const a = x(sel.a, v);
    const b = x(sel.b, v);
    g.fillStyle = SEL;
    g.fillRect(a, 0, b - a, h);
    g.fillStyle = SEL_EDGE;
    g.fillRect(a, 0, 1, h);
    g.fillRect(b - 1, 0, 1, h);
  }
}

function step(fpp: number, rate: number): number {
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  for (const s of steps) if ((s * rate) / fpp >= 64) return s;
  return 300;
}

export function drawRuler(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: View,
  rate: number,
  frames: number,
  markers: { frame: number; label: string }[],
  sel: Sel | null,
  loop: boolean,
): void {
  base(g, w, h, v, frames, sel);
  const s = step(v.fpp, rate);
  g.font = "11px system-ui, sans-serif";
  g.fillStyle = INK;
  const t0 = Math.floor(v.start / rate / s) * s;
  for (let t = t0; ; t += s) {
    const px = x(t * rate, v);
    if (px > w) break;
    if (px < -40) continue;
    g.fillRect(Math.round(px), h - 8, 1, 8);
    const m = Math.floor(t / 60);
    const sec = t - m * 60;
    g.fillText(
      `${m}:${(s < 1 ? sec.toFixed(1) : sec.toFixed(0)).padStart(s < 1 ? 4 : 2, "0")}`,
      px + 3,
      h - 10,
    );
  }
  for (const mk of markers) {
    const px = x(mk.frame, v);
    if (px < -200 || px > w) continue;
    g.fillStyle = "#ff3d9a";
    g.fillRect(Math.round(px), 0, 2, h);
    g.font = "bold 11px system-ui, sans-serif";
    const tw = g.measureText(mk.label).width;
    g.fillRect(px, 0, tw + 8, 15);
    g.fillStyle = "#fff";
    g.fillText(mk.label, px + 4, 11);
  }
  if (bonusFrom !== null && bonusFrom < frames) {
    // a pill under the marker labels, pinned to the left edge once the boundary has scrolled away
    const label = "BONUS · facultatif →";
    g.font = "bold 11px system-ui, sans-serif";
    const tw = g.measureText(label).width;
    const px = Math.max(x(bonusFrom, v), 0) + (x(bonusFrom, v) < 0 ? 4 : 0);
    if (px < w && x(frames, v) > px) {
      g.fillStyle = BONUS_INK;
      g.fillRect(px, 16, tw + 8, 14);
      g.fillStyle = "#fff";
      g.fillText(label, px + 4, 27);
    }
  }
  if (sel && loop) {
    g.fillStyle = INK;
    g.font = "bold 11px system-ui, sans-serif";
    g.fillText("⟲", x(sel.a, v) + 3, 26);
  }
}

export function drawWave(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: View,
  frames: number,
  sel: Sel | null,
  peaks: Peaks | null,
  offset: number,
  color: string,
  dim = false,
  placeholder = "chargement…",
): void {
  base(g, w, h, v, frames, sel);
  if (!peaks) {
    g.fillStyle = "rgba(22,22,29,0.35)";
    g.font = "12px system-ui, sans-serif";
    g.fillText(placeholder, 8, h / 2 + 4);
    return;
  }
  g.globalAlpha = dim ? 0.35 : 1;
  peaks.draw(g, offset, v.start, v.fpp, w, h, color, 1);
  g.globalAlpha = 1;
}

/** Comp lane: the rendered comp, with a colour band per segment (its take). */
export function drawComp(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: View,
  frames: number,
  sel: Sel | null,
  comp: Comp,
  takeN: Map<string, number>,
  peaks: Peaks | null,
  dim: boolean,
  color = INK,
): void {
  base(g, w, h, v, frames, sel);
  for (const s of comp.segments) {
    const a = x(s.start, v);
    const b = x(s.end, v);
    if (b < 0 || a > w) continue;
    const c = takeColor(takeN.get(s.take) ?? 1);
    g.fillStyle = c + "22";
    g.fillRect(a, 0, b - a, h);
    g.fillStyle = c;
    g.fillRect(a, 0, b - a, 5);
    g.fillStyle = INK;
    g.fillRect(Math.round(a), 0, 1, h);
    if (b - a > 26) {
      g.font = "bold 10px system-ui, sans-serif";
      g.fillText(String(takeN.get(s.take) ?? "?"), a + 4, 16);
    }
  }
  if (peaks) {
    g.globalAlpha = dim ? 0.35 : 1;
    peaks.draw(g, 0, v.start, v.fpp, w, h, color, 1);
    g.globalAlpha = 1;
  }
  if (!comp.segments.length) {
    g.fillStyle = "rgba(22,22,29,0.45)";
    g.font = "12px system-ui, sans-serif";
    g.fillText(tr("vide — enregistre une prise"), 8, h / 2 + 4);
  }
}

/** Take lane: the take greyed out, the parts the comp uses from it in its colour (as a multi-take folder). */
export function drawTake(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  v: View,
  frames: number,
  sel: Sel | null,
  comp: Comp,
  take: { id: string; n: number; startFrame: number },
  peaks: Peaks | null,
): void {
  base(g, w, h, v, frames, sel);
  const c = takeColor(take.n);
  if (!peaks) return drawWave(g, w, h, v, frames, null, null, 0, c);
  // the whole take, greyed: what it would give if picked
  const ta = Math.max(0, x(take.startFrame, v));
  const tb = Math.min(w, x(take.startFrame + peaks.frames, v));
  if (tb > ta) {
    g.fillStyle = "rgba(120,120,135,0.16)";
    g.fillRect(ta, 0, tb - ta, h);
  }
  g.globalAlpha = 0.35;
  peaks.draw(g, take.startFrame, v.start, v.fpp, w, h, "#8a8a96", 1);
  g.globalAlpha = 1;
  for (const s of comp.segments) {
    if (s.take !== take.id) continue;
    const a = Math.max(0, x(s.start, v));
    const b = Math.min(w, x(s.end, v));
    if (b <= a) continue;
    // the parts heard: take colour, framed
    g.fillStyle = c + "40";
    g.fillRect(a, 0, b - a, h);
    g.save();
    g.beginPath();
    g.rect(a, 0, b - a, h);
    g.clip();
    peaks.draw(g, take.startFrame, v.start, v.fpp, w, h, c, 1);
    g.restore();
    g.strokeStyle = c;
    g.lineWidth = 1.5;
    g.strokeRect(a + 0.75, 0.75, Math.max(1, b - a - 1.5), h - 1.5);
  }
  // take extent
  const a = x(take.startFrame, v);
  const b = x(take.startFrame + peaks.frames, v);
  g.fillStyle = c;
  g.fillRect(a, h - 3, b - a, 3);
}

/** Whole-song strip over the ruler: sections, bonus part, selection and the visible window (drag it to scroll). */
export function drawOverview(
  g: CanvasRenderingContext2D,
  w: number,
  h: number,
  frames: number,
  markers: { frame: number; label: string }[],
  view: View,
  viewW: number,
  sel: Sel | null,
): void {
  if (!frames) return;
  const X = (f: number) => (f / frames) * w;
  g.fillStyle = "#f4f1ff";
  g.fillRect(0, 0, w, h);
  if (bonusFrom !== null && bonusFrom < frames) {
    g.fillStyle = "rgba(138,92,255,0.18)";
    g.fillRect(X(bonusFrom), 0, w - X(bonusFrom), h);
  }
  if (sel) {
    g.fillStyle = "rgba(255, 210, 30, 0.6)";
    g.fillRect(X(sel.a), 0, Math.max(2, X(sel.b) - X(sel.a)), h);
  }
  g.font = "10px system-ui, sans-serif";
  for (let i = 0; i < markers.length; i++) {
    const a = X(markers[i]!.frame);
    const b = i + 1 < markers.length ? X(markers[i + 1]!.frame) : w;
    g.fillStyle = "#ff3d9a";
    g.fillRect(Math.round(a), 0, 1, h);
    const label = markers[i]!.label.split(" · ")[0]!;
    if (g.measureText(label).width < b - a - 6) {
      g.fillStyle = "rgba(22,22,29,0.6)";
      g.fillText(label, a + 3, h - 6);
    }
  }
  const a = X(view.start);
  const b = Math.min(w, X(view.start + viewW * view.fpp));
  g.fillStyle = "rgba(22,22,29,0.12)";
  g.fillRect(a, 0, b - a, h);
  g.strokeStyle = INK;
  g.lineWidth = 2;
  g.strokeRect(a + 1, 1, Math.max(4, b - a - 2), h - 2);
}
