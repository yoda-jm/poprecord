/** JSON API and media routes. Every handler gets the request context (who is asking). */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import type { Auth, Ctx } from "./auth.ts";
import type { Row, Store } from "./db.ts";
import { newId, now } from "./db.ts";
import { HttpError, fail, json, readJson, receiveFile, sendFile, langOf } from "./http.ts";
import { encodeMono24, readMono24, readWavInfo, wavHeader, type WavInfo } from "./wav.ts";
import { renderComp, type TakeAudio } from "./comp.ts";
import { writeZip, zipSize, type ZipEntry } from "./zip.ts";
import { buildLogic, logicTempo, walk, type LogicManifest } from "./logic.ts";
import { Lab } from "./debug.ts";

export interface Piste {
  id: string;
  name: string;
  /** Note onsets of this voice: [frame, midi] (starting-note cue before recording). */
  notes?: [number, number][];
  /** Reference track to put forward when recording this voice (its guide). */
  guide?: string;
  color?: string;
}
export interface Meta {
  pistes: Piste[];
  markers: { frame: number; label: string }[];
  /** Count-in clicks: tempo and where beat 1 of a bar falls (frames). */
  bpm?: number;
  beatsPerBar?: number;
  beatFrame?: number;
  /** start of the optional (bonus) part: still recordable, shown hatched */
  bonusFrom?: number;
  /** Beat map for songs that change tempo (count-in at the local tempo). */
  beats?: { frame: number; acc: boolean }[];
  notes?: string;
}
export interface Comp {
  segments: { take: string; start: number; end: number }[];
  fadeMs: number;
}

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: Ctx,
  p: string[],
  q: URLSearchParams,
) => Promise<void> | void;
interface Route {
  method: string;
  re: RegExp;
  /** who may call: anyone, a session with a chosen singer, admin (session or API) */
  need: "none" | "session" | "singer" | "admin";
  h: Handler;
}

const MB = 1024 * 1024;
const TAKE_MAX = 400 * MB;
const REF_MAX = 600 * MB;
const IMMUTABLE = "private, max-age=31536000, immutable";

const clean = (s: unknown, max = 120): string =>
  String(s ?? "")
    .replace(/[\u0000-\u001f]/g, " ")
    .trim()
    .slice(0, max);
const int = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n) fail(400, `${name} invalide`);
  return n;
};
/** Colours given to new names (the admin can change them); the first unused one is taken. */
const PALETTE = [
  "#ff3d9a",
  "#ffd21e",
  "#ec2f2f",
  "#37c0ee",
  "#58c93a",
  "#ff8a1e",
  "#b455d6",
  "#1f3a93",
  "#00a99d",
  "#a0522d",
  "#e84393",
  "#6c5ce7",
];
const COLOR = /^#[0-9a-fA-F]{6}$/;
const fileName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "_";
/** `?download=1`: the browser saves the file under this name instead of playing it. */
const attach = (q: URLSearchParams, name: string): Record<string, string> =>
  q.get("download")
    ? {
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName(name))}`,
      }
    : {};
const ZERO = Buffer.alloc(1 << 20);
/** A file as it is, in a zip. */
const fileEntry = (name: string, file: string): ZipEntry => ({
  name,
  size: statSync(file).size,
  open: () => createReadStream(file) as AsyncIterable<Buffer>,
});

/** FLAC copies of WAV media for listening (lossless, about 2.5x smaller), made on first request. */
const flacJobs = new Map<string, Promise<boolean>>();
function flacOf(wav: string): Promise<boolean> {
  const out = wav.replace(/\.wav$/, ".flac");
  if (existsSync(out)) return Promise.resolve(true);
  let job = flacJobs.get(out);
  if (!job) {
    job = new Promise<boolean>((ok) => {
      const p = spawn("flac", ["-5", "-s", "-f", "-o", `${out}.part`, wav], { stdio: "ignore" });
      p.on("error", () => ok(false));
      p.on("close", (code) => {
        if (code === 0) {
          try {
            renameSync(`${out}.part`, out);
            return ok(true);
          } catch {
            /* fall through */
          }
        }
        try {
          unlinkSync(`${out}.part`);
        } catch {
          /* nothing to remove */
        }
        ok(false);
      });
    }).finally(() => flacJobs.delete(out));
    flacJobs.set(out, job);
  }
  return job;
}

/** Room for the projects sent from /logic (all of them together). */
const LOGIC_UPLOAD_QUOTA = 8 * 1024 * 1024 * 1024;

export class Api {
  routes: Route[] = [];
  private store: Store;
  private auth: Auth;
  private media: string;

  /** `mediaDir`: the audio files (<data>/media unless POPRECORD_MEDIA says otherwise) */
  constructor(store: Store, auth: Auth, dataDir: string, mediaDir = join(dataDir, "media")) {
    this.store = store;
    this.auth = auth;
    this.media = mediaDir;
    const lab = new Lab(dataDir);
    const r = (method: string, path: string, need: Route["need"], h: Handler) =>
      this.routes.push({
        method,
        re: new RegExp(`^${path.replace(/:\w+/g, "([A-Za-z0-9_-]+)")}$`),
        need,
        h,
      });

    // ---- session ----
    r("POST", "/api/login", "none", async (req, res) => {
      const b = await readJson<{ password?: string }>(req);
      const { admin } = this.auth.login(req, res, String(b.password ?? ""));
      json(res, 200, { ok: true, admin });
    });
    r("POST", "/api/logout", "none", (_req, res, ctx) => {
      this.auth.logout(ctx, res);
      json(res, 200, { ok: true });
    });
    r("GET", "/api/me", "none", (_req, res, ctx) => {
      if (!ctx.token && !ctx.api) return json(res, 401, { error: "Non connecté" });
      const singer = ctx.singerId ? this.singer(ctx.singerId) : null;
      json(res, 200, { singer, admin: ctx.admin, api: ctx.api });
    });
    r("POST", "/api/admin", "session", async (req, res, ctx) => {
      const b = await readJson<{ password?: string }>(req);
      this.auth.elevate(req, ctx, String(b.password ?? ""));
      json(res, 200, { ok: true });
    });
    // admin by a link sent by e-mail (instead of the admin password)
    r("GET", "/api/auth", "none", (_req, res) =>
      json(res, 200, { magicLink: this.auth.magicLinks() }),
    );
    r("POST", "/api/admin/link", "none", async (req, res) => {
      const b = await readJson<{ email?: string; singerId?: string }>(req);
      const out = await this.auth.sendLink(
        req,
        {
          email: b.email ? String(b.email) : undefined,
          singerId: b.singerId ? String(b.singerId) : undefined,
        },
        (id) => this.singer(id)?.name ?? null,
        (name) => {
          const x = this.store.get("SELECT id FROM singers WHERE name = ?", name);
          return x ? String(x.id) : null;
        },
      );
      json(res, 200, { ok: true, ...out });
    });
    r("POST", "/api/admin/link/redeem", "none", async (req, res, ctx) => {
      const b = await readJson<{ token?: string }>(req);
      this.auth.redeemLink(req, res, ctx, String(b.token ?? ""));
      json(res, 200, { ok: true });
    });
    r("POST", "/api/me/singer", "session", async (req, res, ctx) => {
      const b = await readJson<{ id?: string; name?: string; password?: string }>(req);
      let id = b.id ? String(b.id) : "";
      if (!id) {
        if (!ctx.admin) fail(403, "Choisis ton nom dans la liste (l'admin ajoute les nouveaux)");
        const name = clean(b.name, 40);
        if (name.length < 2) fail(400, "Choisis un nom d'au moins 2 lettres");
        const existing = this.store.get("SELECT id FROM singers WHERE name = ?", name);
        id = existing ? String(existing.id) : newId("s");
        if (!existing)
          this.store.run(
            "INSERT INTO singers(id, name, color, created_at) VALUES(?, ?, ?, ?)",
            id,
            name,
            this.freeColor(),
            now(),
          );
      } else {
        const s = this.singer(id) ?? fail(404, "Nom inconnu");
        // an admin's name may give the admin password (once per device) to open the admin view;
        // without it, the session is an ordinary singer's
        if (s.admin && !ctx.admin && b.password) this.auth.elevate(req, ctx, String(b.password));
      }
      this.auth.setSinger(ctx, id);
      json(res, 200, { singer: this.singer(id) });
    });
    r("DELETE", "/api/me/singer", "session", (_req, res, ctx) => {
      this.auth.setSinger(ctx, null);
      json(res, 200, { ok: true });
    });

    // ---- singers ----
    r("GET", "/api/singers", "session", (_req, res) => {
      json(res, 200, {
        singers: this.store
          .all("SELECT id, name, color, admin FROM singers ORDER BY name COLLATE NOCASE")
          .map((r) => ({ ...r, admin: !!r.admin })),
      });
    });
    r("POST", "/api/singers", "admin", async (req, res) => {
      const b = await readJson<{ name?: string; color?: string; admin?: boolean }>(req);
      const name = clean(b.name, 40);
      if (name.length < 2) fail(400, "Nom trop court");
      const existing = this.store.get("SELECT id FROM singers WHERE name = ?", name);
      const id = existing ? String(existing.id) : newId("s");
      if (!existing)
        this.store.run(
          "INSERT INTO singers(id, name, color, created_at) VALUES(?, ?, ?, ?)",
          id,
          name,
          this.freeColor(),
          now(),
        );
      if (b.color && COLOR.test(b.color))
        this.store.run("UPDATE singers SET color = ? WHERE id = ?", b.color, id);
      if (b.admin !== undefined)
        this.store.run("UPDATE singers SET admin = ? WHERE id = ?", b.admin ? 1 : 0, id);
      json(res, existing ? 200 : 201, { singer: this.singer(id) });
    });
    r("PATCH", "/api/singers/:id", "admin", async (req, res, _ctx, [id]) => {
      const b = await readJson<{ name?: string; color?: string; admin?: boolean }>(req);
      if (b.admin !== undefined)
        this.store.run("UPDATE singers SET admin = ? WHERE id = ?", b.admin ? 1 : 0, id!);
      if (b.name !== undefined) {
        const name = clean(b.name, 40);
        if (name.length < 2) fail(400, "Nom trop court");
        this.store.run("UPDATE singers SET name = ? WHERE id = ?", name, id!);
      }
      if (b.color !== undefined) {
        if (!COLOR.test(String(b.color))) fail(400, "Couleur invalide (#rrggbb)");
        this.store.run("UPDATE singers SET color = ? WHERE id = ?", String(b.color), id!);
      }
      json(res, 200, { singer: this.singer(id!) });
    });
    r("DELETE", "/api/singers/:id", "admin", (_req, res, _ctx, [id]) => {
      const used = this.store.get("SELECT 1 FROM tracks WHERE singer_id = ? AND deleted = 0", id!);
      if (used) fail(409, "Ce nom a des pistes : supprime-les d'abord");
      this.store.run("DELETE FROM singers WHERE id = ?", id!);
      this.store.run("UPDATE sessions SET singer_id = NULL WHERE singer_id = ?", id!);
      json(res, 200, { ok: true });
    });

    // ---- projects ----
    r("GET", "/api/projects", "session", (_req, res, ctx) => {
      const rows = this.store.all(
        `SELECT p.*, (SELECT COUNT(*) FROM tracks t WHERE t.project_id = p.id AND t.deleted = 0) AS ntracks,
                (SELECT MAX(n) FROM mixes m WHERE m.project_id = p.id) AS lastmix
         FROM projects p ${ctx.admin ? "" : "WHERE p.archived = 0"} ORDER BY p.sort, p.created_at`,
      );
      json(res, 200, {
        projects: rows.map((p) => ({
          ...this.projectJson(p),
          tracks: Number(p.ntracks),
          lastMix: p.lastmix == null ? null : Number(p.lastmix),
        })),
      });
    });
    r("POST", "/api/projects", "admin", async (req, res) => {
      const b = await readJson<{
        title?: string;
        sampleRate?: number;
        frames?: number;
        meta?: Meta;
      }>(req);
      const title = clean(b.title);
      if (!title) fail(400, "Titre manquant");
      const id = newId("p");
      const meta = this.checkMeta(b.meta ?? { pistes: [], markers: [] });
      this.store.run(
        "INSERT INTO projects(id, title, sample_rate, frames, meta, created_at) VALUES(?, ?, ?, ?, ?, ?)",
        id,
        title,
        int(b.sampleRate ?? 48000, "sampleRate"),
        int(b.frames, "frames"),
        JSON.stringify(meta),
        now(),
      );
      json(res, 201, { project: this.projectJson(this.project(id)) });
    });
    r("GET", "/api/projects/:id", "singer", (_req, res, ctx, [id]) =>
      json(res, 200, this.projectFull(id!, ctx)),
    );
    r("PATCH", "/api/projects/:id", "admin", async (req, res, _ctx, [id]) => {
      const p = this.project(id!);
      const b = await readJson<{
        title?: string;
        frames?: number;
        meta?: Meta;
        archived?: boolean;
        sort?: number;
      }>(req);
      if (b.title !== undefined)
        this.store.run(
          "UPDATE projects SET title = ? WHERE id = ?",
          clean(b.title) || String(p.title),
          id!,
        );
      if (b.frames !== undefined)
        this.store.run("UPDATE projects SET frames = ? WHERE id = ?", int(b.frames, "frames"), id!);
      if (b.meta !== undefined)
        this.store.run(
          "UPDATE projects SET meta = ? WHERE id = ?",
          JSON.stringify(this.checkMeta(b.meta)),
          id!,
        );
      if (b.archived !== undefined)
        this.store.run("UPDATE projects SET archived = ? WHERE id = ?", b.archived ? 1 : 0, id!);
      if (b.sort !== undefined)
        this.store.run("UPDATE projects SET sort = ? WHERE id = ?", int(b.sort, "sort"), id!);
      json(res, 200, { project: this.projectJson(this.project(id!)) });
    });

    // ---- reference tracks (admin) ----
    r("POST", "/api/projects/:id/refs", "admin", async (req, res, _ctx, [pid], q) => {
      this.project(pid!);
      const id = newId("r");
      const ext = q.get("ext") === "flac" ? "flac" : "wav";
      const file = this.path(pid!, "refs", `${id}.${ext}`);
      await receiveFile(req, file, REF_MAX);
      let frames = int(q.get("frames") ?? 0, "frames");
      let channels = int(q.get("channels") ?? 0, "channels");
      if (ext === "wav") {
        const w = this.wav(file);
        frames = w.frames;
        channels = w.channels;
      } else if (!frames || !channels) {
        unlinkSync(file);
        fail(400, "FLAC : frames et channels requis");
      }
      this.store.run(
        `INSERT INTO refs(id, project_id, name, kind, file, start_frame, frames, channels, gain_db, muted, sort, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        pid!,
        clean(q.get("name")) || "Référence",
        clean(q.get("kind"), 20) || "guide",
        `${id}.${ext}`,
        int(q.get("startFrame") ?? 0, "startFrame"),
        frames,
        channels,
        Number(q.get("gainDb") ?? 0) || 0,
        q.get("muted") === "1" ? 1 : 0,
        int(q.get("sort") ?? 0, "sort"),
        now(),
      );
      json(res, 201, { ref: this.refJson(this.store.get("SELECT * FROM refs WHERE id = ?", id)!) });
    });
    r("PATCH", "/api/refs/:id", "admin", async (req, res, _ctx, [id]) => {
      const b = await readJson<{
        name?: string;
        kind?: string;
        startFrame?: number;
        gainDb?: number;
        muted?: boolean;
        sort?: number;
      }>(req);
      const ref =
        this.store.get("SELECT * FROM refs WHERE id = ?", id!) ?? fail(404, "Référence inconnue");
      this.store.run(
        "UPDATE refs SET name = ?, kind = ?, start_frame = ?, gain_db = ?, muted = ?, sort = ? WHERE id = ?",
        b.name !== undefined ? clean(b.name) : String(ref.name),
        b.kind !== undefined ? clean(b.kind, 20) : String(ref.kind),
        b.startFrame !== undefined ? int(b.startFrame, "startFrame") : Number(ref.start_frame),
        b.gainDb !== undefined ? Number(b.gainDb) || 0 : Number(ref.gain_db),
        b.muted !== undefined ? (b.muted ? 1 : 0) : Number(ref.muted),
        b.sort !== undefined ? int(b.sort, "sort") : Number(ref.sort),
        id!,
      );
      json(res, 200, {
        ref: this.refJson(this.store.get("SELECT * FROM refs WHERE id = ?", id!)!),
      });
    });
    r("DELETE", "/api/refs/:id", "admin", (_req, res, _ctx, [id]) => {
      this.store.run("DELETE FROM refs WHERE id = ?", id!);
      json(res, 200, { ok: true });
    });

    // ---- tracks (a singer's recording of one voice) ----
    r("POST", "/api/projects/:id/tracks", "singer", async (req, res, ctx, [pid]) => {
      const p = this.project(pid!);
      const b = await readJson<{ piste?: string; singerId?: string; label?: string }>(req);
      const meta = JSON.parse(String(p.meta)) as Meta;
      const piste = String(b.piste ?? "");
      if (!meta.pistes.some((x) => x.id === piste)) fail(400, "Voix inconnue");
      const singerId = ctx.admin && b.singerId ? String(b.singerId) : ctx.singerId;
      if (!singerId || !this.singer(singerId)) fail(400, "Nom inconnu");
      const id = newId("t");
      const comp: Comp = { segments: [], fadeMs: 20 };
      this.store.run(
        "INSERT INTO tracks(id, project_id, singer_id, piste, label, comp, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        pid!,
        singerId!,
        piste,
        clean(b.label, 40),
        JSON.stringify(comp),
        now(),
        now(),
      );
      json(res, 201, { track: this.trackJson(this.track(id), true) });
    });
    r("PATCH", "/api/tracks/:id", "singer", async (req, res, ctx, [id]) => {
      const t = this.ownTrack(id!, ctx);
      const b = await readJson<{ comp?: Comp; piste?: string; label?: string }>(req);
      if (b.label !== undefined)
        this.store.run("UPDATE tracks SET label = ? WHERE id = ?", clean(b.label, 40), id!);
      if (b.comp !== undefined) {
        this.store.run(
          "UPDATE tracks SET comp = ?, updated_at = ? WHERE id = ?",
          JSON.stringify(this.checkComp(b.comp, t)),
          now(),
          id!,
        );
      }
      if (b.piste !== undefined) {
        const meta = JSON.parse(String(this.project(String(t.project_id)).meta)) as Meta;
        if (!meta.pistes.some((x) => x.id === b.piste)) fail(400, "Voix inconnue");
        this.store.run(
          "UPDATE tracks SET piste = ?, updated_at = ? WHERE id = ?",
          String(b.piste),
          now(),
          id!,
        );
      }
      json(res, 200, { track: this.trackJson(this.track(id!), true) });
    });
    r("DELETE", "/api/tracks/:id", "singer", (_req, res, ctx, [id]) => {
      this.ownTrack(id!, ctx);
      this.store.run("UPDATE tracks SET deleted = 1, updated_at = ? WHERE id = ?", now(), id!);
      json(res, 200, { ok: true });
    });

    // ---- takes ----
    r("POST", "/api/tracks/:id/takes", "singer", async (req, res, ctx, [tid], q) => {
      const t = this.ownTrack(tid!, ctx);
      const p = this.project(String(t.project_id));
      const id = newId("k");
      const file = this.path(String(p.id), "takes", `${id}.wav`);
      await receiveFile(req, file, TAKE_MAX);
      this.checkVoiceWav(file, Number(p.sample_rate));
      const w = this.wav(file);
      const source = ["rec", "import", "seed", "copy"].includes(q.get("source") ?? "")
        ? q.get("source")!
        : "rec";
      const lat = q.get("latencyMs");
      const from = q.get("from") ?? "";
      const parent =
        from && this.store.get("SELECT id FROM takes WHERE id = ? AND track_id = ?", from, tid!)
          ? from
          : "";
      // the sender, when it is not the track's own singer (an admin, or the mixer's API token)
      const by = ctx.api ? "api" : ctx.singerId && ctx.singerId !== t.singer_id ? ctx.singerId : "";
      this.store.run(
        `INSERT INTO takes(id, track_id, n, start_frame, frames, file, source, latency_ms, label, created_at, capture, added_by, parent)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        tid!,
        this.store.next("takes", "track_id", tid!),
        int(q.get("startFrame") ?? 0, "startFrame"),
        w.frames,
        `${id}.wav`,
        source,
        lat === null ? null : Number(lat) || 0,
        clean(q.get("label"), 60),
        now(),
        (q.get("capture") ?? "").slice(0, 1500),
        by,
        parent,
      );
      this.store.run("UPDATE tracks SET updated_at = ? WHERE id = ?", now(), tid!);
      json(res, 201, {
        take: this.takeJson(this.store.get("SELECT * FROM takes WHERE id = ?", id)!),
      });
    });
    r("PATCH", "/api/takes/:id", "singer", async (req, res, ctx, [id]) => {
      const k =
        this.store.get("SELECT * FROM takes WHERE id = ? AND deleted = 0", id!) ??
        fail(404, "Prise inconnue");
      this.ownTrack(String(k.track_id), ctx);
      const b = await readJson<{ startFrame?: number; label?: string; archived?: boolean }>(req);
      // archiving only tidies the list: what is heard does not change, so the track is not "modified"
      if (typeof b.archived === "boolean")
        this.store.run("UPDATE takes SET archived = ? WHERE id = ?", b.archived ? 1 : 0, id!);
      if (b.startFrame !== undefined)
        this.store.run(
          "UPDATE takes SET start_frame = ? WHERE id = ?",
          int(b.startFrame, "startFrame"),
          id!,
        );
      if (b.label !== undefined)
        this.store.run("UPDATE takes SET label = ? WHERE id = ?", clean(b.label, 60), id!);
      if (b.startFrame !== undefined || b.label !== undefined)
        this.store.run("UPDATE tracks SET updated_at = ? WHERE id = ?", now(), String(k.track_id));
      json(res, 200, {
        take: this.takeJson(this.store.get("SELECT * FROM takes WHERE id = ?", id!)!),
      });
    });
    r("DELETE", "/api/takes/:id", "singer", (_req, res, ctx, [id]) => {
      const k =
        this.store.get("SELECT * FROM takes WHERE id = ?", id!) ?? fail(404, "Prise inconnue");
      this.ownTrack(String(k.track_id), ctx);
      this.store.run("UPDATE takes SET deleted = 1 WHERE id = ?", id!);
      this.store.run("UPDATE tracks SET updated_at = ? WHERE id = ?", now(), String(k.track_id));
      json(res, 200, { ok: true });
    });

    // ---- validated versions ----
    r("POST", "/api/tracks/:id/versions", "singer", async (req, res, ctx, [tid], q) => {
      const t = this.ownTrack(tid!, ctx);
      const p = this.project(String(t.project_id));
      const id = newId("v");
      const file = this.path(String(p.id), "versions", `${id}.wav`);
      if (q.get("render") === "1") {
        // the server renders the comp from the takes it already has: nothing big to upload from a phone
        const b = await readJson<{ comp?: Comp }>(req);
        if (b.comp !== undefined) {
          this.store.run(
            "UPDATE tracks SET comp = ?, updated_at = ? WHERE id = ?",
            JSON.stringify(this.checkComp(b.comp, t)),
            now(),
            tid!,
          );
          Object.assign(t, this.track(tid!));
        }
        const comp = JSON.parse(String(t.comp)) as Comp;
        if (!comp.segments.length) fail(400, "Rien à valider : le montage est vide");
        const takes = new Map<string, TakeAudio>();
        for (const k of this.store.all(
          "SELECT * FROM takes WHERE track_id = ? AND deleted = 0",
          tid!,
        ))
          if (comp.segments.some((s) => s.take === k.id))
            takes.set(String(k.id), {
              startFrame: Number(k.start_frame),
              data: readMono24(this.path(String(p.id), "takes", String(k.file))),
            });
        const rate = Number(p.sample_rate);
        const out = renderComp(comp, takes, Number(p.frames), rate);
        writeFileSync(`${file}.part`, encodeMono24(out, rate));
        renameSync(`${file}.part`, file);
      } else {
        await receiveFile(req, file, TAKE_MAX);
        this.checkVoiceWav(file, Number(p.sample_rate));
      }
      this.store.run(
        "INSERT INTO versions(id, track_id, n, file, frames, comp, note, created_at, processed) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        tid!,
        this.store.next("versions", "track_id", tid!),
        `${id}.wav`,
        this.wav(file).frames,
        String(t.comp),
        clean(q.get("note"), 300),
        now(),
        q.get("processed") === "1" ? 1 : 0,
      );
      json(res, 201, { track: this.trackJson(this.track(tid!), true) });
    });
    // mark a version as already processed elsewhere (heard without the listening effects), or not
    r("PATCH", "/api/versions/:id", "singer", async (req, res, ctx, [id]) => {
      const v =
        this.store.get("SELECT * FROM versions WHERE id = ?", id!) ?? fail(404, "Version inconnue");
      this.ownTrack(String(v.track_id), ctx);
      const b = await readJson<{ processed?: boolean }>(req);
      if (typeof b.processed === "boolean")
        this.store.run("UPDATE versions SET processed = ? WHERE id = ?", b.processed ? 1 : 0, id!);
      json(res, 200, { track: this.trackJson(this.track(String(v.track_id)), true) });
    });
    r("DELETE", "/api/versions/:id", "singer", (_req, res, ctx, [id]) => {
      const v =
        this.store.get("SELECT * FROM versions WHERE id = ?", id!) ?? fail(404, "Version inconnue");
      this.ownTrack(String(v.track_id), ctx);
      this.store.run("UPDATE versions SET revoked = 1 WHERE id = ?", id!);
      json(res, 200, { track: this.trackJson(this.track(String(v.track_id)), true) });
    });

    // ---- main mixes (mixer API) ----
    r("POST", "/api/projects/:id/mixes", "admin", async (req, res, _ctx, [pid], q) => {
      this.project(pid!);
      const id = newId("m");
      const file = this.path(pid!, "mixes", `${id}.wav`);
      await receiveFile(req, file, REF_MAX);
      const w = this.wav(file);
      const versions = (q.get("versions") ?? "")
        .split(",")
        .filter((x) => /^[A-Za-z0-9_-]+$/.test(x));
      this.store.run(
        "INSERT INTO mixes(id, project_id, n, file, frames, notes, versions, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        pid!,
        this.store.next("mixes", "project_id", pid!),
        `${id}.wav`,
        w.frames,
        clean(q.get("notes"), 2000),
        JSON.stringify(versions),
        now(),
      );
      json(res, 201, {
        mix: this.mixJson(this.store.get("SELECT * FROM mixes WHERE id = ?", id)!),
      });
    });
    r("DELETE", "/api/mixes/:id", "admin", (_req, res, _ctx, [id]) => {
      this.store.run("DELETE FROM mixes WHERE id = ?", id!);
      json(res, 200, { ok: true });
    });

    // ---- media ----
    r("GET", "/api/media/ref/:id", "singer", async (req, res, _ctx, [id], q) => {
      const x = this.store.get("SELECT * FROM refs WHERE id = ?", id!) ?? fail(404, "Introuvable");
      const p = this.project(String(x.project_id));
      const ext = String(x.file).split(".").pop();
      await this.sendMedia(
        req,
        res,
        this.path(String(x.project_id), "refs", String(x.file)),
        q,
        attach(q, `${p.title} - ${x.name}.${ext}`),
      );
    });
    r("GET", "/api/media/take/:id", "singer", async (req, res, ctx, [id], q) => {
      const k = this.store.get("SELECT * FROM takes WHERE id = ?", id!) ?? fail(404, "Introuvable");
      const t = this.ownTrack(String(k.track_id), ctx, true);
      // Title_Voice_Singer_priseNN: the take as recorded (WAV 24-bit mono, lossless); with
      // ?aligned=1, preceded by silence so that it starts at the beginning of the song (drop it at
      // bar 1 / 0:00 in a DAW and it lines up with the guides)
      const aligned = !!q.get("aligned");
      const name = `${this.takeFileName(t, k)}${aligned ? "" : "_brut"}.wav`;
      if (aligned) {
        const e =
          this.padded(
            name,
            this.path(String(t.project_id), "takes", String(k.file)),
            Number(k.start_frame),
          ) ?? fail(404, "Fichier introuvable");
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": String(e.size),
          "Cache-Control": "no-store",
          ...attach(new URLSearchParams({ download: "1" }), name),
        });
        await pipeline(Readable.from(e.open()), res);
        return;
      }
      await this.sendMedia(
        req,
        res,
        this.path(String(t.project_id), "takes", String(k.file)),
        q,
        attach(q, name),
      );
    });
    r("GET", "/api/media/version/:id", "singer", async (req, res, _ctx, [id], q) => {
      const v =
        this.store.get("SELECT * FROM versions WHERE id = ?", id!) ?? fail(404, "Introuvable");
      const t = this.track(String(v.track_id));
      await this.sendMedia(
        req,
        res,
        this.path(String(t.project_id), "versions", String(v.file)),
        q,
        attach(q, `${this.trackName(t)} v${v.n}.wav`),
      );
    });
    r("GET", "/api/media/mix/:id", "singer", async (req, res, _ctx, [id], q) => {
      const m = this.store.get("SELECT * FROM mixes WHERE id = ?", id!) ?? fail(404, "Introuvable");
      const p = this.project(String(m.project_id));
      await this.sendMedia(
        req,
        res,
        this.path(String(m.project_id), "mixes", String(m.file)),
        q,
        attach(q, `${p.title} - mix ${m.n}.wav`),
      );
    });

    // ---- export of a track's takes for a DAW (Logic...) ----
    r("GET", "/api/tracks/:id/export", "singer", async (req, res, ctx, [id], q) => {
      // archived takes stay out (`?archives=1` brings them in), except those the comp uses
      const archives = q.get("archives") === "1";
      if (q.get("format") === "logic") await this.exportTrackLogic(res, id!, ctx, archives);
      else await this.exportTrack(res, id!, ctx, archives, langOf(req));
    });
    // ---- the whole song as a Logic Pro project: guides, validated voices, last mix, notes ----
    // `?since=<download id>` or `?after=<ms>`: only the voices changed since (to add to a project
    // already worked on in Logic with File > Import > Logic Projects). Each download is remembered
    // per person, so the next one can say what changed.
    r("GET", "/api/projects/:id/logic", "singer", async (_req, res, ctx, [pid], q) => {
      await this.exportProjectLogic(res, pid!, ctx, this.logicSince(pid!, ctx, q));
    });
    r("GET", "/api/projects/:id/logic/changes", "singer", (_req, res, ctx, [pid], q) => {
      this.project(pid!);
      const last = this.lastLogicDl(pid!, ctx);
      const since = this.logicSince(
        pid!,
        ctx,
        q.has("after") || !last ? q : new URLSearchParams("since=last"),
      );
      json(res, 200, {
        last: last ? { id: String(last.id), at: Number(last.created_at) } : null,
        since: since ? { id: since.id, at: since.at } : null,
        changed: since ? this.logicChanges(pid!, since) : [],
      });
    });
    // ---- a singer's own listening mix (faders, pans, mutes, effects, master), kept for any browser ----
    r("GET", "/api/projects/:id/mymix", "singer", (_req, res, ctx, [pid]) => {
      this.project(pid!);
      const row = ctx.singerId
        ? this.store.get(
            "SELECT * FROM mixconfs WHERE project_id = ? AND singer_id = ?",
            pid!,
            ctx.singerId,
          )
        : null;
      json(
        res,
        200,
        row ? { ...JSON.parse(String(row.data)), updatedAt: Number(row.updated_at) } : null,
      );
    });
    r("PUT", "/api/projects/:id/mymix", "singer", async (req, res, ctx, [pid]) => {
      this.project(pid!);
      if (!ctx.singerId) fail(409, "Choisis ton nom");
      const b = await readJson<{ lanes?: unknown; master?: unknown }>(req);
      const data = JSON.stringify({ lanes: b.lanes ?? {}, master: b.master ?? {} });
      if (data.length > 200_000) fail(413, "Mix trop gros");
      const at = now();
      this.store.run(
        `INSERT INTO mixconfs(project_id, singer_id, data, updated_at) VALUES(?, ?, ?, ?)
         ON CONFLICT(project_id, singer_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
        pid!,
        ctx.singerId,
        data,
        at,
      );
      json(res, 200, { updatedAt: at });
    });
    // ---- Logic Pro lab: test files to try in Logic, projects sent back from Logic ----
    // Off unless configured (POPRECORD_LOGIC_LAB or `logicLab` in config.json): "off" (404),
    // "key" (admin, or the lab link /debug/logicx?k=…), "open" (anyone; publishing/editing tests
    // still needs the admin).
    const labMode = () => process.env.POPRECORD_LOGIC_LAB || this.auth.secrets().logicLab || "off";
    const labOn = () => {
      if (!["key", "open"].includes(labMode())) fail(404, "Route inconnue");
    };
    const labOk = (ctx: Ctx, q: URLSearchParams) => {
      labOn();
      if (!(labMode() === "open" || ctx.admin || q.get("k") === lab.key()))
        fail(403, "Lien du labo invalide");
    };
    r("GET", "/api/debug/logicx/key", "admin", (_req, res) => {
      labOn();
      json(res, 200, { key: lab.key() });
    });
    r("GET", "/api/debug/logicx", "none", (_req, res, ctx, _p, q) => {
      labOk(ctx, q);
      lab.list(res);
    });
    r("POST", "/api/debug/logicx/tests", "admin", (req, res, _ctx, _p, q) => {
      labOn();
      return lab.add(req, res, "test", q);
    });
    r("POST", "/api/debug/logicx/uploads", "none", (req, res, ctx, _p, q) => {
      labOk(ctx, q);
      return lab.add(req, res, "upload", q);
    });
    // ---- /logic: a public page to send a Logic project back (address typed by hand, no key) ----
    // Sending only: nothing is listed or downloaded there; the file lands in the lab's uploads.
    r("POST", "/api/logic-upload", "none", async (req, res, _ctx, _p, q) => {
      labOn();
      const len = Number(req.headers["content-length"]);
      if (!Number.isFinite(len) || len <= 0) fail(411, "Taille du fichier inconnue");
      if (len > 2048 * MB) fail(413, "Fichier trop gros (2 Go au plus)");
      // and never fill the disk the takes live on: keep 3 GB free
      const fs = statfsSync(dataDir);
      if (
        fs.bavail * fs.bsize - len < 3 * 1024 * MB ||
        lab.uploadsSize() + len > LOGIC_UPLOAD_QUOTA
      )
        fail(507, "Plus de place pour les projets envoyés : préviens l'admin");
      const who = String(q.get("who") ?? "").slice(0, 60);
      const note = String(q.get("note") ?? "").slice(0, 2000);
      const p = new URLSearchParams({
        name: String(q.get("name") ?? ""),
        note: `Envoyé par ${who || "?"} via /logic${note ? ` : ${note}` : ""}`,
      });
      await lab.add(req, res, "upload", p);
    });
    r("GET", "/api/debug/logicx/:id", "none", (req, res, ctx, [id], q) => {
      labOk(ctx, q);
      lab.send(req, res, id!);
    });
    r("PATCH", "/api/debug/logicx/:id", "admin", async (req, res, _ctx, [id]) => {
      labOn();
      lab.patch(res, id!, await readJson(req));
    });
    r("DELETE", "/api/debug/logicx/:id", "none", (_req, res, ctx, [id], q) => {
      labOk(ctx, q);
      lab.remove(res, id!, !!ctx.admin);
    });
    // ---- tutorial videos (/tutos): a public page; <data>/tutos holds index.json and the media ----
    const tutos = join(dataDir, "tutos");
    // route parameters take no dots: a file is /api/tutos/<name>.<ext>
    const tutoFile = (name: string | undefined, ext: string | undefined) => {
      if (!name || !ext || name.length > 80 || ext.length > 8) fail(400, "Nom de fichier invalide");
      return join(tutos, `${name}.${ext}`);
    };
    r("GET", "/api/tutos", "none", (_req, res) => {
      const f = join(tutos, "index.json");
      json(res, 200, existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { episodes: [] });
    });
    r("GET", "/api/tutos/:name\\.:ext", "none", (req, res, _ctx, [name, ext]) =>
      sendFile(req, res, tutoFile(name, ext), "public, max-age=300"),
    );
    r("PUT", "/api/tutos/:name\\.:ext", "admin", async (req, res, _ctx, [name, ext]) => {
      mkdirSync(tutos, { recursive: true });
      const size = await receiveFile(req, tutoFile(name, ext), 300 * MB);
      json(res, 200, { ok: true, size });
    });
    // ---- mic test page (/test-micro.html): each step's WAV and report, kept for the admin ----
    // <data>/debug/mictest/<singer>-<run>-<step>.{wav,json}; never shown in the app.
    const mictest = join(dataDir, "debug", "mictest");
    r("POST", "/api/mictest", "singer", async (req, res, ctx, _p, q) => {
      mkdirSync(mictest, { recursive: true });
      const step = (q.get("step") ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 12) || "x";
      const kind = q.get("kind") === "json" ? "json" : "wav";
      const run = (q.get("run") ?? "").replace(/\D/g, "").slice(0, 14) || String(Date.now());
      const dest = join(mictest, `${ctx.singerId}-${run}-${step}.${kind}`);
      const size = await receiveFile(req, dest, kind === "json" ? 200_000 : 40 * MB);
      json(res, 200, { ok: true, size });
    });
    // ---- every singer: guides, validated voices and the last mix of a project, all from the song's start ----
    r("GET", "/api/projects/:id/stems", "singer", async (req, res, _ctx, [pid]) => {
      await this.exportStems(res, pid!, langOf(req));
    });
  }

  // ---------- helpers ----------
  /** A WAV file re-written to start at frame 0 of the project (silence before, head cut if negative). */
  /** A WAV file re-written to start at frame 0 of the project (silence before, head cut if negative). */
  private padded(name: string, file: string, start: number): ZipEntry | null {
    let w: WavInfo;
    try {
      w = readWavInfo(file);
    } catch {
      return null;
    }
    const block = (w.bits / 8) * w.channels;
    const pad = Math.max(0, start) * block;
    const skip = Math.min(w.frames, Math.max(0, -start)) * block;
    const body = w.frames * block - skip;
    const header = wavHeader(w.channels, w.rate, w.bits, pad + body, w.format === 3);
    return {
      name,
      size: header.length + pad + body,
      open: async function* () {
        yield header;
        for (let left = pad; left > 0; left -= ZERO.length)
          yield ZERO.subarray(0, Math.min(left, ZERO.length));
        if (body > 0)
          yield* createReadStream(file, {
            start: w.dataOffset + skip,
            end: w.dataOffset + skip + body - 1,
          }) as AsyncIterable<Buffer>;
      },
    };
  }
  /** "Title_Voice (label)_Singer_prise03" (+ "_label" for a labelled take) */
  private takeFileName(t: Row, k: Row): string {
    const p = this.project(String(t.project_id));
    const meta = JSON.parse(String(p.meta)) as Meta;
    const piste = meta.pistes.find((x) => x.id === t.piste)?.name ?? String(t.piste);
    const singer = this.singer(String(t.singer_id))?.name ?? "?";
    const parts = [p.title, `${piste}${t.label ? ` (${t.label})` : ""}`, singer];
    parts.push(`prise${String(k.n).padStart(2, "0")}`);
    if (String(k.label)) parts.push(String(k.label));
    return fileName(parts.map((x) => String(x).replace(/_/g, " ")).join("_")).slice(0, 180);
  }
  /** "Title - Voice (label) - Singer" */
  private trackName(t: Row): string {
    const p = this.project(String(t.project_id));
    const meta = JSON.parse(String(p.meta)) as Meta;
    const piste = meta.pistes.find((x) => x.id === t.piste)?.name ?? String(t.piste);
    const singer = this.singer(String(t.singer_id))?.name ?? "?";
    return `${p.title} - ${piste}${t.label ? ` (${t.label})` : ""} - ${singer}`;
  }
  private async exportStems(
    res: ServerResponse,
    pid: string,
    lang: "fr" | "en" = "fr",
  ): Promise<void> {
    const en = lang === "en";
    const p = this.project(pid);
    const root = fileName(`${p.title} - stems`);
    const rate = Number(p.sample_rate);
    const entries: ZipEntry[] = [];
    const skipped: string[] = [];
    for (const x of this.store.all(
      "SELECT * FROM refs WHERE project_id = ? ORDER BY sort, created_at",
      pid,
    )) {
      const file = this.path(pid, "refs", String(x.file));
      const ext = String(x.file).split(".").pop();
      const e =
        ext === "wav"
          ? this.padded(
              `${root}/Guides/${fileName(String(x.name))}.wav`,
              file,
              Number(x.start_frame),
            )
          : Number(x.start_frame) === 0 && existsSync(file)
            ? fileEntry(`${root}/Guides/${fileName(String(x.name))}.${ext}`, file)
            : null;
      if (e) entries.push(e);
      else skipped.push(String(x.name));
    }
    for (const t of this.store.all(
      "SELECT * FROM tracks WHERE project_id = ? AND deleted = 0 ORDER BY created_at",
      pid,
    )) {
      const v = this.store.get(
        "SELECT * FROM versions WHERE track_id = ? AND revoked = 0 ORDER BY n DESC LIMIT 1",
        String(t.id),
      );
      if (!v) continue;
      const name = this.trackName(t).slice(String(p.title).length + 3);
      const e = this.padded(
        `${root}/${en ? "Validated voices" : "Voix validées"}/${fileName(name)} v${v.n}.wav`,
        this.path(pid, "versions", String(v.file)),
        0,
      );
      if (e) entries.push(e);
    }
    const mix = this.store.get(
      "SELECT * FROM mixes WHERE project_id = ? ORDER BY n DESC LIMIT 1",
      pid,
    );
    if (mix) {
      const e = this.padded(
        `${root}/Mix ${mix.n}.wav`,
        this.path(pid, "mixes", String(mix.file)),
        0,
      );
      if (e) entries.push(e);
    }
    const readme = Buffer.from(
      (en
        ? [
            `${p.title} — stems`,
            "",
            `Every file starts at the very start of the song (${rate} Hz): placed at the start`,
            "of a project (Logic, Audacity, GarageBand...), they line up with each other.",
            "",
            "  Guides/            the working tracks (record, its voices, notes of each voice, click...)",
            "  Validated voices/  the latest validated version of each singer",
            mix ? `  Mix ${mix.n}.wav          the latest main mix` : "",
            "",
            skipped.length ? `Not included (offset and not WAV): ${skipped.join(", ")}` : "",
          ]
        : [
            `${p.title} — stems`,
            "",
            `Tous les fichiers commencent au tout début du morceau (${rate} Hz) : posés au début`,
            "d'un projet (Logic, Audacity, GarageBand...), ils sont calés entre eux.",
            "",
            "  Guides/          les pistes de travail (disque, voix du disque, notes de chaque voix, clic...)",
            "  Voix validées/   la dernière version validée de chaque chanteur",
            mix ? `  Mix ${mix.n}.wav        le dernier mix principal` : "",
            "",
            skipped.length ? `Non inclus (décalés et pas en WAV) : ${skipped.join(", ")}` : "",
          ]
      ).join("\r\n"),
      "utf8",
    );
    entries.unshift({
      name: `${root}/${en ? "README" : "LISEZMOI"}.txt`,
      size: readme.length,
      open: async function* () {
        yield readme;
      },
    });
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Length": zipSize(entries),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(root + ".zip")}`,
      "Cache-Control": "no-store",
    });
    await writeZip(res, entries);
    res.end();
  }
  private path(pid: string, kind: string, file: string): string {
    const dir = join(this.media, pid, kind);
    mkdirSync(dir, { recursive: true });
    return join(dir, file);
  }
  /** Sends a WAV, or its FLAC copy when the client asks (?f=flac) and flac is available. */
  private async sendMedia(
    req: IncomingMessage,
    res: ServerResponse,
    file: string,
    q: URLSearchParams,
    extra: Record<string, string> = {},
  ): Promise<void> {
    if (q.get("f") === "flac" && file.endsWith(".wav") && (await flacOf(file)))
      return sendFile(req, res, file.replace(/\.wav$/, ".flac"), IMMUTABLE, extra);
    sendFile(req, res, file, IMMUTABLE, extra);
  }
  private wav(file: string): WavInfo {
    try {
      return readWavInfo(file);
    } catch (e) {
      unlinkSync(file);
      return fail(400, (e as Error).message);
    }
  }
  /** Takes and versions: mono 24-bit PCM at the project rate (what the app writes). */
  private checkVoiceWav(file: string, rate: number): void {
    const w = this.wav(file);
    if (w.format !== 1 || w.bits !== 24 || w.channels !== 1 || w.rate !== rate) {
      unlinkSync(file);
      fail(400, `Format attendu : WAV mono 24 bits ${rate} Hz`);
    }
  }
  private singer(id: string): { id: string; name: string; color: string; admin: boolean } | null {
    const s = this.store.get("SELECT id, name, color, admin FROM singers WHERE id = ?", id);
    return s
      ? {
          id: String(s.id),
          name: String(s.name),
          color: String(s.color || "#6a6a7c"),
          admin: !!s.admin,
        }
      : null;
  }
  private freeColor(): string {
    const used = new Set(
      this.store.all("SELECT color FROM singers").map((r) => String(r.color).toLowerCase()),
    );
    return PALETTE.find((c) => !used.has(c)) ?? PALETTE[used.size % PALETTE.length]!;
  }
  private project(id: string): Row {
    return this.store.get("SELECT * FROM projects WHERE id = ?", id) ?? fail(404, "Projet inconnu");
  }
  private track(id: string): Row {
    return (
      this.store.get("SELECT * FROM tracks WHERE id = ? AND deleted = 0", id) ??
      fail(404, "Piste inconnue")
    );
  }
  /** A track the caller may change (owner or admin); `read` also lets them read its takes. */
  private ownTrack(id: string, ctx: Ctx, _read = false): Row {
    const t = this.track(id);
    if (!ctx.admin && t.singer_id !== ctx.singerId) fail(403, "Ce n'est pas ta piste");
    return t;
  }
  private checkMeta(m: Meta): Meta {
    const pistes = (Array.isArray(m.pistes) ? m.pistes : []).map((x) => ({
      id: clean(x.id, 40).replace(/[^A-Za-z0-9_-]/g, "") || newId("v"),
      name: clean(x.name, 60) || "Voix",
      ...(x.guide ? { guide: clean(x.guide, 40) } : {}),
      ...(x.color ? { color: clean(x.color, 20) } : {}),
      ...(Array.isArray(x.notes)
        ? {
            notes: x.notes
              .slice(0, 20000)
              .map(
                (n) =>
                  [
                    Math.max(0, Math.round(Number(n[0]) || 0)),
                    Math.max(0, Math.min(127, Math.round(Number(n[1]) || 0))),
                  ] as [number, number],
              )
              .sort((a, b) => a[0] - b[0]),
          }
        : {}),
    }));
    const markers = (Array.isArray(m.markers) ? m.markers : []).map((x) => ({
      frame: Math.max(0, Math.round(Number(x.frame) || 0)),
      label: clean(x.label, 40),
    }));
    const out: Meta = { pistes, markers };
    if (m.bpm) out.bpm = Number(m.bpm);
    if (m.beatsPerBar) out.beatsPerBar = Math.round(Number(m.beatsPerBar));
    if (m.beatFrame !== undefined) out.beatFrame = Math.round(Number(m.beatFrame));
    if (Number(m.bonusFrom) > 0) out.bonusFrom = Math.round(Number(m.bonusFrom));
    if (Array.isArray(m.beats) && m.beats.length)
      out.beats = m.beats
        .slice(0, 20000)
        .map((b) => ({ frame: Math.max(0, Math.round(Number(b.frame) || 0)), acc: !!b.acc }))
        .sort((a, b) => a.frame - b.frame);
    if (m.notes) out.notes = clean(m.notes, 4000);
    return out;
  }
  private checkComp(c: Comp, t: Row): Comp {
    const takes = new Set(
      this.store
        .all("SELECT id FROM takes WHERE track_id = ? AND deleted = 0", String(t.id))
        .map((x) => String(x.id)),
    );
    const segs = (Array.isArray(c.segments) ? c.segments : [])
      .map((s) => ({
        take: String(s.take),
        start: Math.round(Number(s.start)),
        end: Math.round(Number(s.end)),
      }))
      .filter(
        (s) =>
          takes.has(s.take) &&
          Number.isFinite(s.start) &&
          Number.isFinite(s.end) &&
          s.end > s.start,
      )
      .sort((a, b) => a.start - b.start);
    const fadeMs = Math.min(500, Math.max(0, Number(c.fadeMs) || 0));
    return { segments: segs.slice(0, 2000), fadeMs };
  }

  // ---------- JSON views ----------
  private projectJson(p: Row) {
    return {
      id: String(p.id),
      title: String(p.title),
      sampleRate: Number(p.sample_rate),
      frames: Number(p.frames),
      meta: JSON.parse(String(p.meta)) as Meta,
      archived: !!p.archived,
    };
  }
  private refJson(x: Row) {
    return {
      id: String(x.id),
      name: String(x.name),
      kind: String(x.kind),
      startFrame: Number(x.start_frame),
      frames: Number(x.frames),
      channels: Number(x.channels),
      gainDb: Number(x.gain_db),
      muted: !!x.muted,
      sort: Number(x.sort),
      url: `/api/media/ref/${x.id}`,
    };
  }
  private takeJson(k: Row) {
    return {
      id: String(k.id),
      n: Number(k.n),
      startFrame: Number(k.start_frame),
      frames: Number(k.frames),
      source: String(k.source),
      latencyMs: k.latency_ms == null ? null : Number(k.latency_ms),
      label: String(k.label),
      createdAt: Number(k.created_at),
      addedBy: !k.added_by
        ? null
        : k.added_by === "api"
          ? "mixeur"
          : (this.singer(String(k.added_by))?.name ?? "?"),
      parent: String(k.parent ?? "") || null,
      archived: !!k.archived,
      url: `/api/media/take/${k.id}`,
    };
  }
  private versionJson(v: Row) {
    return {
      id: String(v.id),
      n: Number(v.n),
      frames: Number(v.frames),
      note: String(v.note),
      comp: JSON.parse(String(v.comp)) as Comp,
      createdAt: Number(v.created_at),
      processed: !!v.processed,
      url: `/api/media/version/${v.id}`,
    };
  }
  private mixJson(m: Row) {
    return {
      id: String(m.id),
      n: Number(m.n),
      frames: Number(m.frames),
      notes: String(m.notes),
      versions: JSON.parse(String(m.versions)) as string[],
      createdAt: Number(m.created_at),
      url: `/api/media/mix/${m.id}`,
    };
  }
  private trackJson(t: Row, withTakes: boolean) {
    const versions = this.store
      .all("SELECT * FROM versions WHERE track_id = ? AND revoked = 0 ORDER BY n", String(t.id))
      .map((v) => this.versionJson(v));
    return {
      id: String(t.id),
      singer: this.singer(String(t.singer_id)) ?? {
        id: String(t.singer_id),
        name: "?",
        color: "#6a6a7c",
        admin: false,
      },
      piste: String(t.piste),
      label: String(t.label ?? ""),
      comp: JSON.parse(String(t.comp)) as Comp,
      createdAt: Number(t.created_at),
      updatedAt: Number(t.updated_at),
      versions,
      takes: withTakes
        ? this.store
            .all("SELECT * FROM takes WHERE track_id = ? AND deleted = 0 ORDER BY n", String(t.id))
            .map((k) => this.takeJson(k))
        : null,
    };
  }
  /**
   * Project with what the caller may see: everyone's validated versions; the caller's own tracks
   * with their takes; admins (and the mixer) see every track with its takes (work in progress).
   */
  private projectFull(id: string, ctx: Ctx) {
    const p = this.project(id);
    const tracks = this.store
      .all("SELECT * FROM tracks WHERE project_id = ? AND deleted = 0 ORDER BY created_at", id)
      .map((t) => {
        const mine = t.singer_id === ctx.singerId;
        return { ...this.trackJson(t, mine || ctx.admin), mine };
      })
      .filter((t) => t.mine || ctx.admin || t.versions.length > 0);
    return {
      project: this.projectJson(p),
      refs: this.store
        .all("SELECT * FROM refs WHERE project_id = ? ORDER BY sort, created_at", id)
        .map((x) => this.refJson(x)),
      tracks,
      mixes: this.store
        .all("SELECT * FROM mixes WHERE project_id = ? ORDER BY n", id)
        .map((m) => this.mixJson(m)),
    };
  }

  // ---------- export ----------
  /** The takes an export carries, and how many archived ones stay out of it. */
  private exportTakes(t: Row, archives: boolean): { takes: Row[]; left: number } {
    const all = this.store.all(
      "SELECT * FROM takes WHERE track_id = ? AND deleted = 0 ORDER BY n",
      String(t.id),
    );
    const used = new Set((JSON.parse(String(t.comp)) as Comp).segments.map((s) => s.take));
    const takes = all.filter((k) => archives || !k.archived || used.has(String(k.id)));
    return { takes, left: all.length - takes.length };
  }
  private async exportTrack(
    res: ServerResponse,
    id: string,
    ctx: Ctx,
    archives: boolean,
    lang: "fr" | "en" = "fr",
  ): Promise<void> {
    const en = lang === "en";
    const t = this.ownTrack(id, ctx, true);
    const p = this.project(String(t.project_id));
    const meta = JSON.parse(String(p.meta)) as Meta;
    const piste = meta.pistes.find((x) => x.id === t.piste)?.name ?? String(t.piste);
    const singer = this.singer(String(t.singer_id))?.name ?? "?";
    const root = fileName(`${p.title} - ${piste}${t.label ? ` (${t.label})` : ""} - ${singer}`);
    const rate = Number(p.sample_rate);
    const entries: ZipEntry[] = [];
    const padded = (name: string, file: string, start: number) => this.padded(name, file, start);
    const { takes, left } = this.exportTakes(t, archives);
    for (const k of takes) {
      const label = String(k.label) ? ` - ${fileName(String(k.label))}` : "";
      const e = padded(
        `${root}/${en ? "Takes/Take" : "Prises/Prise"} ${String(k.n).padStart(2, "0")}${label}.wav`,
        this.path(String(p.id), "takes", String(k.file)),
        Number(k.start_frame),
      );
      if (e) entries.push(e);
    }
    const v = this.store.get(
      "SELECT * FROM versions WHERE track_id = ? AND revoked = 0 ORDER BY n DESC LIMIT 1",
      id,
    );
    if (v) {
      const e = padded(
        `${root}/${en ? "Validated version" : "Version validée"} v${v.n}.wav`,
        this.path(String(p.id), "versions", String(v.file)),
        0,
      );
      if (e) entries.push(e);
    }
    const skipped: string[] = [];
    for (const x of this.store.all(
      "SELECT * FROM refs WHERE project_id = ? ORDER BY sort, created_at",
      String(p.id),
    )) {
      const e = String(x.file).endsWith(".wav")
        ? padded(
            `${root}/Guides/${fileName(String(x.name))}.wav`,
            this.path(String(p.id), "refs", String(x.file)),
            Number(x.start_frame),
          )
        : null;
      if (e) entries.push(e);
      else skipped.push(String(x.name));
    }
    const readme = Buffer.from(
      (en
        ? [
            `${p.title} — ${piste} — ${singer}`,
            "",
            `Every file starts at the very start of the song (${rate} Hz, 24-bit):`,
            "placed at the start of a project, they line up with each other and with the guides.",
            "",
            "In Logic Pro:",
            `  1. New empty project, sample rate ${rate / 1000} kHz`,
            "     (File > Project Settings > Audio).",
            "  2. Drag the takes (Takes folder) onto one track, keeping the start of the region",
            "     at the very start of the project (position 1 1 1 1): Logic makes a take",
            "     folder of them. The guides on other tracks, at the same place.",
            "  3. Pick your passages (comping), fix the pitch (Flex Pitch...).",
            "  4. Export the corrected track as one file starting at the start of the project:",
            "     File > Export > Track as Audio File (or Bounce in Place, then export the",
            "     region, checking that it starts at the start of the project).",
            '  5. In PopRecord, on your track: "Import a take" and pick that file.',
            "     It arrives as a new take; PopRecord checks its alignment with your other",
            "     takes and fixes it if the file does not start at the start.",
            "",
            skipped.length ? `Guides not included (not WAV): ${skipped.join(", ")}` : "",
            left ? `Archived takes not included: ${left}` : "",
          ]
        : [
            `${p.title} — ${piste} — ${singer}`,
            "",
            `Tous les fichiers commencent au tout début du morceau (${rate} Hz, 24 bits) :`,
            "posés au début du projet, ils sont calés entre eux et avec les guides.",
            "",
            "Dans Logic Pro :",
            `  1. Nouveau projet vide, fréquence d'échantillonnage ${rate / 1000} kHz`,
            "     (Fichier > Réglages du projet > Audio).",
            "  2. Glisse les prises (dossier Prises) dans une même piste en maintenant le début",
            "     de la région au tout début du projet (position 1 1 1 1) : Logic en fait un",
            "     dossier de prises. Les guides dans d'autres pistes, au même endroit.",
            "  3. Choisis tes passages (comping), corrige la justesse (Flex Pitch...).",
            "  4. Exporte la piste corrigée en un seul fichier qui commence au début du projet :",
            "     Fichier > Exporter > Piste en tant que fichier audio (ou Bounce en place, puis",
            "     exporter la région, en vérifiant qu'elle part du début du projet).",
            "  5. Dans PopRecord, sur ta piste : « Importer une prise » et choisis ce fichier.",
            "     Il arrive comme une nouvelle prise ; PopRecord vérifie le calage avec tes",
            "     autres prises et le corrige si le fichier ne commence pas au début.",
            "",
            skipped.length ? `Guides non inclus (format non WAV) : ${skipped.join(", ")}` : "",
            left ? `Prises archivées non incluses : ${left}` : "",
          ]
      ).join("\r\n"),
      "utf8",
    );
    entries.unshift({
      name: `${root}/${en ? "README" : "LISEZMOI"}.txt`,
      size: readme.length,
      open: async function* () {
        yield readme;
      },
    });
    res.writeHead(200, {
      "Content-Type": "application/zip",
      "Content-Length": zipSize(entries),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(root + ".zip")}`,
      "Cache-Control": "no-store",
    });
    await writeZip(res, entries);
    res.end();
  }

  // ---------- Logic Pro projects (logic.ts, specs/05-logic.md) ----------
  /** Guides (WAV or FLAC refs) as Logic tracks, in the app's order. */
  private logicGuides(pid: string): LogicManifest["audio"] {
    const out: LogicManifest["audio"] = [];
    for (const x of this.store.all(
      "SELECT * FROM refs WHERE project_id = ? ORDER BY sort, created_at",
      pid,
    )) {
      const file = this.path(pid, "refs", String(x.file));
      if (!/\.(wav|flac)$/i.test(file) || !existsSync(file)) continue;
      out.push({
        name: String(x.name),
        regions: [{ file, startFrame: Number(x.start_frame), name: String(x.name) }],
      });
    }
    return out;
  }
  private logicBase(p: Row, meta: Meta): Omit<LogicManifest, "audio" | "midi"> {
    return {
      sampleRate: Number(p.sample_rate),
      frames: Number(p.frames),
      beatsPerBar: meta.beatsPerBar || 4,
      tempo: logicTempo(meta),
      markers: meta.markers ?? [],
    };
  }
  private logicNotes(meta: Meta): LogicManifest["midi"] {
    return meta.pistes
      .filter((x) => x.notes?.length)
      .map((x) => ({ name: `Notes · ${x.name}`, notes: x.notes! }));
  }
  private async sendLogic(
    res: ServerResponse,
    name: string,
    prepare: (tmp: string) => LogicManifest,
  ): Promise<void> {
    const { bundle, cleanup } = await buildLogic(fileName(name), prepare);
    try {
      const entries = walk(bundle).map(([file, rel]) => fileEntry(rel.split("\\").join("/"), file));
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": zipSize(entries),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName(name) + ".logicx.zip")}`,
        "Cache-Control": "no-store",
      });
      await writeZip(res, entries);
      res.end();
    } finally {
      cleanup();
    }
  }
  /** A singer's track for correcting in Logic: guides, current comp, validated version, every take, notes. */
  private async exportTrackLogic(
    res: ServerResponse,
    id: string,
    ctx: Ctx,
    archives: boolean,
  ): Promise<void> {
    const t = this.ownTrack(id, ctx, true);
    const p = this.project(String(t.project_id));
    const pid = String(p.id);
    const meta = JSON.parse(String(p.meta)) as Meta;
    const piste = meta.pistes.find((x) => x.id === t.piste)?.name ?? String(t.piste);
    const singer = this.singer(String(t.singer_id))?.name ?? "?";
    const who = `${piste}${t.label ? ` (${t.label})` : ""} - ${singer}`;
    const { takes } = this.exportTakes(t, archives);
    if (!takes.length) fail(400, "Pas encore de prise sur cette piste");
    const v = this.store.get(
      "SELECT * FROM versions WHERE track_id = ? AND revoked = 0 ORDER BY n DESC LIMIT 1",
      id,
    );
    await this.sendLogic(res, `${p.title} - ${who}`, (tmp) => {
      const audio = this.logicGuides(pid);
      const comp = JSON.parse(String(t.comp)) as Comp;
      if (comp.segments.length) {
        const rate = Number(p.sample_rate);
        const data = new Map<string, TakeAudio>();
        for (const k of takes)
          if (comp.segments.some((s) => s.take === k.id))
            data.set(String(k.id), {
              startFrame: Number(k.start_frame),
              data: readMono24(this.path(pid, "takes", String(k.file))),
            });
        const file = join(tmp, "comp.wav");
        writeFileSync(file, encodeMono24(renderComp(comp, data, Number(p.frames), rate), rate));
        audio.push({
          name: `${who} · montage`,
          regions: [{ file, startFrame: 0, name: "Montage" }],
        });
      }
      if (v)
        audio.push({
          name: `${who} · validée v${v.n}`,
          regions: [
            {
              file: this.path(pid, "versions", String(v.file)),
              startFrame: 0,
              name: `Validée v${v.n}`,
            },
          ],
        });
      // Every take in ONE take folder (Logic numbers them itself), the comp as its Comp A.
      const idx = new Map(takes.map((k, i) => [String(k.id), i]));
      const sections = comp.segments
        .filter((s) => idx.has(String(s.take)) && s.end > s.start)
        .map((s) => ({ region: idx.get(String(s.take))!, start: s.start, end: s.end }));
      audio.push({
        name: `${who} · prises`,
        regions: takes.map((k) => ({
          file: this.path(pid, "takes", String(k.file)),
          startFrame: Number(k.start_frame),
          name: k.label ? String(k.label) : "Prise",
        })),
        takeFolder: {
          numbers: takes.map((k) => Number(k.n)),
          ...(sections.length ? { comp: sections } : {}),
        },
      });
      return { ...this.logicBase(p, meta), audio, midi: this.logicNotes(meta) };
    });
  }
  /** The latest validated version of each voice of the song: {track, version, name}. */
  private logicVoices(pid: string): { t: Row; v: Row; name: string }[] {
    const p = this.project(pid);
    const out: { t: Row; v: Row; name: string }[] = [];
    for (const t of this.store.all(
      "SELECT * FROM tracks WHERE project_id = ? AND deleted = 0 ORDER BY created_at",
      pid,
    )) {
      const v = this.store.get(
        "SELECT * FROM versions WHERE track_id = ? AND revoked = 0 ORDER BY n DESC LIMIT 1",
        String(t.id),
      );
      if (v) out.push({ t, v, name: this.trackName(t).slice(String(p.title).length + 3) });
    }
    // look-alike voices (same singer, same part, no label) get "(2)", "(3)": Logic and the way
    // back (a Logic export's files are named after the tracks) must tell them apart
    const seen = new Map<string, number>();
    for (const x of out) {
      const k = seen.get(x.name) ?? 0;
      seen.set(x.name, k + 1);
      if (k) x.name += ` (${k + 1})`;
    }
    return out;
  }
  private lastLogicDl(pid: string, ctx: Ctx): Row | undefined {
    return this.store.get(
      "SELECT * FROM logic_dl WHERE project_id = ? AND singer_id = ? ORDER BY created_at DESC LIMIT 1",
      pid,
      ctx.singerId ?? "",
    );
  }
  /** What a partial export compares with: a remembered download (`since`, or `since=last`), or a date (`after`, ms). */
  private logicSince(
    pid: string,
    ctx: Ctx,
    q: URLSearchParams,
  ): { id: string; at: number; versions: Record<string, string> | null } | null {
    const since = q.get("since");
    if (since) {
      const d =
        (since === "last"
          ? this.lastLogicDl(pid, ctx)
          : this.store.get("SELECT * FROM logic_dl WHERE id = ? AND project_id = ?", since, pid)) ??
        fail(404, "Téléchargement Logic introuvable");
      return {
        id: String(d.id),
        at: Number(d.created_at),
        versions: JSON.parse(String(d.versions)) as Record<string, string>,
      };
    }
    const after = Number(q.get("after"));
    if (q.has("after") && Number.isFinite(after) && after > 0)
      return { id: "", at: after, versions: null };
    return null;
  }
  /** The voices whose latest validated version is not the one downloaded then (or newer than the date). */
  private logicChanges(
    pid: string,
    since: { at: number; versions: Record<string, string> | null },
  ): { trackId: string; name: string; n: number; was: number | null }[] {
    const out: { trackId: string; name: string; n: number; was: number | null }[] = [];
    for (const { t, v, name } of this.logicVoices(pid)) {
      const tid = String(t.id);
      let was: number | null = null;
      if (since.versions) {
        const old = since.versions[tid];
        if (old === String(v.id)) continue;
        if (old) {
          const o = this.store.get("SELECT n FROM versions WHERE id = ?", old);
          was = o ? Number(o.n) : null;
        }
      } else {
        if (Number(v.created_at) <= since.at) continue;
        const o = this.store.get(
          "SELECT n FROM versions WHERE track_id = ? AND revoked = 0 AND created_at <= ? ORDER BY n DESC LIMIT 1",
          tid,
          since.at,
        );
        was = o ? Number(o.n) : null;
      }
      out.push({ trackId: tid, name, n: Number(v.n), was });
    }
    return out;
  }
  /**
   * The song for everyone: guides, the latest validated version of each track, the last mix, notes.
   * With `since`, only the voices changed since then (same track names, same timeline, so Logic's
   * File > Import > Logic Projects puts them where the others are).
   */
  private async exportProjectLogic(
    res: ServerResponse,
    pid: string,
    ctx: Ctx,
    since: { id: string; at: number; versions: Record<string, string> | null } | null = null,
  ): Promise<void> {
    const p = this.project(pid);
    const meta = JSON.parse(String(p.meta)) as Meta;
    const voices = this.logicVoices(pid);
    const changed = since ? new Set(this.logicChanges(pid, since).map((c) => c.trackId)) : null;
    if (changed && !changed.size) fail(400, "Aucune voix n'a changé depuis");
    const title = changed ? `${p.title} - voix changées` : String(p.title);
    await this.sendLogic(res, title, () => {
      const audio = changed ? [] : this.logicGuides(pid);
      for (const { t, v, name } of voices) {
        if (changed && !changed.has(String(t.id))) continue;
        audio.push({
          name,
          regions: [
            {
              file: this.path(pid, "versions", String(v.file)),
              startFrame: 0,
              name: `${name} v${v.n}`,
            },
          ],
        });
      }
      const mix = changed
        ? undefined
        : this.store.get("SELECT * FROM mixes WHERE project_id = ? ORDER BY n DESC LIMIT 1", pid);
      if (mix)
        audio.push({
          name: `Mix ${mix.n}`,
          regions: [
            {
              file: this.path(pid, "mixes", String(mix.file)),
              startFrame: 0,
              name: `Mix ${mix.n}`,
            },
          ],
        });
      if (!audio.length) fail(400, "Rien à exporter");
      return { ...this.logicBase(p, meta), audio, midi: changed ? [] : this.logicNotes(meta) };
    });
    // remembered once sent: what this person now has in Logic (a partial export brings them up to date)
    this.store.run(
      "INSERT INTO logic_dl(id, project_id, singer_id, versions, partial, created_at) VALUES(?, ?, ?, ?, ?, ?)",
      newId("l"),
      pid,
      ctx.singerId ?? "",
      JSON.stringify(Object.fromEntries(voices.map(({ t, v }) => [String(t.id), String(v.id)]))),
      changed ? 1 : 0,
      now(),
    );
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    for (const route of this.routes) {
      if (route.method !== req.method && !(route.method === "GET" && req.method === "HEAD"))
        continue;
      const m = route.re.exec(url.pathname);
      if (!m) continue;
      try {
        const ctx = this.auth.ctx(req);
        if (route.need !== "none" && !ctx.token && !ctx.api) fail(401, "Non connecté");
        if (route.need === "singer" && !ctx.singerId && !ctx.admin) fail(409, "Choisis ton nom");
        if (route.need === "admin" && !ctx.admin) fail(403, "Réservé à l'admin");
        await route.h(req, res, ctx, m.slice(1), url.searchParams);
      } catch (e) {
        if (res.headersSent) {
          res.destroy();
        } else if (e instanceof HttpError) {
          json(res, e.status, { error: e.message });
        } else {
          console.error(e);
          json(res, 500, { error: "Erreur serveur" });
        }
      }
      return true;
    }
    return false;
  }
}
