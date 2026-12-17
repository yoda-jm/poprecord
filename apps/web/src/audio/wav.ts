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
      if (!r.ok) throw new Error(`Audio introuvable (${r.status})`);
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
