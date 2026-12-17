/**
 * Access model (specs/01-model.md §Access):
 *   - one shared group password opens a session; the singer then picks (or adds) their name;
 *   - the admin password raises a session to admin (sees everyone's work in progress, manages
 *     projects and singers);
 *   - or, without the admin password, a single-use link sent by e-mail to an admin address
 *     (`admins` in config.json, sent through `mail`) raises the session that opens it the same way;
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
import { sendMail, type MailConfig } from "./mail.ts";

export interface Secrets {
  groupPassword?: string;
  adminPassword?: string;
  apiToken?: string;
  /** who may get an admin link by e-mail; `singer` = their name in the app (one-click from it) */
  admins?: { email: string; singer?: string }[];
  mail?: MailConfig;
  /** https://host of the app, for the links in e-mails (never taken from the request) */
  publicUrl?: string;
}

const LINK_MINUTES = 15;
export const maskEmail = (e: string) =>
  e.replace(
    /^(.)([^@]*)(@.*)$/,
    (_m, a: string, b: string, d: string) => `${a}${"•".repeat(Math.min(6, b.length))}${d}`,
  );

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
  private failed(ip: string, msg = "Mot de passe incorrect"): never {
    const f = this.failures.get(ip);
    const n = f && f.until > now() ? f.n + 1 : 1;
    this.failures.set(ip, { n, until: now() + 60_000 });
    return fail(401, msg);
  }

  /** Group password -> new session (no singer yet). Admin password also opens a session, as admin. */
  login(req: IncomingMessage, res: ServerResponse, password: string): { admin: boolean } {
    const ip = this.throttle(req);
    const s = this.secrets();
    if (!s.groupPassword) fail(503, "Mot de passe du groupe non configuré");
    const admin = checkPassword(password, s.adminPassword);
    if (!admin && !checkPassword(password, s.groupPassword)) this.failed(ip);
    this.newSession(req, res, admin, null);
    return { admin };
  }

  /** Whether admin links by e-mail are set up (the login screens offer them then). */
  magicLinks(): boolean {
    const s = this.secrets();
    return !!(s.mail?.host && s.mail.from && s.admins?.length);
  }

  private linkAsks = new Map<string, { n: number; until: number }>();
  /**
   * Sends a single-use admin link (valid LINK_MINUTES) to an admin address: the one of the admin
   * singer `singerId`, or `email` if it is in the list. An unknown address gets the same answer as
   * a known one (nothing tells which addresses are admins).
   */
  async sendLink(
    req: IncomingMessage,
    b: { email?: string; singerId?: string },
    singerName: (id: string) => string | null,
    singerIdOf: (name: string) => string | null,
  ): Promise<{ sentTo: string | null }> {
    const ip = clientIp(req);
    const a = this.linkAsks.get(ip);
    if (a && a.until > now() && a.n >= 6)
      fail(429, "Trop de demandes, réessaie dans quelques minutes");
    this.linkAsks.set(ip, {
      n: a && a.until > now() ? a.n + 1 : 1,
      until: a && a.until > now() ? a.until : now() + 10 * 60_000,
    });
    const s = this.secrets();
    if (!this.magicLinks()) fail(503, "L'envoi de lien par e-mail n'est pas configuré");
    let entry: { email: string; singer?: string } | undefined;
    if (b.singerId) {
      const name = singerName(b.singerId);
      entry = s.admins!.find((x) => !!name && x.singer?.toLowerCase() === name.toLowerCase());
      if (!entry) fail(400, "Pas d'adresse e-mail admin pour ce nom");
    } else {
      const email = String(b.email ?? "")
        .trim()
        .toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) fail(400, "Adresse e-mail invalide");
      entry = s.admins!.find((x) => x.email.toLowerCase() === email);
      if (!entry) return { sentTo: null };
    }
    const email = entry!.email;
    const recent = this.store.get(
      "SELECT created_at FROM magic_links WHERE email = ? AND created_at > ? AND used_at IS NULL",
      email,
      now() - 60_000,
    );
    if (recent)
      fail(
        429,
        "Un lien vient de partir à cette adresse : regarde tes e-mails (ou réessaie dans une minute)",
      );
    const token = randomBytes(32).toString("base64url");
    const t = now();
    this.store.run("DELETE FROM magic_links WHERE expires_at < ?", t - 86400_000);
    this.store.run(
      "INSERT INTO magic_links(token, email, singer_id, created_at, expires_at) VALUES(?, ?, ?, ?, ?)",
      sha256(token),
      email,
      entry!.singer ? singerIdOf(entry!.singer) : null,
      t,
      t + LINK_MINUTES * 60_000,
    );
    const base = (s.publicUrl ?? `http://${req.headers.host ?? "localhost"}`).replace(/\/$/, "");
    const link = `${base}/#/admin-link/${token}`;
    const app = s.mail!.fromName || "PopRecord";
    try {
      await sendMail(s.mail!, {
        to: email,
        subject: `${app} : ton lien admin`,
        text:
          `Pour ouvrir l'accès admin de ${app}, ouvre ce lien dans le navigateur où tu veux être admin :\n\n${link}\n\n` +
          `Il ne marche qu'une fois et pendant ${LINK_MINUTES} minutes. Tu restes ensuite admin sur cet appareil, comme avec le mot de passe.\n` +
          `Si tu n'as rien demandé, ignore ce message.\n`,
        html:
          `<p>Pour ouvrir l'accès admin de ${app}, ouvre ce lien dans le navigateur où tu veux être admin :</p>` +
          `<p><a href="${link}" style="display:inline-block;padding:10px 16px;background:#e0457b;color:#fff;border-radius:8px;text-decoration:none">Devenir admin sur cet appareil</a></p>` +
          `<p style="color:#666;font-size:13px">Il ne marche qu'une fois et pendant ${LINK_MINUTES} minutes. Tu restes ensuite admin sur cet appareil, comme avec le mot de passe.<br>Si tu n'as rien demandé, ignore ce message.</p>`,
      });
    } catch (e) {
      this.store.run("DELETE FROM magic_links WHERE token = ?", sha256(token));
      console.error("admin link mail:", (e as Error).message);
      fail(502, "L'e-mail n'a pas pu partir. Réessaie plus tard ou utilise le mot de passe admin.");
    }
    return { sentTo: b.singerId ? maskEmail(email) : null };
  }

  /** The link's token -> this browser's session becomes admin (a new session if it has none). */
  redeemLink(req: IncomingMessage, res: ServerResponse, ctx: Ctx, token: string): void {
    const ip = this.throttle(req);
    const h = sha256(String(token));
    const row = this.store.get(
      "SELECT * FROM magic_links WHERE token = ? AND used_at IS NULL AND expires_at > ?",
      h,
      now(),
    );
    if (!row) {
      this.failed(ip, "Lien expiré ou déjà utilisé : demandes-en un autre");
    }
    this.store.run("UPDATE magic_links SET used_at = ? WHERE token = ?", now(), h);
    const singer = (row!.singer_id as string | null) ?? null;
    if (ctx.token) {
      this.store.run(
        "UPDATE sessions SET admin = 1, singer_id = COALESCE(singer_id, ?) WHERE token = ?",
        singer,
        sha256(ctx.token),
      );
    } else this.newSession(req, res, true, singer);
  }

  private newSession(
    req: IncomingMessage,
    res: ServerResponse,
    admin: boolean,
    singerId: string | null,
  ): void {
    const token = randomBytes(32).toString("base64url");
    const t = now();
    this.store.run(
      "INSERT INTO sessions(token, singer_id, admin, created_at, expires_at) VALUES(?, ?, ?, ?, ?)",
      sha256(token),
      singerId,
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
