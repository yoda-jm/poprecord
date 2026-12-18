import { tr } from "../i18n";
/** WAV encoding (what the server stores for takes and versions: mono, 24-bit PCM) and decoding helpers. */

export function encodeWav24(data: Float32Array, rate: number): Blob {
  const n = data.length;
  const buf = new ArrayBuffer(44 + n * 3);
  const v = new DataView(buf);
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + n * 3, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 3, true);
  v.setUint16(32, 3, true);
  v.setUint16(34, 24, true);
  str(36, "data");
  v.setUint32(40, n * 3, true);
  const out = new Uint8Array(buf, 44);
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    const s = Math.max(-1, Math.min(1, data[i]!));
    let x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
    if (x < 0) x += 0x1000000;
    out[o] = x & 0xff;
    out[o + 1] = (x >> 8) & 0xff;
    out[o + 2] = (x >> 16) & 0xff;
  }
  return new Blob([buf], { type: "audio/wav" });
}

/** A stereo (or mono) buffer as a 24-bit PCM WAV, interleaved. */
export function encodeWav24Stereo(b: AudioBuffer): Blob {
  const ch = b.numberOfChannels;
  const n = b.length;
  const buf = new ArrayBuffer(44 + n * ch * 3);
  const v = new DataView(buf);
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + n * ch * 3, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, ch, true);
  v.setUint32(24, b.sampleRate, true);
  v.setUint32(28, b.sampleRate * ch * 3, true);
  v.setUint16(32, ch * 3, true);
  v.setUint16(34, 24, true);
  str(36, "data");
  v.setUint32(40, n * ch * 3, true);
  const out = new Uint8Array(buf, 44);
  const d = [...Array(ch).keys()].map((c) => b.getChannelData(c));
  let o = 0;
  for (let i = 0; i < n; i++)
    for (let c = 0; c < ch; c++, o += 3) {
      const s = Math.max(-1, Math.min(1, d[c]![i]!));
      let x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
      if (x < 0) x += 0x1000000;
      out[o] = x & 0xff;
      out[o + 1] = (x >> 8) & 0xff;
      out[o + 2] = (x >> 16) & 0xff;
    }
  return new Blob([buf], { type: "audio/wav" });
}

/** Mono mix of a buffer (mean of its channels). */
export function toMono(b: AudioBuffer): Float32Array {
  if (b.numberOfChannels === 1) return b.getChannelData(0).slice();
  const out = new Float32Array(b.length);
  for (let c = 0; c < b.numberOfChannels; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < d.length; i++) out[i]! += d[i]! / b.numberOfChannels;
  }
  return out;
}

const cache = new Map<string, Promise<AudioBuffer>>();

/**
 * Fetches and decodes a media URL once per session (media URLs are immutable). Asks for the FLAC
 * copy (lossless, smaller); falls back to the WAV if the browser cannot decode it.
 */
export function loadAudio(ctx: BaseAudioContext, url: string): Promise<AudioBuffer> {
  let p = cache.get(url);
  if (!p) {
    const get = async (u: string) => {
      const r = await fetch(u, { credentials: "same-origin" });
      if (!r.ok) throw new Error(tr("Audio introuvable ({status})", { status: r.status }));
      return ctx.decodeAudioData(await r.arrayBuffer());
    };
    p = get(`${url}${url.includes("?") ? "&" : "?"}f=flac`).catch(() => get(url));
    cache.set(url, p);
    p.catch(() => cache.delete(url));
  }
  return p;
}

export function monoBuffer(ctx: BaseAudioContext, data: Float32Array, rate: number): AudioBuffer {
  const b = ctx.createBuffer(1, Math.max(1, data.length), rate);
  b.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
  return b;
}

/** 80-bit IEEE extended (AIFF sample rate). */
function ext80(v: DataView, o: number): number {
  const e = ((v.getUint8(o) & 0x7f) << 8) | v.getUint8(o + 1);
  const hi = v.getUint32(o + 2);
  const lo = v.getUint32(o + 6);
  if (!e && !hi && !lo) return 0;
  const x = hi * 2 ** (e - 16383 - 31) + lo * 2 ** (e - 16383 - 63);
  return v.getUint8(o) & 0x80 ? -x : x;
}

/**
 * AIFF / AIFF-C (what Logic bounces by default on some setups; Chrome and Firefox cannot decode
 * it): PCM 8/16/24/32-bit big-endian ("NONE", "twos"), little-endian ("sowt"), float ("fl32",
 * "fl64"). Channels in a plain array at the file's rate.
 */
export function parseAiff(buf: ArrayBuffer): { rate: number; channels: Float32Array[] } {
  const v = new DataView(buf);
  const tag = (o: number) =>
    String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== "FORM" || !["AIFF", "AIFC"].includes(tag(8)))
    throw new Error(tr("pas un fichier AIFF"));
  let nch = 0,
    nframes = 0,
    bits = 0,
    rate = 0,
    comp = "NONE",
    data = -1;
  for (let o = 12; o + 8 <= buf.byteLength;) {
    const id = tag(o);
    const size = v.getUint32(o + 4);
    const b = o + 8;
    if (id === "COMM") {
      nch = v.getInt16(b);
      nframes = v.getUint32(b + 2);
      bits = v.getInt16(b + 6);
      rate = ext80(v, b + 8);
      if (tag(8) === "AIFC" && size >= 22) comp = tag(b + 18);
    } else if (id === "SSND") data = b + 8 + v.getUint32(b);
    o = b + size + (size & 1);
  }
  if (!nch || !rate || data < 0) throw new Error(tr("AIFF incomplet"));
  const float = /^(fl32|FL32|fl64|FL64)$/.test(comp);
  const little = comp === "sowt";
  if (!float && !little && !["NONE", "twos", "in24", "in32"].includes(comp))
    throw new Error(tr("AIFF compressé ({comp}) non pris en charge : exporte en WAV", { comp }));
  const bytes = float ? (comp.endsWith("64") ? 8 : 4) : Math.ceil(bits / 8);
  const n = Math.min(nframes, Math.floor((buf.byteLength - data) / (bytes * nch)));
  const out = Array.from({ length: nch }, () => new Float32Array(n));
  const scale = 2 ** (bytes * 8 - 1);
  for (let i = 0, o = data; i < n; i++)
    for (let c = 0; c < nch; c++, o += bytes) {
      let x: number;
      if (float) x = bytes === 8 ? v.getFloat64(o) : v.getFloat32(o);
      else if (bytes === 1) x = v.getInt8(o) / scale;
      else if (bytes === 2) x = v.getInt16(o, little) / scale;
      else if (bytes === 4) x = v.getInt32(o, little) / scale;
      else {
        const b0 = v.getUint8(little ? o + 2 : o),
          b1 = v.getUint8(o + 1),
          b2 = v.getUint8(little ? o : o + 2);
        x = (((b0 << 24) | (b1 << 16) | (b2 << 8)) >> 8) / scale;
      }
      out[c]![i] = x;
    }
  return { rate, channels: out };
}

/** Any audio file the browser can decode, plus AIFF, as a buffer at `ctx`'s rate. */
export async function decodeAudioFile(ctx: BaseAudioContext, file: Blob): Promise<AudioBuffer> {
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  if (String.fromCharCode(...head) !== "FORM") return ctx.decodeAudioData(buf);
  const a = parseAiff(buf);
  const len = Math.max(1, a.channels[0]!.length);
  const src = new AudioBuffer({
    numberOfChannels: a.channels.length,
    length: len,
    sampleRate: a.rate,
  });
  a.channels.forEach((d, c) => src.copyToChannel(d as Float32Array<ArrayBuffer>, c));
  if (Math.round(a.rate) === ctx.sampleRate) return src;
  // resample to the project rate
  const off = new OfflineAudioContext(
    a.channels.length,
    Math.ceil((len * ctx.sampleRate) / a.rate),
    ctx.sampleRate,
  );
  const s = off.createBufferSource();
  s.buffer = src;
  s.connect(off.destination);
  s.start();
  return off.startRendering();
}

/** First and last frames above `floor` (a bounce from the start of the song begins with silence). */
export function soundExtent(x: Float32Array, floor = 1e-4): { a: number; z: number } {
  let a = 0,
    z = x.length;
  while (a < z && Math.abs(x[a]!) < floor) a++;
  while (z > a && Math.abs(x[z - 1]!) < floor) z--;
  return { a, z };
}
