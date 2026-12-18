/**
 * PopRecord server: JSON API + media under /api, the built web app everywhere else.
 *
 * Env: PORT (8080), POPRECORD_DATA (data folder: database, tutorials; /app/data in the
 * container), POPRECORD_MEDIA (audio files, default <data>/media), POPRECORD_CONFIG (config.json,
 * or a folder for it; default <data>/config.json), POPRECORD_WEB (built app, default
 * ../../web/dist), and the settings of configFromEnv (auth.ts): passwords and
 * token (hashed into <data>/config.json; they can be removed from the environment afterwards),
 * public URL, admin e-mails, SMTP relay, Logic lab. With no password anywhere, the first start
 * generates them and prints them once in the log.
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { Store } from "./db.ts";
import { Auth, configFromEnv } from "./auth.ts";
import { Api } from "./api.ts";
import { json, sendFile } from "./http.ts";

const PORT = Number(process.env.PORT ?? 8080);
const DATA = resolve(process.env.POPRECORD_DATA ?? "data");
const MEDIA = resolve(process.env.POPRECORD_MEDIA || join(DATA, "media"));
const CONFIG = (() => {
  const c = resolve(process.env.POPRECORD_CONFIG || join(DATA, "config.json"));
  return existsSync(c) && statSync(c).isDirectory() ? join(c, "config.json") : c;
})();
mkdirSync(DATA, { recursive: true });
mkdirSync(MEDIA, { recursive: true });
const WEB = resolve(process.env.POPRECORD_WEB ?? join(import.meta.dirname, "../../web/dist"));

const store = new Store(DATA);
const auth = new Auth(store, CONFIG);
const fromEnv = configFromEnv(process.env);
if (Object.keys(fromEnv).length && !auth.update(fromEnv))
  console.log(`${CONFIG} is read-only: the settings from the environment are kept in memory only.`);
const generated = auth.firstStart();
if (generated)
  console.log(
    [
      "",
      generated.kept
        ? "PopRecord: secrets generated (first start; shown only this once, only their hashes are kept)"
        : `PopRecord: secrets generated, but ${CONFIG} is read-only: they are valid until the next restart only. Set them in the environment instead.`,
      generated.group && `  group password (singers): ${generated.group}`,
      generated.admin && `  admin password:           ${generated.admin}`,
      generated.api && `  API token (tools/mixer):  ${generated.api}`,
      "Change them later with POPRECORD_GROUP_PASSWORD / POPRECORD_ADMIN_PASSWORD / POPRECORD_API_TOKEN.",
      "",
    ]
      .filter((l) => l !== undefined)
      .join("\n"),
  );
const api = new Api(store, auth, DATA, MEDIA);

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
server.listen(PORT, () =>
  console.log(`PopRecord on :${PORT} (data ${DATA}, media ${MEDIA}, config ${CONFIG})`),
);

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
