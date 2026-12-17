/**
 * Access model (specs/01-model.md §Access):
 *   - one shared group password opens a session; the singer then picks (or adds) their name;
 *   - the admin password raises a session to admin (sees everyone's work in progress, manages
 *     projects and singers);
 *   - the mixer uses a bearer API token (admin rights, no session).
 * Secrets live in <data>/config.json (hashes only), written by the deploy script.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./db.ts";
import { now } from "./db.ts";
import { clientIp, cookies, fail } from "./http.ts";

export interface Secrets {
  groupPassword?: string;
  adminPassword?: string;
  apiToken?: string;
}

export interface Ctx {
  token: string | null;
  singerId: string | null;
  admin: boolean;
  api: boolean;
}

const COOKIE = "prs";
const SESSION_DAYS = 120;

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString("base64url")}$${h.toString("base64url")}`;
}

export function checkPassword(pw: string, stored: string | undefined): boolean {
  if (!stored) return false;
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = scryptSync(pw, Buffer.from(salt, "base64url"), want.length);
  return timingSafeEqual(want, got);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class Auth {
  private store: Store;
  private file: string;
  private cache: { mtime: number; secrets: Secrets } = { mtime: -1, secrets: {} };
  private failures = new Map<string, { n: number; until: number }>();

  constructor(store: Store, dataDir: string) {
    this.store = store;
    this.file = join(dataDir, "config.json");
  }

  secrets(): Secrets {
    try {
      const m = statSync(this.file).mtimeMs;
      if (m !== this.cache.mtime) {
        this.cache = { mtime: m, secrets: JSON.parse(readFileSync(this.file, "utf8")) as Secrets };
      }
    } catch {
      this.cache = { mtime: -1, secrets: {} };
    }
    return this.cache.secrets;
  }

  /** Dev/first start: set secrets from plain values (env), hashing them. */
  setSecrets(plain: { group?: string; admin?: string; api?: string }): void {
    const s = { ...this.secrets() };
    if (plain.group) s.groupPassword = hashPassword(plain.group);
    if (plain.admin) s.adminPassword = hashPassword(plain.admin);
    if (plain.api) s.apiToken = sha256(plain.api);
    writeFileSync(this.file + ".tmp", JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }

  ctx(req: IncomingMessage): Ctx {
    const authz = req.headers.authorization;
    if (authz?.startsWith("Bearer ")) {
      const want = this.secrets().apiToken;
      const got = sha256(authz.slice(7).trim());
      if (
        want &&
        want.length === got.length &&
        timingSafeEqual(Buffer.from(want), Buffer.from(got))
      )
        return { token: null, singerId: null, admin: true, api: true };
      fail(401, "Jeton invalide");
    }
    const token = cookies(req)[COOKIE];
    if (!token) return { token: null, singerId: null, admin: false, api: false };
    const s = this.store.get(
      "SELECT * FROM sessions WHERE token = ? AND expires_at > ?",
      sha256(token),
      now(),
    );
    if (!s) return { token: null, singerId: null, admin: false, api: false };
    return { token, singerId: (s.singer_id as string) ?? null, admin: !!s.admin, api: false };
  }

  private throttle(req: IncomingMessage): string {
    const ip = clientIp(req);
    const f = this.failures.get(ip);
    if (f && f.until > now() && f.n >= 8) fail(429, "Trop d'essais, réessaie dans une minute");
    return ip;
  }
  private failed(ip: string): never {
    const f = this.failures.get(ip);
    const n = f && f.until > now() ? f.n + 1 : 1;
    this.failures.set(ip, { n, until: now() + 60_000 });
    return fail(401, "Mot de passe incorrect");
  }

  /** Group password -> new session (no singer yet). Admin password also opens a session, as admin. */
  login(req: IncomingMessage, res: ServerResponse, password: string): { admin: boolean } {
    const ip = this.throttle(req);
    const s = this.secrets();
    if (!s.groupPassword) fail(503, "Mot de passe du groupe non configuré");
    const admin = checkPassword(password, s.adminPassword);
    if (!admin && !checkPassword(password, s.groupPassword)) this.failed(ip);
    const token = randomBytes(32).toString("base64url");
    const t = now();
    this.store.run(
      "INSERT INTO sessions(token, singer_id, admin, created_at, expires_at) VALUES(?, NULL, ?, ?, ?)",
      sha256(token),
      admin ? 1 : 0,
      t,
      t + SESSION_DAYS * 86400_000,
    );
    this.store.run("DELETE FROM sessions WHERE expires_at < ?", t);
    const secure =
      req.headers["x-forwarded-proto"] === "https" ||
      !!(req.socket as { encrypted?: boolean }).encrypted;
    res.setHeader(
      "Set-Cookie",
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? "; Secure" : ""}`,
    );
    return { admin };
  }

  /** Raises the current session to admin. */
  elevate(req: IncomingMessage, ctx: Ctx, password: string): void {
    const ip = this.throttle(req);
    if (!ctx.token) fail(401, "Connecte-toi d'abord");
    if (!checkPassword(password, this.secrets().adminPassword)) this.failed(ip);
    this.store.run("UPDATE sessions SET admin = 1 WHERE token = ?", sha256(ctx.token!));
  }

  setSinger(ctx: Ctx, singerId: string | null): void {
    if (!ctx.token) fail(401, "Connecte-toi d'abord");
    this.store.run(
      "UPDATE sessions SET singer_id = ? WHERE token = ?",
      singerId,
      sha256(ctx.token!),
    );
  }

  logout(ctx: Ctx, res: ServerResponse): void {
    if (ctx.token) this.store.run("DELETE FROM sessions WHERE token = ?", sha256(ctx.token));
    res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }
}
