/**
 * SQLite store (node:sqlite). One file in the data folder; audio lives next to it as files.
 *
 * Vocabulary (see specs/01-model.md):
 *   singer   a person, identified by the name they pick (no account, the group shares one password)
 *   project  one song/arrangement: a timeline (frames at the project's sample rate), its voices
 *            ("pistes" of the arrangement), reference tracks (guides, record), markers
 *   ref      reference track uploaded by the admin (guide voice, record, click...)
 *   track    what one singer records for one voice of the arrangement; holds takes and a comp
 *   take     one recording (or an imported file), placed on the timeline at start_frame
 *   version  a validated bounce of a track's comp (the whole timeline, from frame 0)
 *   mix      a main mix uploaded by the mixer (API)
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mixconfs(
  project_id TEXT NOT NULL, singer_id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(project_id, singer_id));
CREATE TABLE IF NOT EXISTS singers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, singer_id TEXT, admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, sample_rate INTEGER NOT NULL, frames INTEGER NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}', sort INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS refs(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  file TEXT NOT NULL, start_frame INTEGER NOT NULL, frames INTEGER NOT NULL, channels INTEGER NOT NULL,
  gain_db REAL NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tracks(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, singer_id TEXT NOT NULL, piste TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '', comp TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS takes(
  id TEXT PRIMARY KEY, track_id TEXT NOT NULL, n INTEGER NOT NULL, start_frame INTEGER NOT NULL,
  frames INTEGER NOT NULL, file TEXT NOT NULL, source TEXT NOT NULL, latency_ms REAL,
  label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS versions(
  id TEXT PRIMARY KEY, track_id TEXT NOT NULL, n INTEGER NOT NULL, file TEXT NOT NULL,
  frames INTEGER NOT NULL, comp TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS mixes(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, n INTEGER NOT NULL, file TEXT NOT NULL,
  frames INTEGER NOT NULL, notes TEXT NOT NULL DEFAULT '', versions TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS magic_links(
  token TEXT PRIMARY KEY, email TEXT NOT NULL, singer_id TEXT, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS logic_dl(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, singer_id TEXT NOT NULL, versions TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS i_logic_dl ON logic_dl(project_id, singer_id);
CREATE INDEX IF NOT EXISTS i_tracks ON tracks(project_id);
CREATE INDEX IF NOT EXISTS i_takes ON takes(track_id);
CREATE INDEX IF NOT EXISTS i_versions ON versions(track_id);
`;

export class Store {
  readonly db: DatabaseSync;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(join(dir, "poprecord.db"));
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;",
    );
    this.db.exec(SCHEMA);
    // migrations (columns added after the first deployment)
    const has = (table: string, col: string) =>
      (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
        (c) => c.name === col,
      );
    if (!has("singers", "color"))
      this.db.exec("ALTER TABLE singers ADD COLUMN color TEXT NOT NULL DEFAULT ''");
    if (!has("singers", "admin"))
      this.db.exec("ALTER TABLE singers ADD COLUMN admin INTEGER NOT NULL DEFAULT 0");
    if (!has("tracks", "label"))
      this.db.exec("ALTER TABLE tracks ADD COLUMN label TEXT NOT NULL DEFAULT ''");
    // what the browser said it applied to the mic + digital-silence check, per recorded take (diagnosis)
    if (!has("takes", "capture"))
      this.db.exec("ALTER TABLE takes ADD COLUMN capture TEXT NOT NULL DEFAULT ''");
    // who sent a take when it is not the track's singer (an admin importing a corrected take), and
    // the take it was made from (a corrected bounce of take N)
    if (!has("takes", "added_by"))
      this.db.exec("ALTER TABLE takes ADD COLUMN added_by TEXT NOT NULL DEFAULT ''");
    if (!has("takes", "parent"))
      this.db.exec("ALTER TABLE takes ADD COLUMN parent TEXT NOT NULL DEFAULT ''");
    // put away: hidden from the track's takes and left out of the exports, unless the comp uses it
    if (!has("takes", "archived"))
      this.db.exec("ALTER TABLE takes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
    // a version already processed elsewhere (EQ, compression in Logic...): heard without the
    // listening effects by everyone
    if (!has("versions", "processed"))
      this.db.exec("ALTER TABLE versions ADD COLUMN processed INTEGER NOT NULL DEFAULT 0");
  }
  all(sql: string, ...p: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...p) as Row[];
  }
  get(sql: string, ...p: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...p) as Row | undefined;
  }
  run(sql: string, ...p: (string | number | null)[]): void {
    this.db.prepare(sql).run(...p);
  }
  /** Next number in a sequence (takes of a track, versions, mixes). */
  next(table: "takes" | "versions" | "mixes", col: string, id: string): number {
    const r = this.get(`SELECT COALESCE(MAX(n), 0) + 1 AS n FROM ${table} WHERE ${col} = ?`, id);
    return Number(r?.n ?? 1);
  }
}

export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;
export const now = () => Date.now();
