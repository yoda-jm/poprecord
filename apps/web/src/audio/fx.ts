/**
 * Listening effects (monitor mix only: takes, exports and validated versions stay raw).
 *
 * Lane strip:  src → high-pass → low shelf → mid peak → high shelf → compressor → make-up → fader → pan → master
 *                                                                                              └→ reverb send
 * Master:      in → low shelf → mid peak → high shelf → glue compressor → limiter → output → speakers
 *              reverb (one convolver, synthetic hall) → return → in
 * Every path goes through the same number of DynamicsCompressorNodes (each has a fixed look-ahead),
 * so lanes stay sample-aligned whatever the settings; the latency measurement uses the same path.
 */

export interface LaneFx {
  on: boolean;
  /** high-pass (Hz) */
  hp: number;
  /** low shelf 250 Hz, mid peak at midF, high shelf 8 kHz (dB) */
  low: number;
  mid: number;
  midF: number;
  high: number;
  /** compression amount 0..1 */
  comp: number;
  /** reverb send (dB, ≤ -40 = off) */
  rev: number;
}
export interface MasterFx {
  low: number;
  mid: number;
  high: number;
  /** glue compression 0..1 */
  glue: number;
  limiter: boolean;
  /** reverb return (dB) */
  rev: number;
  /** output (dB) */
  out: number;
}

export const FX_FLAT: LaneFx = {
  on: false,
  hp: 40,
  low: 0,
  mid: 0,
  midF: 1000,
  high: 0,
  comp: 0,
  rev: -40,
};
export const FX_VOICE: LaneFx = {
  on: true,
  hp: 100,
  low: 0,
  mid: -2,
  midF: 350,
  high: 2,
  comp: 0.4,
  rev: -16,
};
export const MASTER_DEFAULT: MasterFx = {
  low: 0,
  mid: 0,
  high: 0,
  glue: 0.3,
  limiter: true,
  rev: 0,
  out: 0,
};

const db = (v: number) => Math.pow(10, v / 20);

/** Safe disconnect of one specific connection (throws when it does not exist). */
function cut(a: AudioNode, b?: AudioNode): void {
  try {
    if (b) a.disconnect(b);
    else a.disconnect();
  } catch {
    /* not connected */
  }
}

/**
 * One lane. With effects on:  entry → high-pass → low → mid → high → compressor → make-up → fader → pan → master
 *                                                                                              └→ reverb send
 * With effects off (bypass):  entry → delay (= the compressor's look-ahead) → fader → pan → master
 * In bypass the effect nodes are disconnected from the graph, so the audio thread does not compute them.
 */
export class Strip {
  readonly input: GainNode;
  readonly fader: GainNode;
  readonly pan: StereoPannerNode;
  private hp: BiquadFilterNode;
  private low: BiquadFilterNode;
  private mid: BiquadFilterNode;
  private high: BiquadFilterNode;
  private comp: DynamicsCompressorNode;
  private makeup: GainNode;
  private send: GainNode;
  private delay: DelayNode;
  private reverb: AudioNode;
  private ctx: BaseAudioContext;
  private fxOn: boolean | null = null;

  constructor(
    ctx: BaseAudioContext,
    dest: AudioNode,
    reverb: AudioNode,
    effects = true,
    lookahead = 0.006,
  ) {
    this.ctx = ctx;
    this.reverb = reverb;
    this.input = new GainNode(ctx);
    this.hp = new BiquadFilterNode(ctx, { type: "highpass", frequency: 40, Q: 0.707 });
    this.low = new BiquadFilterNode(ctx, { type: "lowshelf", frequency: 250, gain: 0 });
    this.mid = new BiquadFilterNode(ctx, { type: "peaking", frequency: 1000, Q: 0.9, gain: 0 });
    this.high = new BiquadFilterNode(ctx, { type: "highshelf", frequency: 8000, gain: 0 });
    this.comp = new DynamicsCompressorNode(ctx, {
      threshold: 0,
      ratio: 1,
      knee: 6,
      attack: 0.005,
      release: 0.15,
    });
    this.makeup = new GainNode(ctx);
    this.fader = new GainNode(ctx);
    this.pan = new StereoPannerNode(ctx);
    this.send = new GainNode(ctx, { gain: 0 });
    this.delay = new DelayNode(ctx, { maxDelayTime: 0.1, delayTime: lookahead });
    this.hp
      .connect(this.low)
      .connect(this.mid)
      .connect(this.high)
      .connect(this.comp)
      .connect(this.makeup);
    this.fader.connect(this.pan).connect(dest);
    this.delay.connect(this.fader);
    this.route(effects);
  }

  route(effects: boolean): void {
    if (this.fxOn === effects) return;
    if (effects) {
      cut(this.input, this.delay);
      this.input.connect(this.hp);
      this.makeup.connect(this.fader);
      this.pan.connect(this.send).connect(this.reverb);
    } else {
      cut(this.input, this.hp);
      cut(this.makeup, this.fader);
      cut(this.pan, this.send);
      cut(this.send, this.reverb);
      this.input.connect(this.delay);
    }
    this.fxOn = effects;
  }
  setLookahead(s: number): void {
    this.delay.delayTime.value = s;
  }

  private last = new Map<AudioParam, number>();
  set(fx: LaneFx, gain: number, pan: number): void {
    const t = this.ctx.currentTime;
    const on = fx.on;
    // only changed values reach the audio thread
    const k = (p: AudioParam, v: number) => {
      if (this.last.get(p) === v) return;
      this.last.set(p, v);
      p.setTargetAtTime(v, t, 0.02);
    };
    k(this.hp.frequency, on ? fx.hp : 10);
    k(this.low.gain, on ? fx.low : 0);
    k(this.mid.gain, on ? fx.mid : 0);
    k(this.mid.frequency, fx.midF);
    k(this.high.gain, on ? fx.high : 0);
    const a = on ? Math.max(0, Math.min(1, fx.comp)) : 0;
    k(this.comp.threshold, -10 - 26 * a);
    k(this.comp.ratio, 1 + 5 * a);
    k(this.makeup.gain, db(a * 8));
    k(this.fader.gain, gain);
    k(this.pan.pan, pan);
    k(this.send.gain, on && fx.rev > -40 ? db(fx.rev) : 0);
  }

  disconnect(): void {
    cut(this.pan);
    cut(this.send);
  }
}

/**
 * Master. Effects on:  in → low → mid → high → glue compressor → make-up → limiter → out → speakers
 *                      reverb → return → in
 * Bypass:              in → delay (two look-aheads) → out; the reverb is disconnected.
 */
export class MasterBus {
  readonly input: GainNode;
  readonly reverb: ConvolverNode;
  readonly analyser: AnalyserNode;
  private low: BiquadFilterNode;
  private mid: BiquadFilterNode;
  private high: BiquadFilterNode;
  private glue: DynamicsCompressorNode;
  private glueMakeup: GainNode;
  private limiter: DynamicsCompressorNode;
  private out: GainNode;
  private ret: GainNode;
  private delay: DelayNode;
  private ctx: BaseAudioContext;
  private buf = new Float32Array(2048);
  private fxOn: boolean | null = null;

  constructor(ctx: BaseAudioContext, effects = true, lookahead = 0.006) {
    this.ctx = ctx;
    this.input = new GainNode(ctx);
    this.low = new BiquadFilterNode(ctx, { type: "lowshelf", frequency: 200, gain: 0 });
    this.mid = new BiquadFilterNode(ctx, { type: "peaking", frequency: 1500, Q: 0.8, gain: 0 });
    this.high = new BiquadFilterNode(ctx, { type: "highshelf", frequency: 6000, gain: 0 });
    this.glue = new DynamicsCompressorNode(ctx, {
      threshold: 0,
      ratio: 1,
      knee: 8,
      attack: 0.02,
      release: 0.2,
    });
    this.glueMakeup = new GainNode(ctx);
    this.limiter = new DynamicsCompressorNode(ctx, {
      threshold: -1.5,
      ratio: 20,
      knee: 0,
      attack: 0.002,
      release: 0.1,
    });
    this.out = new GainNode(ctx);
    this.analyser = new AnalyserNode(ctx, { fftSize: 2048 });
    this.delay = new DelayNode(ctx, { maxDelayTime: 0.2, delayTime: 2 * lookahead });
    this.low
      .connect(this.mid)
      .connect(this.high)
      .connect(this.glue)
      .connect(this.glueMakeup)
      .connect(this.limiter);
    this.delay.connect(this.out);
    this.out.connect(ctx.destination);
    this.out.connect(this.analyser);
    this.reverb = new ConvolverNode(ctx, { buffer: hallIR(ctx), disableNormalization: false });
    this.ret = new GainNode(ctx);
    this.reverb.connect(this.ret);
    this.route(effects);
  }

  route(effects: boolean): void {
    if (this.fxOn === effects) return;
    if (effects) {
      cut(this.input, this.delay);
      this.input.connect(this.low);
      this.limiter.connect(this.out);
      this.ret.connect(this.input);
    } else {
      cut(this.input, this.low);
      cut(this.limiter, this.out);
      cut(this.ret, this.input);
      this.input.connect(this.delay);
    }
    this.fxOn = effects;
  }
  setLookahead(s: number): void {
    this.delay.delayTime.value = 2 * s;
  }

  private last = new Map<AudioParam, number>();
  set(m: MasterFx): void {
    const t = this.ctx.currentTime;
    const k = (p: AudioParam, v: number) => {
      if (this.last.get(p) === v) return;
      this.last.set(p, v);
      p.setTargetAtTime(v, t, 0.02);
    };
    k(this.low.gain, m.low);
    k(this.mid.gain, m.mid);
    k(this.high.gain, m.high);
    const g = Math.max(0, Math.min(1, m.glue));
    k(this.glue.threshold, -6 - 18 * g);
    k(this.glue.ratio, 1 + 2 * g);
    k(this.glueMakeup.gain, db(g * 4));
    k(this.limiter.threshold, m.limiter ? -1.5 : 0);
    k(this.limiter.ratio, m.limiter ? 20 : 1);
    k(this.ret.gain, db(m.rev));
    k(this.out.gain, db(m.out));
  }

  /** Output peak (linear) over the last ~40 ms. */
  peak(): number {
    this.analyser.getFloatTimeDomainData(this.buf);
    let p = 0;
    for (const v of this.buf) if (Math.abs(v) > p) p = Math.abs(v);
    return p;
  }
}

/**
 * The DynamicsCompressorNode's fixed look-ahead in this browser (Chromium: 6 ms), measured once by
 * rendering an impulse offline, so that the bypass path delays exactly as much as the effects path.
 */
export async function measureLookahead(rate: number): Promise<number> {
  try {
    const n = Math.round(rate * 0.1);
    const oc = new OfflineAudioContext(1, n, rate);
    const b = oc.createBuffer(1, n, rate);
    b.getChannelData(0)[0] = 0.5;
    const s = new AudioBufferSourceNode(oc, { buffer: b });
    s.connect(new DynamicsCompressorNode(oc, { threshold: 0, ratio: 1, knee: 0 })).connect(
      oc.destination,
    );
    s.start();
    const out = (await oc.startRendering()).getChannelData(0);
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(out[i]!) > Math.abs(out[best]!)) best = i;
    return best / rate;
  } catch {
    return 0.006;
  }
}

/** Synthetic stereo hall: decorrelated noise, frequency-dependent decay (darker tail), short build-up. */
function hallIR(ctx: BaseAudioContext, rt = 1.6, len = 1.8, pre = 0.025): AudioBuffer {
  const sr = ctx.sampleRate;
  const n = Math.round(len * sr);
  const p = Math.round(pre * sr);
  const b = ctx.createBuffer(2, n + p, sr);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let lp = 0;
    let seed = 1234567 + c * 7654321;
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const white = seed / 0x3fffffff - 1;
      const t = i / sr;
      const a = Math.min(0.92, 0.25 + t * 0.35); // the tail gets darker
      lp = lp * a + white * (1 - a);
      d[p + i] = lp * Math.exp((-6.91 * t) / rt) * (1 - Math.exp(-t / 0.012)) * 2.2;
    }
  }
  return b;
}

/** A soft piano-like note (additive partials), for the starting-note cue. */
export function pianoNote(ctx: BaseAudioContext, midi: number, dur = 1.3): AudioBuffer {
  const sr = ctx.sampleRate;
  const f = 440 * Math.pow(2, (midi - 69) / 12);
  const n = Math.round((dur + 0.3) * sr);
  const b = ctx.createBuffer(1, n, sr);
  const d = b.getChannelData(0);
  const parts: [number, number][] = [
    [1, 1],
    [2, 0.5],
    [3, 0.25],
    [4, 0.12],
    [5, 0.06],
  ];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (const [h, a] of parts)
      v +=
        a *
        Math.sin(2 * Math.PI * f * h * Math.sqrt(1 + 0.0004 * h * h) * t) *
        Math.exp(-t * (0.9 + 0.7 * h));
    d[i] =
      (v / 1.9) * Math.min(1, t / 0.004) * Math.min(1, Math.max(0, (dur + 0.3 - t) / 0.3)) * 0.5;
  }
  return b;
}

const NAMES = ["do", "do♯", "ré", "mi♭", "mi", "fa", "fa♯", "sol", "sol♯", "la", "si♭", "si"];
export const noteName = (midi: number) =>
  `${NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
