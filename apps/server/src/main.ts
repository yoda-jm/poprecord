/**
 * PopRecord server: JSON API + media under /api, the built web app everywhere else.
 *
 * Env: PORT (8080), POPRECORD_DATA (data folder, /app/data in the container), POPRECORD_WEB
 * (built app, default ../../web/dist), and for a first start or dev only POPRECORD_GROUP_PASSWORD,
 * POPRECORD_ADMIN_PASSWORD, POPRECORD_API_TOKEN (hashed into <data>/config.json, then unset them).
 */
import { createServer } from "node:http";
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { Store } from "./db.ts";
import { Auth } from "./auth.ts";
import { Api } from "./api.ts";
import { json, sendFile } from "./http.ts";

const PORT = Number(process.env.PORT ?? 8080);
const DATA = resolve(process.env.POPRECORD_DATA ?? "data");
const WEB = resolve(process.env.POPRECORD_WEB ?? join(import.meta.dirname, "../../web/dist"));

const store = new Store(DATA);
const auth = new Auth(store, DATA);
if (
  process.env.POPRECORD_GROUP_PASSWORD ||
  process.env.POPRECORD_ADMIN_PASSWORD ||
  process.env.POPRECORD_API_TOKEN
) {
  auth.setSecrets({
    group: process.env.POPRECORD_GROUP_PASSWORD,
    admin: process.env.POPRECORD_ADMIN_PASSWORD,
    api: process.env.POPRECORD_API_TOKEN,
  });
}
const api = new Api(store, auth, DATA);

const SECURITY: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Permissions-Policy": "microphone=(self)",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const server = createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/healthz") return json(res, 200, { ok: true });
  if (url.pathname.startsWith("/api/")) {
    if (!(await api.handle(req, res, url))) json(res, 404, { error: "Route inconnue" });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD")
    return json(res, 405, { error: "Méthode non permise" });
  // Static app: hashed assets cached for long, everything else falls back to index.html (SPA).
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = join(WEB, rel);
  if (file.startsWith(WEB) && existsSync(file) && statSync(file).isFile()) {
    const hashed = rel.startsWith("/assets/");
    return sendFile(req, res, file, hashed ? "public, max-age=31536000, immutable" : "no-cache");
  }
  sendFile(req, res, join(WEB, "index.html"), "no-cache");
});
server.requestTimeout = 0; // long uploads
server.headersTimeout = 60_000;
server.listen(PORT, () => console.log(`PopRecord on :${PORT} (data ${DATA})`));

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
