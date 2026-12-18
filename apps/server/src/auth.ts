/**
 * Access model (specs/01-model.md §Access):
 *   - one shared group password opens a session; the singer then picks (or adds) their name;
 *   - the admin password raises a session to admin (sees everyone's work in progress, manages
 *     projects and singers);
 *   - or, without the admin password, a single-use link sent by e-mail to an admin address
 *     (`admins` in config.json, sent through `mail`) raises the session that opens it the same way;
 *   - the mixer uses a bearer API token (admin rights, no session).
 * Secrets live in config.json (hashes only; <data>/config.json unless POPRECORD_CONFIG says
 * otherwise): written at start-up from the environment (see configFromEnv), generated on a first
 * start without any, or written by a deploy script. A read-only config.json is fine: settings
 * from the environment are then kept in memory.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync, writeFileSync, renameSync } from "node:fs";
import type { Store } from "./db.ts";
import { now } from "./db.ts";
import { clientIp, cookies, fail, langOf } from "./http.ts";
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
  /** Logic Pro lab (/debug/logicx): "off" (default), "key" (admin or lab link), "open" */
  logicLab?: "off" | "key" | "open";
}

/**
 * The non-secret settings and the plain secrets found in the environment, as config.json fields
 * (secrets hashed). Shared by the server start-up and the deploy scripts.
 *   POPRECORD_GROUP_PASSWORD, POPRECORD_ADMIN_PASSWORD, POPRECORD_API_TOKEN
 *   POPRECORD_URL (public https URL, for the links in e-mails)
 *   POPRECORD_ADMIN_EMAILS ("Name=address,address": admins who may get a link by e-mail)
 *   POPRECORD_MAIL_HOST, _PORT (25), _FROM, _FROM_NAME, _USER, _PASS, _STARTTLS (1/0), _TLS_VERIFY (1/0)
 *   POPRECORD_LOGIC_LAB (off | key | open)
 * Any of them may instead be read from a file: POPRECORD_GROUP_PASSWORD_FILE=/run/secrets/… (the
 * file's content, trimmed), as with Docker secrets.
 */
export function configFromEnv(env0: Record<string, string | undefined>): Secrets {
  const env: Record<string, string | undefined> = { ...env0 };
  for (const [k, v] of Object.entries(env0))
    if (k.startsWith("POPRECORD_") && k.endsWith("_FILE") && v && !env0[k.slice(0, -5)])
      env[k.slice(0, -5)] = readFileSync(v, "utf8").trim();
  const out: Secrets = {};
  if (env.POPRECORD_GROUP_PASSWORD) out.groupPassword = hashPassword(env.POPRECORD_GROUP_PASSWORD);
  if (env.POPRECORD_ADMIN_PASSWORD) out.adminPassword = hashPassword(env.POPRECORD_ADMIN_PASSWORD);
  if (env.POPRECORD_API_TOKEN) out.apiToken = sha256(env.POPRECORD_API_TOKEN);
  if (env.POPRECORD_URL) out.publicUrl = env.POPRECORD_URL.replace(/\/$/, "");
  if (env.POPRECORD_ADMIN_EMAILS)
    out.admins = env.POPRECORD_ADMIN_EMAILS.split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [a, b] = x.includes("=") ? x.split("=") : ["", x];
        return a!.trim() ? { singer: a!.trim(), email: b!.trim() } : { email: b!.trim() };
      });
  if (env.POPRECORD_MAIL_HOST && env.POPRECORD_MAIL_FROM) {
    const flag = (v: string | undefined) => (v === undefined || v === "" ? undefined : v === "1");
    out.mail = {
      host: env.POPRECORD_MAIL_HOST,
      port: Number(env.POPRECORD_MAIL_PORT || 25),
      from: env.POPRECORD_MAIL_FROM,
      ...(env.POPRECORD_MAIL_FROM_NAME ? { fromName: env.POPRECORD_MAIL_FROM_NAME } : {}),
      ...(env.POPRECORD_MAIL_USER
        ? { user: env.POPRECORD_MAIL_USER, pass: env.POPRECORD_MAIL_PASS }
        : {}),
      ...(flag(env.POPRECORD_MAIL_STARTTLS) !== undefined
        ? { starttls: flag(env.POPRECORD_MAIL_STARTTLS) }
        : {}),
      ...(flag(env.POPRECORD_MAIL_TLS_VERIFY) !== undefined
        ? { tlsVerify: flag(env.POPRECORD_MAIL_TLS_VERIFY) }
        : {}),
    };
  }
  if (env.POPRECORD_LOGIC_LAB && ["off", "key", "open"].includes(env.POPRECORD_LOGIC_LAB))
    out.logicLab = env.POPRECORD_LOGIC_LAB as Secrets["logicLab"];
  return out;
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
  /** settings that could not be written (read-only config.json), kept in memory */
  private overlay: Secrets = {};
  private failures = new Map<string, { n: number; until: number }>();

  /** `configFile`: path of config.json */
  constructor(store: Store, configFile: string) {
    this.store = store;
    this.file = configFile;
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
    return Object.keys(this.overlay).length
      ? { ...this.cache.secrets, ...this.overlay }
      : this.cache.secrets;
  }

  /**
   * Merge settings into config.json (written atomically, owner-only). Returns false when the file
   * cannot be written (read-only mount): the settings are then kept in memory for this run.
   */
  update(fields: Secrets): boolean {
    const s = { ...this.secrets(), ...fields };
    try {
      writeFileSync(this.file + ".tmp", JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
      renameSync(this.file + ".tmp", this.file);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") throw e;
      this.overlay = { ...this.overlay, ...fields };
      return false;
    }
  }

  /**
   * Secrets still missing (first start, or only some given): generate them, keep their hashes and
   * return them in plain, to be shown once in the server log.
   */
  firstStart(): { group?: string; admin?: string; api?: string; kept: boolean } | null {
    const s = this.secrets();
    const words = ["chorus", "refrain", "harmony", "tempo", "melody", "unison", "canon", "tutti"];
    const plain: { group?: string; admin?: string; api?: string } = {};
    const fields: Secrets = {};
    if (!s.groupPassword) {
      plain.group = `${words[randomBytes(1)[0]! % words.length]}-${1000 + (randomBytes(2).readUInt16BE() % 9000)}`;
      fields.groupPassword = hashPassword(plain.group);
    }
    if (!s.adminPassword) {
      plain.admin = randomBytes(12).toString("base64url");
      fields.adminPassword = hashPassword(plain.admin);
    }
    if (!s.apiToken) {
      plain.api = randomBytes(32).toString("base64url");
      fields.apiToken = sha256(plain.api);
    }
    if (!Object.keys(fields).length) return null;
    return { ...plain, kept: this.update(fields) };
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
      const en = langOf(req) === "en";
      await sendMail(
        s.mail!,
        en
          ? {
              to: email,
              subject: `${app}: your admin link`,
              text:
                `To open the admin access of ${app}, open this link in the browser where you want to be admin:\n\n${link}\n\n` +
                `It works once and for ${LINK_MINUTES} minutes. You then stay admin on that device, as with the password.\n` +
                `If you did not ask for it, ignore this message.\n`,
              html:
                `<p>To open the admin access of ${app}, open this link in the browser where you want to be admin:</p>` +
                `<p><a href="${link}" style="display:inline-block;padding:10px 16px;background:#e0457b;color:#fff;border-radius:8px;text-decoration:none">Become admin on this device</a></p>` +
                `<p style="color:#666;font-size:13px">It works once and for ${LINK_MINUTES} minutes. You then stay admin on that device, as with the password.<br>If you did not ask for it, ignore this message.</p>`,
            }
          : {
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
            },
      );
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
