/**
 * Waveform peaks (min/max per block of 256 frames, drawn at any zoom) and, in the same single pass,
 * the level statistics used for the level checks and the automatic listening level.
 */
import type { Level } from "./levels";

const BLOCK = 256;
/** level windows: 8 blocks ≈ 43 ms at 48 kHz */
const WIN = 8;

export class Peaks {
  readonly min: Float32Array;
  readonly max: Float32Array;
  readonly frames: number;
  private pow: Float32Array;
  private clips: number;
  private peak: number;

  constructor(chans: Float32Array[]) {
    const len = chans[0]?.length ?? 0;
    this.frames = len;
    const n = Math.ceil(len / BLOCK);
    this.min = new Float32Array(n);
    this.max = new Float32Array(n);
    this.pow = new Float32Array(n);
    let clips = 0;
    let peak = 0;
    const min = this.min;
    const max = this.max;
    const pow = this.pow;
    const scale = 1 / BLOCK / chans.length;
    for (const d of chans) {
      for (let b = 0; b < n; b++) {
        let lo = min[b]!;
        let hi = max[b]!;
        let s = 0;
        const start = b * BLOCK;
        const end = Math.min(len, start + BLOCK);
        for (let i = start; i < end; i++) {
          const v = d[i]!;
          lo = v < lo ? v : lo;
          hi = v > hi ? v : hi;
          s += v * v;
        }
        min[b] = lo;
        max[b] = hi;
        pow[b]! += s * scale;
        if (-lo > peak) peak = -lo;
        if (hi > peak) peak = hi;
        // clipping: runs of ≥ 3 samples at full scale, only looked for in blocks that reach it
        if (hi >= 0.985 || lo <= -0.985) {
          let run = 0;
          for (let i = start; i < end; i++) {
            const v = d[i]!;
            if (v >= 0.985 || v <= -0.985) {
              if (++run === 3) clips++;
            } else run = 0;
          }
        }
      }
    }
    this.clips = clips;
    this.peak = peak;
  }
  static fromBuffer(b: AudioBuffer): Peaks {
    const ch: Float32Array[] = [];
    for (let c = 0; c < b.numberOfChannels; c++) ch.push(b.getChannelData(c));
    return new Peaks(ch);
  }
  static of(data: Float32Array): Peaks {
    return new Peaks([data]);
  }

  /** Same figures as levels.analyze() over the whole buffer (43 ms windows instead of 50). */
  level(): Level {
    const w: number[] = [];
    for (let b = 0; b + WIN <= this.pow.length; b += WIN) {
      let s = 0;
      for (let k = b; k < b + WIN; k++) s += this.pow[k]!;
      w.push(s / WIN);
    }
    let max = 1e-12;
    for (const p of w) if (p > max) max = p;
    let sum = 0;
    let cnt = 0;
    for (const p of w)
      if (p > max / 1000) {
        sum += p;
        cnt++;
      }
    return {
      peakDb: 20 * Math.log10(this.peak + 1e-9),
      activeDb: 10 * Math.log10(sum / (cnt || 1) + 1e-12),
      clips: this.clips,
    };
  }

  /**
   * Draws the part of the waveform whose frame 0 sits at project frame `offset`, for the view
   * starting at project frame `viewStart` with `fpp` frames per pixel.
   */
  draw(
    g: CanvasRenderingContext2D,
    offset: number,
    viewStart: number,
    fpp: number,
    w: number,
    h: number,
    color: string,
    gain = 1,
  ): void {
    g.fillStyle = color;
    g.beginPath();
    const mid = h / 2;
    const scale = (h / 2 - 1) * gain;
    for (let x = 0; x < w; x++) {
      const f0 = viewStart + x * fpp - offset;
      const f1 = f0 + fpp;
      if (f1 <= 0 || f0 >= this.frames) continue;
      const b0 = Math.max(0, Math.floor(f0 / BLOCK));
      const b1 = Math.min(this.min.length, Math.max(b0 + 1, Math.ceil(f1 / BLOCK)));
      let lo = 0;
      let hi = 0;
      for (let b = b0; b < b1; b++) {
        if (this.min[b]! < lo) lo = this.min[b]!;
        if (this.max[b]! > hi) hi = this.max[b]!;
      }
      const y0 = mid - Math.min(1, hi) * scale;
      const y1 = mid - Math.max(-1, lo) * scale;
      g.rect(x, y0, 1, Math.max(1, y1 - y0));
    }
    g.fill();
  }
}
