/**
 * Playback and recording on one AudioContext at the project's sample rate.
 *
 * Time model (specs/02-audio.md): project frame f plays at context time t0 + (f - f0) / rate.
 * The recorder worklet stamps each block with its context frame, so a recorded sample at context
 * frame F was sung against project frame f0 + F - t0·rate - roundTrip (output + input latency).
 */

import { tr as trText } from "../i18n";
import {
  FX_FLAT,
  MASTER_DEFAULT,
  MasterBus,
  Strip,
  measureLookahead,
  pianoNote,
  pianoSample,
  type LaneFx,
  type MasterFx,
} from "./fx";
import { GateMeter } from "./levels";

export interface LaneMix {
  gainDb: number;
  muted: boolean;
  solo: boolean;
  pan: number;
  fx?: LaneFx;
}

interface Lane {
  buffer: AudioBuffer | null;
  startFrame: number;
  strip: Strip;
  src: AudioBufferSourceNode | null;
  mix: LaneMix;
  /** automatic listening level (dB), added to the fader */
  trimDb: number;
  /** audible (not muted, or soloed) */
  on: boolean;
}

export interface Recording {
  /** Project frame of data[0], before latency compensation. */
  startFrame: number;
  /** Context frame of data[0]. */
  ctxFrame: number;
  data: Float32Array;
}

const db = (v: number) => Math.pow(10, v / 20);

export class Engine {
  readonly ctx: AudioContext;
  readonly rate: number;
  readonly master: MasterBus;
  private lanes = new Map<string, Lane>();
  private clickBus: GainNode;
  private cueStrip: Strip;
  /** listening effects on (false = bypassed: nothing computed) */
  effects = true;
  private lookahead = 0.006;
  private clickBuf: [AudioBuffer, AudioBuffer];
  private clicks: AudioBufferSourceNode[] = [];
  playing = false;
  private t0 = 0;
  private f0 = 0;
  /** Loop range in frames (playback only). */
  loop: { a: number; b: number } | null = null;
  private loopTimer = 0;
  private endFrame = 0;
  onEnded: (() => void) | null = null;

  // recording
  private mic: MediaStream | null = null;
  private micNode: MediaStreamAudioSourceNode | null = null;
  private rec: AudioWorkletNode | null = null;
  private chunks: { frame: number; data: Float32Array }[] = [];
  private recFrom = 0;
  level = 0;
  micLabel = "";

  constructor(rate: number) {
    this.rate = rate;
    this.ctx = new AudioContext({ sampleRate: rate, latencyHint: "interactive" });
    this.master = new MasterBus(this.ctx, this.effects, this.lookahead);
    this.master.set(MASTER_DEFAULT);
    // count-in clicks, note cue and latency chirps take a flat strip: same path (and delay) as the lanes
    this.cueStrip = new Strip(
      this.ctx,
      this.master.input,
      this.master.reverb,
      this.effects,
      this.lookahead,
    );
    void measureLookahead(rate).then((s) => {
      this.lookahead = s;
      this.master.setLookahead(s);
      this.cueStrip.setLookahead(s);
      for (const l of this.lanes.values()) l.strip.setLookahead(s);
    });
    this.cueStrip.set(FX_FLAT, 1, 0);
    this.clickBus = this.ctx.createGain();
    this.clickBus.gain.value = db(-3);
    this.clickBus.connect(this.cueStrip.input);
    this.clickBuf = [this.makeClick(2350), this.makeClick(1568)]; // count-in: brighter than the song's click guide
  }

  async resume(): Promise<void> {
    if (this.ctx.state !== "running") await this.ctx.resume();
  }

  private makeClick(freq: number): AudioBuffer {
    const n = Math.round(this.rate * 0.03);
    const b = this.ctx.createBuffer(1, n, this.rate);
    const d = b.getChannelData(0);
    for (let i = 0; i < n; i++)
      d[i] =
        Math.sin((2 * Math.PI * freq * i) / this.rate) * Math.exp(-i / (this.rate * 0.006)) * 0.9;
    return b;
  }

  // ---------- lanes ----------
  setLane(
    id: string,
    buffer: AudioBuffer | null,
    startFrame: number,
    mix?: LaneMix,
    trimDb = 0,
  ): void {
    let l = this.lanes.get(id);
    if (!l) {
      const strip = new Strip(
        this.ctx,
        this.master.input,
        this.master.reverb,
        this.effects,
        this.lookahead,
      );
      l = {
        buffer: null,
        startFrame: 0,
        strip,
        src: null,
        mix: mix ?? { gainDb: 0, muted: false, solo: false, pan: 0 },
        trimDb: 0,
        on: false,
      };
      this.lanes.set(id, l);
    }
    const changed = l.buffer !== buffer || l.startFrame !== startFrame;
    l.buffer = buffer;
    l.startFrame = startFrame;
    l.trimDb = trimDb;
    if (mix) l.mix = mix;
    if (changed && this.playing) this.startLane(l, this.ctx.currentTime + 0.03);
  }
  /** Applies the lanes' mixes (call once after setting the lanes). */
  commit(): void {
    this.applyMix();
  }
  removeLane(id: string): void {
    const l = this.lanes.get(id);
    if (!l) return;
    this.stopLane(l);
    l.strip.disconnect();
    this.lanes.delete(id);
  }
  setMix(id: string, mix: LaneMix): void {
    const l = this.lanes.get(id);
    if (!l) return;
    l.mix = mix;
    this.applyMix();
  }
  private applyMix(): void {
    const anySolo = [...this.lanes.values()].some((l) => l.mix.solo);
    const t = this.ctx.currentTime;
    void t;
    for (const l of this.lanes.values()) {
      const on = anySolo ? l.mix.solo : !l.mix.muted;
      l.strip.set(l.mix.fx ?? FX_FLAT, on ? db(l.mix.gainDb + l.trimDb) : 0, l.mix.pan);
      // a silent lane does not play at all (its effects are not computed)
      if (on !== l.on) {
        l.on = on;
        if (this.playing) {
          if (on) this.startLane(l, this.ctx.currentTime + 0.03);
          else this.stopLane(l);
        }
      }
    }
  }
  setMaster(m: MasterFx): void {
    this.master.set(m);
  }
  /**
   * The mix as heard (lanes, mutes/solos, faders, pans, effects, master), rendered offline from frame
   * 0 to `frames`, stereo. A pre-roll lets the parameters settle; the path delay (three look-aheads:
   * strip + master, effects on or bypassed alike) is removed, so the result lines up with the song.
   */
  async renderMix(frames: number, master: MasterFx): Promise<AudioBuffer> {
    const pre = Math.round(0.25 * this.rate);
    const lag = Math.round(3 * this.lookahead * this.rate);
    const oc = new OfflineAudioContext(2, pre + lag + frames, this.rate);
    const bus = new MasterBus(oc, this.effects, this.lookahead);
    bus.set(master);
    const anySolo = [...this.lanes.values()].some((l) => l.mix.solo);
    for (const l of this.lanes.values()) {
      const on = anySolo ? l.mix.solo : !l.mix.muted;
      if (!on || !l.buffer) continue;
      const strip = new Strip(oc, bus.input, bus.reverb, this.effects, this.lookahead);
      strip.set(l.mix.fx ?? FX_FLAT, db(l.mix.gainDb + l.trimDb), l.mix.pan);
      const src = new AudioBufferSourceNode(oc, { buffer: l.buffer });
      src.connect(strip.input);
      const at = pre + l.startFrame;
      if (at >= 0) src.start(at / this.rate);
      else src.start(0, -at / this.rate);
    }
    const out = await oc.startRendering();
    const res = new AudioBuffer({ numberOfChannels: 2, length: frames, sampleRate: this.rate });
    for (let c = 0; c < 2; c++)
      res.copyToChannel(out.getChannelData(c).subarray(pre + lag, pre + lag + frames), c);
    return res;
  }
  /** All listening effects on or off (off: the effect nodes leave the graph; timing unchanged). */
  setEffects(on: boolean): void {
    if (this.effects === on) return;
    this.effects = on;
    this.master.route(on);
    this.cueStrip.route(on);
    for (const l of this.lanes.values()) l.strip.route(on);
  }

  // ---------- transport ----------
  /** Current project frame (what is being heard, roughly). */
  position(): number {
    if (!this.playing) return this.f0;
    const out = (this.ctx.outputLatency || 0) + this.ctx.baseLatency;
    let f = this.f0 + (this.ctx.currentTime - out - this.t0) * this.rate;
    if (this.loop && f >= this.loop.b)
      f = this.loop.a + ((f - this.loop.a) % (this.loop.b - this.loop.a));
    return Math.max(0, f);
  }
  seek(frame: number): void {
    if (this.playing) this.play(frame);
    else this.f0 = Math.max(0, Math.round(frame));
  }

  /**
   * Starts playback at project frame `from` (may be negative: silence, then the song) at context
   * time `at` (default: as soon as possible), with optional clicks (count-in) at given frames.
   */
  play(
    from: number,
    opts: { at?: number; end?: number; clicks?: { frame: number; acc: boolean }[] } = {},
  ): number {
    this.stopSources();
    const at = opts.at ?? this.ctx.currentTime + 0.06;
    this.t0 = at;
    this.f0 = Math.round(from);
    this.playing = true;
    this.endFrame = opts.end ?? Infinity;
    for (const l of this.lanes.values()) this.startLane(l, at);
    for (const c of opts.clicks ?? []) {
      if (c.frame < from) continue;
      const s = this.ctx.createBufferSource();
      s.buffer = this.clickBuf[c.acc ? 0 : 1];
      s.connect(this.clickBus);
      s.start(at + (c.frame - from) / this.rate);
      this.clicks.push(s);
    }
    this.scheduleLoop();
    return at;
  }
  /**
   * End of playback / loop wrap, watched on the audio clock (not a wall-clock timer: the audio
   * device's clock can run at another speed than the system's).
   */
  private scheduleLoop(): void {
    clearInterval(this.loopTimer);
    if (!this.playing) return;
    const lp = this.loop;
    const stopAt = lp && this.f0 < lp.b ? lp.b : this.endFrame;
    if (!Number.isFinite(stopAt)) return;
    const when = this.t0 + (stopAt - this.f0) / this.rate;
    this.loopTimer = window.setInterval(() => {
      if (!this.playing) return clearInterval(this.loopTimer);
      if (this.ctx.currentTime < when - 0.12) return;
      clearInterval(this.loopTimer);
      if (lp && this.loop === lp && stopAt === lp.b) this.play(lp.a, { at: when });
      else {
        this.stop(stopAt);
        this.onEnded?.();
      }
    }, 25);
  }
  stop(at?: number): void {
    const pos = at ?? this.position();
    this.stopSources();
    clearInterval(this.loopTimer);
    this.playing = false;
    this.f0 = Math.max(0, Math.round(pos));
  }
  private stopSources(): void {
    for (const l of this.lanes.values()) this.stopLane(l);
    for (const c of this.clicks) {
      try {
        c.stop();
      } catch {
        /* not started */
      }
    }
    this.clicks = [];
  }
  private startLane(l: Lane, at: number): void {
    this.stopLane(l);
    if (!l.buffer || !l.on) return;
    const nowFrame = this.f0 + (at - this.t0) * this.rate;
    const off = nowFrame - l.startFrame;
    if (off >= l.buffer.length) return;
    const s = this.ctx.createBufferSource();
    s.buffer = l.buffer;
    s.connect(l.strip.input);
    if (off >= 0) s.start(at, off / this.rate);
    else s.start(at - off / this.rate, 0);
    l.src = s;
  }
  private stopLane(l: Lane): void {
    if (l.src) {
      try {
        l.src.stop();
      } catch {
        /* not started */
      }
      l.src.disconnect();
      l.src = null;
    }
  }

  // ---------- microphone ----------
  get micReady(): boolean {
    return !!this.rec;
  }
  async openMic(deviceId?: string, label?: string): Promise<void> {
    await this.resume();
    this.closeMic();
    this.micFellBack = false;
    this.micRecovered = false;
    // ask for no processing at all; { exact: false } makes a browser that cannot turn a step off refuse
    // (then we fall back to the plain request and say so in the take's capture info)
    const ask = (exact: boolean, dev: string | undefined): MediaStreamConstraints => ({
      audio: {
        deviceId: dev ? { exact: dev } : undefined,
        echoCancellation: exact ? { exact: false } : false,
        noiseSuppression: exact ? { exact: false } : false,
        autoGainControl: exact ? { exact: false } : false,
        // ignored where unsupported; on ChromeOS it turns the platform's voice isolation off
        voiceIsolation: false,
        channelCount: 1,
      } as MediaTrackConstraints,
    });
    const open = async (dev?: string) => {
      try {
        this.mic = await navigator.mediaDevices.getUserMedia(ask(true, dev));
        this.micExact = true;
      } catch (x) {
        if ((x as Error).name !== "OverconstrainedError") throw x;
        this.mic = await navigator.mediaDevices.getUserMedia(ask(false, dev));
        this.micExact = false;
      }
    };
    try {
      await open(deviceId);
    } catch (x) {
      // A remembered mic that no longer exists (unplugged, or the browser renewed its device ids
      // after a reset of the site's permissions or data): take the default mic instead.
      const name = (x as Error).name;
      if (!deviceId || (name !== "NotFoundError" && name !== "OverconstrainedError")) throw x;
      await open(undefined);
      this.micFellBack = true;
      // the default mic gave the permission, so names are visible: look for the same mic by name
      if (label) {
        const same = (await navigator.mediaDevices.enumerateDevices()).find(
          (d) => d.kind === "audioinput" && d.label === label && d.deviceId !== "default",
        );
        if (same) {
          const dflt = this.mic;
          try {
            await open(same.deviceId);
            dflt?.getTracks().forEach((t) => t.stop());
            this.micFellBack = false;
            this.micRecovered = true;
          } catch {
            this.mic = dflt; // keep the default mic
          }
        }
      }
    }
    if (!this.mic) throw new Error(trText("micro non ouvert"));
    this.micLabel = this.mic.getAudioTracks()[0]?.label ?? "";
    await this.ctx.audioWorklet.addModule("/recorder-worklet.js");
    this.micNode = this.ctx.createMediaStreamSource(this.mic);
    this.rec = new AudioWorkletNode(this.ctx, "poprecord-recorder", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    this.micNode.connect(this.rec).connect(sink).connect(this.ctx.destination);
    this.rec.port.onmessage = (
      e: MessageEvent<{ type: string; frame?: number; data?: Float32Array; peak?: number }>,
    ) => {
      const m = e.data;
      if (m.type === "data") {
        this.chunks.push({ frame: m.frame!, data: m.data! });
        this.gate?.push(m.data!);
      } else if (m.type === "level") {
        this.level = m.peak!;
        if (this.capturing && m.peak! > this.recPeak) this.recPeak = m.peak!;
      } else if (m.type === "stopped") this.stopped?.();
    };
  }
  /** Live check of the take being recorded (exact digital silence = the mic is gated before us). */
  gate: GateMeter | null = null;
  /** the chosen mic is not detected (nor a mic of the same name): the default one is open instead */
  micFellBack = false;
  /** the chosen mic had a new id (the browser renews them): found again by its name */
  micRecovered = false;
  /** id of the open mic (to remember it) */
  get micDeviceId(): string {
    return this.mic?.getAudioTracks()[0]?.getSettings().deviceId ?? "";
  }
  /** whether the browser accepted { exact: false } for echo cancellation / noise suppression / AGC */
  micExact = false;
  /** What the browser says it applied to the microphone, kept with each take (diagnosis). */
  captureInfo(): string {
    const tr = this.mic?.getAudioTracks()[0];
    const st = (tr?.getSettings() ?? {}) as Record<string, unknown>;
    const keep = [
      "echoCancellation",
      "noiseSuppression",
      "autoGainControl",
      "voiceIsolation",
      "sampleRate",
      "sampleSize",
      "channelCount",
      "latency",
    ];
    const settings: Record<string, unknown> = {};
    for (const k of keep) if (k in st) settings[k] = st[k];
    let caps: Record<string, unknown> = {};
    try {
      caps = (tr?.getCapabilities?.() ?? {}) as Record<string, unknown>;
    } catch {
      /* Firefox before 132 */
    }
    const capabilities: Record<string, unknown> = {};
    for (const k of keep) if (k in caps) capabilities[k] = caps[k];
    return JSON.stringify({
      ua: navigator.userAgent,
      mic: this.micLabel,
      ctxRate: this.ctx.sampleRate,
      exact: this.micExact,
      settings,
      capabilities,
      constraints: tr?.getConstraints() ?? {},
    });
  }
  closeMic(): void {
    // a disconnected worklet keeps running: without this its "level 0" messages mix with the new mic's
    // (meter stuck near the bottom after picking another input)
    if (this.rec) {
      this.rec.port.onmessage = null;
      this.rec.port.close();
    }
    this.rec?.disconnect();
    this.micNode?.disconnect();
    this.mic?.getTracks().forEach((t) => t.stop());
    this.rec = null;
    this.micNode = null;
    this.mic = null;
  }
  /** Browser's own latency hints (used when the device was never measured). */
  estimatedRoundTripMs(): number {
    const tr = this.mic?.getAudioTracks()[0];
    const inLat = (tr?.getSettings() as { latency?: number } | undefined)?.latency ?? 0.01;
    return ((this.ctx.outputLatency || 0) + this.ctx.baseLatency + inLat) * 1000;
  }

  private stopped: (() => void) | null = null;

  /** Starts capturing from context time `at` (keep everything from there). */
  startCapture(at: number): void {
    if (!this.rec) throw new Error(trText("Micro non ouvert"));
    this.chunks = [];
    this.gate = new GateMeter(this.rate);
    this.recFrom = Math.round(at * this.rate);
    this.recMap = { t0: this.t0, f0: this.f0 };
    this.recPeak = 0;
    this.capturing = true;
    this.rec.port.postMessage("start");
  }
  /** Highest input peak since the capture started (linear). */
  recPeak = 0;
  capturing = false;
  private recMap = { t0: 0, f0: 0 };
  /** Stops capturing; resolves with the samples from `at` on, as project frames of the playback started at t0/f0. */
  stopCapture(): Promise<Recording> {
    return new Promise((ok) => {
      this.stopped = () => {
        this.stopped = null;
        this.capturing = false;
        const first = this.chunks.reduce(
          (m, c) => Math.min(m, c.frame),
          this.chunks[0]?.frame ?? this.recFrom,
        );
        const o = this.chunks.reduce((m, c) => Math.max(m, c.frame - first + c.data.length), 0);
        const all = new Float32Array(o);
        for (const c of this.chunks) all.set(c.data, c.frame - first);
        const skip = Math.max(0, this.recFrom - first);
        const data = all.slice(skip, o);
        const ctxFrame = first + skip;
        this.chunks = [];
        ok({
          startFrame: Math.round(this.recMap.f0 + ctxFrame - this.recMap.t0 * this.rate),
          ctxFrame,
          data,
        });
      };
      this.rec!.port.postMessage("stop");
    });
  }
  /** Context time where project frame f plays (current playback). */
  timeOf(frame: number): number {
    return this.t0 + (frame - this.f0) / this.rate;
  }

  /** Plays a short test buffer through the outputs at context time `at` (latency measurement). */
  playBuffer(b: AudioBuffer, at: number, rate = 1): void {
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.playbackRate.value = rate;
    s.connect(this.cueStrip.input);
    s.start(at);
  }
  private notes = new Map<number, AudioBuffer>();
  /** Fetch the piano sample of a starting note; never fails, never waits more than `maxMs`. */
  async loadNote(midi: number, maxMs = 1500): Promise<void> {
    const root = pianoSample(midi);
    if (root === null || this.notes.has(root)) return;
    const load = (async () => {
      const res = await fetch(`/piano/${root}.flac`);
      if (!res.ok) return;
      this.notes.set(root, await this.ctx.decodeAudioData(await res.arrayBuffer()));
    })().catch(() => {});
    await Promise.race([load, new Promise((done) => setTimeout(done, maxMs))]);
  }
  /** The starting note of a voice, at context time `at` (synthetic when its sample is not loaded). */
  playNote(midi: number, at: number, dur = 1.3): void {
    const root = pianoSample(midi);
    const sample = root === null ? undefined : this.notes.get(root);
    if (root === null || !sample) this.playBuffer(pianoNote(this.ctx, midi, dur), at);
    else this.playBuffer(sample, at, Math.pow(2, (midi - root) / 12));
  }

  async close(): Promise<void> {
    this.stop();
    this.closeMic();
    await this.ctx.close();
  }
}
