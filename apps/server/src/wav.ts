/** Minimal RIFF/WAVE reader/writer (PCM and float, plain or WAVE_FORMAT_EXTENSIBLE; BWF chunks skipped). */
import { openSync, readSync, closeSync, fstatSync } from "node:fs";

export interface WavInfo {
  /** 1 = PCM integer, 3 = IEEE float */
  format: number;
  channels: number;
  rate: number;
  bits: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
}

export function readWavInfo(path: string): WavInfo {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 1 << 20));
    readSync(fd, head, 0, head.length, 0);
    return parseWavHeader(head, size);
  } finally {
    closeSync(fd);
  }
}

export function parseWavHeader(b: Buffer, fileSize: number): WavInfo {
  if (
    b.length < 12 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WAVE"
  )
    throw new Error("Pas un fichier WAV");
  let p = 12;
  let fmt: Omit<WavInfo, "dataOffset" | "dataBytes" | "frames"> | null = null;
  while (p + 8 <= b.length) {
    const id = b.toString("ascii", p, p + 4);
    const len = b.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === "fmt ") {
      let format = b.readUInt16LE(body);
      const channels = b.readUInt16LE(body + 2);
      const rate = b.readUInt32LE(body + 4);
      const bits = b.readUInt16LE(body + 14);
      if (format === 0xfffe && len >= 26) format = b.readUInt16LE(body + 24);
      fmt = { format, channels, rate, bits };
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV : bloc fmt manquant");
      const avail = fileSize - body;
      const dataBytes = len === 0xffffffff || len > avail ? avail : len;
      const frameBytes = (fmt.bits / 8) * fmt.channels;
      return { ...fmt, dataOffset: body, dataBytes, frames: Math.floor(dataBytes / frameBytes) };
    }
    p = body + len + (len & 1);
  }
  throw new Error("WAV : bloc data introuvable");
}

/** 44-byte canonical header. */
export function wavHeader(
  channels: number,
  rate: number,
  bits: number,
  dataBytes: number,
  float = false,
): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(float ? 3 : 1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE((rate * channels * bits) / 8, 28);
  h.writeUInt16LE((channels * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** A mono 24-bit PCM WAV's samples as floats. */
export function readMono24(path: string): Float32Array {
  const w = readWavInfo(path);
  if (w.format !== 1 || w.bits !== 24 || w.channels !== 1)
    throw new Error("WAV mono 24 bits attendu");
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(w.frames * 3);
    readSync(fd, b, 0, b.length, w.dataOffset);
    const out = new Float32Array(w.frames);
    for (let i = 0; i < w.frames; i++) out[i] = b.readIntLE(i * 3, 3) / 8388608;
    return out;
  } finally {
    closeSync(fd);
  }
}

/** Floats -> a mono 24-bit PCM WAV file's bytes. */
export function encodeMono24(data: Float32Array, rate: number): Buffer {
  const b = Buffer.alloc(44 + data.length * 3);
  wavHeader(1, rate, 24, data.length * 3).copy(b, 0);
  for (let i = 0; i < data.length; i++) {
    const v = Math.max(-1, Math.min(1, data[i]!));
    b.writeIntLE(Math.round(v * 8388607), 44 + i * 3, 3);
  }
  return b;
}
