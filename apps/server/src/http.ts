import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, createWriteStream, renameSync, statSync, unlinkSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};

export function json(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(s),
    "Cache-Control": "no-store",
  });
  res.end(s);
}

export async function readJson<T = Record<string, unknown>>(
  req: IncomingMessage,
  max = 2e6,
): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) fail(413, "Corps de requête trop gros");
    chunks.push(c as Buffer);
  }
  if (!size) return {} as T;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    return fail(400, "JSON invalide");
  }
}

/** Streams the request body to `dest` (through a temporary file), at most `max` bytes. */
export async function receiveFile(
  req: IncomingMessage,
  dest: string,
  max: number,
): Promise<number> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) fail(413, "Fichier trop gros");
  const tmp = `${dest}.part`;
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > max) cb(new HttpError(413, "Fichier trop gros"));
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(req, limit, createWriteStream(tmp));
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
  if (!size) {
    unlinkSync(tmp);
    fail(400, "Fichier vide");
  }
  renameSync(tmp, dest);
  return size;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".heic": "image/heic",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".vtt": "text/vtt; charset=utf-8",
  ".zip": "application/zip",
  ".woff2": "font/woff2",
};
export const typeOf = (path: string) =>
  TYPES[path.slice(path.lastIndexOf(".")).toLowerCase()] ?? "application/octet-stream";

/** Sends a file with Range support (audio seeking) and the given cache policy. */
export function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  cache: string,
  extra: Record<string, string> = {},
): void {
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error();
    size = st.size;
  } catch {
    return json(res, 404, { error: "Introuvable" });
  }
  const head: Record<string, string | number> = {
    "Content-Type": typeOf(path),
    "Accept-Ranges": "bytes",
    "Cache-Control": cache,
    ...extra,
  };
  const m =
    typeof req.headers.range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return void res.end();
    }
    res.writeHead(206, {
      ...head,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": end - start + 1,
    });
    if (req.method === "HEAD") return void res.end();
    createReadStream(path, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...head, "Content-Length": size });
  if (req.method === "HEAD") return void res.end();
  createReadStream(path).pipe(res);
}

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Language for texts the server writes (export read-me files, e-mails): the app's choice (cookie
 * `poprecord_lang`), else the browser's; French when unknown.
 */
export function langOf(req: IncomingMessage): "fr" | "en" {
  const c = cookies(req).poprecord_lang;
  if (c === "fr" || c === "en") return c;
  const al = String(req.headers["accept-language"] ?? "").toLowerCase();
  if (!al || al.startsWith("*") || /\bfr\b|\bfr-/.test(al)) return "fr";
  return "en";
}

export function clientIp(req: IncomingMessage): string {
  const xf = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xf) ? xf[0] : xf)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "?";
}
