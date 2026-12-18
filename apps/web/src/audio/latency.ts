/**
 * Round-trip latency (output + input) of this device, measured acoustically: chirps played through
 * the outputs are recorded by the microphone and located by cross-correlation. With headphones,
 * hold an earpiece against the microphone. This is exactly the delay to remove from takes.
 */
import type { Engine } from "./engine";

import { tr } from "../i18n";
export interface LatencyProfile {
  ms: number;
  spreadMs: number;
  accepted: number;
  total: number;
  measuredAt: number;
  mic: string;
}

const KEY = "poprecord.latency.v1";

function all(): Record<string, LatencyProfile> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, LatencyProfile>;
  } catch {
    return {};
  }
}
export function loadLatency(mic: string): LatencyProfile | null {
  return all()[mic || "default"] ?? null;
}
export function saveLatency(p: LatencyProfile): void {
  const a = all();
  a[p.mic || "default"] = p;
  try {
    localStorage.setItem(KEY, JSON.stringify(a));
  } catch {
    /* storage unavailable */
  }
}
export function forgetLatency(mic: string): void {
  const a = all();
  delete a[mic || "default"];
  try {
    localStorage.setItem(KEY, JSON.stringify(a));
  } catch {
    /* storage unavailable */
  }
}

/** Manual adjustment added to the measured or estimated latency (ms), per microphone. */
const ADJ = "poprecord.latencyAdjust.v1";
export function loadAdjust(mic: string): number {
  try {
    return (
      Number(
        (JSON.parse(localStorage.getItem(ADJ) ?? "{}") as Record<string, number>)[
          mic || "default"
        ] ?? 0,
      ) || 0
    );
  } catch {
    return 0;
  }
}
export function saveAdjust(mic: string, ms: number): void {
  try {
    const a = JSON.parse(localStorage.getItem(ADJ) ?? "{}") as Record<string, number>;
    a[mic || "default"] = ms;
    localStorage.setItem(ADJ, JSON.stringify(a));
  } catch {
    /* storage unavailable */
  }
}

function chirp(rate: number): Float32Array {
  const n = Math.round(rate * 0.03);
  const out = new Float32Array(n);
  const f0 = 700;
  const f1 = 5000;
  const k = Math.log(f1 / f0);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const T = n / rate;
    const phase = ((2 * Math.PI * f0 * T) / k) * (Math.exp((t / T) * k) - 1);
    out[i] = Math.sin(phase) * 0.8 * Math.sin((Math.PI * i) / n) ** 2;
  }
  return out;
}

export async function measureLatency(
  engine: Engine,
  onProgress?: (f: number) => void,
): Promise<LatencyProfile> {
  if (!engine.micReady) throw new Error(tr("Micro non ouvert"));
  const rate = engine.rate;
  const c = chirp(rate);
  const buf = engine.ctx.createBuffer(1, c.length, rate);
  buf.copyToChannel(c as Float32Array<ArrayBuffer>, 0);
  const N = 8;
  const gap = 0.5;
  const at = engine.ctx.currentTime + 0.2;
  engine.startCapture(at);
  const times = Array.from({ length: N }, (_, k) => at + 0.4 + k * gap);
  times.forEach((t) => engine.playBuffer(buf, t));
  const total = 0.4 + N * gap + 0.6;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, (total * 1000) / 10));
    onProgress?.((i + 1) / 10);
  }
  const rec = await engine.stopCapture();
  const win = Math.round(rate * 0.45);
  const delays: number[] = [];
  for (const t of times) {
    const s = Math.round(t * rate) - rec.ctxFrame;
    if (s < 0 || s + win + c.length > rec.data.length) continue;
    let best = 0;
    let bestK = -1;
    const corr = new Float32Array(win);
    for (let k = 0; k < win; k++) {
      let acc = 0;
      const o = s + k;
      for (let i = 0; i < c.length; i += 2) acc += rec.data[o + i]! * c[i]!;
      corr[k] = Math.abs(acc);
      if (corr[k]! > best) {
        best = corr[k]!;
        bestK = k;
      }
    }
    const sorted = Float32Array.from(corr).sort();
    const median = sorted[sorted.length >> 1]! || 1e-9;
    if (best / median > 12) delays.push((bestK / rate) * 1000);
  }
  if (delays.length < 3)
    throw new Error(
      tr("Clics pas entendus : monte le son, ou approche l'écouteur du micro, puis recommence."),
    );
  delays.sort((a, b) => a - b);
  const ms = delays[delays.length >> 1]!;
  const p: LatencyProfile = {
    ms,
    spreadMs: delays[delays.length - 1]! - delays[0]!,
    accepted: delays.length,
    total: N,
    measuredAt: Date.now(),
    mic: engine.micLabel,
  };
  return p;
}
