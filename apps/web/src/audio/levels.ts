import { tr } from "../i18n";
/** Recording level checks (saturation, too soft) and the automatic listening level of a voice. */

export interface Level {
  peakDb: number;
  /** loudness of the sung parts: RMS over the 50 ms windows within 30 dB of the loudest */
  activeDb: number;
  /** runs of ≥ 3 samples at full scale (clipping) */
  clips: number;
}

export function analyze(x: Float32Array, a = 0, b = x.length): Level {
  a = Math.max(0, a);
  b = Math.min(x.length, b);
  let peak = 0;
  let clips = 0;
  let run = 0;
  for (let i = a; i < b; i++) {
    const v = Math.abs(x[i]!);
    if (v > peak) peak = v;
    if (v >= 0.985) {
      run++;
      if (run === 3) clips++;
    } else run = 0;
  }
  const w = 2400;
  const pw: number[] = [];
  for (let i = a; i + w <= b; i += w) {
    let s = 0;
    for (let k = i; k < i + w; k++) s += x[k]! * x[k]!;
    pw.push(s / w);
  }
  const max = Math.max(...pw, 1e-12);
  const act = pw.filter((p) => p > max / 1000);
  const mean = act.reduce((s, p) => s + p, 0) / (act.length || 1);
  return { peakDb: 20 * Math.log10(peak + 1e-9), activeDb: 10 * Math.log10(mean + 1e-12), clips };
}

export type Verdict = { kind: "clip" | "soft" | "ok"; text: string };

export function verdict(l: Level): Verdict {
  if (l.clips > 0)
    return {
      kind: "clip",
      text: tr(
        "Ça sature ({clips} endroit{v2}) : recule-toi un peu du micro, ou baisse le volume d'entrée dans les réglages son de l'ordi / du téléphone, puis refais la prise.",
        { clips: l.clips, v2: l.clips > 1 ? "s" : "" },
      ),
    };
  if (l.peakDb < -24 || l.activeDb < -42)
    return {
      kind: "soft",
      text: tr(
        "Prise très faible (crête {v1} dB) : rapproche-toi du micro (une main de distance), ou monte le volume d'entrée dans les réglages son. On compense à l'écoute, mais le souffle monte avec.",
        { v1: l.peakDb.toFixed(0) },
      ),
    };
  return { kind: "ok", text: "" };
}

/** Listening level so every voice sits around the same loudness (raw audio unchanged). */
export function autoTrimDb(l: Level): number {
  if (!Number.isFinite(l.activeDb) || l.activeDb < -90) return 0;
  return Math.max(-12, Math.min(18, -20 - l.activeDb));
}

/** Signs that something before PopRecord (OS voice mode, Windows voice effects, Krisp…) gates the
 * microphone: a real microphone never gives (near-)digital silence, so runs of ≥ 8 samples under -120 dBFS
 * mean the signal was cut or turned down. It can also be a dropout in the recording chain: the message says both. The first 0.3 s (device start-up) are not counted. */
export interface Gating {
  /** total duration of the zero runs (ms) */
  zeroMs: number;
  /** short cuts (< 20 ms) between non-silent samples: the "micro-coupures" heard as clicks */
  cuts: number;
}

/** -120 dBFS: far below any real microphone's own noise (a gated take seen in use falls to about -138 dBFS,
 * the 24-bit step, before going to exact zero in the WAV), so a run under it means the signal was turned down. */
const QUIET = 1e-6;

export class GateMeter {
  private run = 0;
  private seen = 0;
  private skip: number;
  private rate: number;
  zeroMs = 0;
  cuts = 0;
  constructor(rate: number) {
    this.rate = rate;
    this.skip = Math.round(rate * 0.3);
  }
  push(x: Float32Array): void {
    for (let i = 0; i < x.length; i++) {
      if (this.seen++ < this.skip) continue;
      if (Math.abs(x[i]!) < QUIET) this.run++;
      else {
        if (this.run >= 8) {
          this.zeroMs += (this.run / this.rate) * 1000;
          if (this.run < this.rate * 0.02) this.cuts++;
        }
        this.run = 0;
      }
    }
  }
  result(): Gating {
    const tail = this.run >= 8 ? (this.run / this.rate) * 1000 : 0;
    return { zeroMs: this.zeroMs + tail, cuts: this.cuts };
  }
}

export function gating(x: Float32Array, rate: number): Gating {
  const g = new GateMeter(rate);
  g.push(x);
  return g.result();
}

/** True when the take shows a gate / noise reducer before PopRecord. */
export const gated = (g: Gating) => g.zeroMs >= 50 || g.cuts >= 3;

/** "J'ai détecté que tu utilises Firefox sous Windows. " (empty when unknown). */
function detected(ua: string): string {
  const nav = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /OPR\//.test(ua)
        ? "Opera"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad/.test(ua)
      ? "iPhone/iPad"
      : /Mac OS X|Macintosh/.test(ua)
        ? "Mac"
        : /Android/.test(ua)
          ? "Android"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  if (!nav && !os) return "";
  return os
    ? tr("J'ai détecté que tu utilises {nav} sous {os}. ", { nav: nav || tr("ton navigateur"), os })
    : tr("J'ai détecté que tu utilises {nav}. ", { nav: nav || tr("ton navigateur") });
}

/** What to try, for the singer's system and browser (Windows first for a Windows user, etc.). */
export function gateText(ua: string): string {
  const head =
    tr(
      "Anomalie du signal audio : le son du micro tombe par moments à un silence quasi absolu (traitement audio ou interruption possible). ",
    ) +
    tr("La voix risque de sonner métallique ou hachée. ") +
    detected(ua) +
    tr("À essayer : ");
  const other = /Firefox\//.test(ua) ? tr("Chrome ou Edge") : "Firefox";
  const tail = tr(
    "coupe Krisp, NVIDIA Broadcast et les réducteurs de bruit ; sinon essaie {other}, ou enregistre dans Audacity et utilise « Importer une prise ».",
    { other },
  );
  if (/Windows/.test(ua))
    return (
      head +
      tr(
        "Paramètres > Système > Son > Entrée > ton micro > Propriétés : « Améliorations audio » sur Désactivé, et coupe « Clarté vocale » / effets Studio s'ils existent ; ",
      ) +
      tr(
        "ferme aussi les logiciels de la carte son ou du PC (Realtek, Dolby, Nahimic, MSI/ASUS/Logitech) qui ont un réducteur de bruit ; ",
      ) +
      tail
    );
  if (/Mac OS X|Macintosh/.test(ua))
    return (
      head +
      tr("pendant l'enregistrement, Centre de contrôle > Mode micro > « Standard » ; ") +
      tail
    );
  return head + tail;
}
export const GATE_TEXT = gateText(typeof navigator === "undefined" ? "" : navigator.userAgent);
