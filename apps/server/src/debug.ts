/**
 * Logic Pro lab (admin only): small test files to try in Logic (take folders, Flex Pitch, track
 * stacks...) and the projects the admin sends back after opening or saving them in Logic.
 *
 * Files live in <data>/debug/logicx/{tests,uploads}/<id>.<ext>, described in index.json there.
 * Tests are published by the mixer (API token); uploads come from the admin's browser.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { newId, now } from "./db.ts";
import { fail, json, receiveFile, sendFile, typeOf } from "./http.ts";

export interface LabFile {
  id: string;
  kind: "test" | "upload";
  name: string; // file name, as downloaded
  title: string;
  note: string; // what was done or seen (uploads), a free remark (tests)
  goal: string; // tests: what the test checks and why
  steps: string; // tests: what to do in Logic, one step per line
  expected: string; // tests: what should be seen if it works (and what a failure looks like)
  test: string; // uploads: the test it answers, if any
  code: string; // tests: short id shown like a unit test (E01, T02...); uploads: the test's code
  group: string; // tests: section of the lab ("Base", "Dossiers de prises", "À fabriquer"...)
  order: number; // tests: position in the list
  result: "" | "ok" | "ko"; // uploads: the verdict, when given with the buttons
  size: number;
  createdAt: number;
}

const MAX = 2048 * 1024 * 1024;
const clean = (s: unknown, max: number) =>
  String(s ?? "")
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, " ")
    .trim()
    .slice(0, max);
const fileName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "fichier";
const ext = (name: string) => {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1]!.toLowerCase() : "bin";
};

export class Lab {
  private dir: string;
  constructor(dataDir: string) {
    this.dir = join(dataDir, "debug", "logicx");
    for (const k of ["tests", "uploads"]) mkdirSync(join(this.dir, k), { recursive: true });
  }
  private index(): LabFile[] {
    const f = join(this.dir, "index.json");
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as LabFile[]) : [];
  }
  private save(list: LabFile[]): void {
    writeFileSync(join(this.dir, "index.json.part"), JSON.stringify(list, null, 1));
    // rename keeps the index whole if the process dies mid-write
    renameSync(join(this.dir, "index.json.part"), join(this.dir, "index.json"));
  }
  private file(x: LabFile): string {
    return join(this.dir, x.kind === "test" ? "tests" : "uploads", `${x.id}.${ext(x.name)}`);
  }
  /** Secret of the lab link (/debug/logicx?k=…): the lab works without the admin password with it. */
  key(): string {
    const f = join(this.dir, "key.txt");
    try {
      return readFileSync(f, "utf8").trim();
    } catch {
      const k = randomBytes(18).toString("base64url");
      writeFileSync(f, k + "\n");
      return k;
    }
  }
  /** The lab is open to anyone with its address (the user asked for no password and no secret link). */
  list(res: ServerResponse): void {
    const all = this.index().sort((a, b) => b.createdAt - a.createdAt);
    json(res, 200, { files: all });
  }
  async add(req: IncomingMessage, res: ServerResponse, kind: LabFile["kind"], q: URLSearchParams) {
    const name = fileName(clean(q.get("name"), 160));
    if (!q.get("name")) fail(400, "Nom de fichier manquant");
    const x: LabFile = {
      id: newId(kind === "test" ? "lt" : "lu"),
      kind,
      name,
      title: clean(q.get("title") || name, 160),
      note: clean(q.get("note"), 4000),
      goal: clean(q.get("goal"), 4000),
      steps: clean(q.get("steps"), 4000),
      expected: clean(q.get("expected"), 4000),
      test: clean(q.get("test"), 40),
      code: clean(q.get("code"), 20),
      group: clean(q.get("group"), 80),
      order: Number(q.get("order")) || 0,
      result: (["ok", "ko"].includes(q.get("result") ?? "")
        ? q.get("result")
        : "") as LabFile["result"],
      size: 0,
      createdAt: now(),
    };
    // a test with nothing to download (a reference to make in Logic, a verdict without a file)
    if (q.get("nofile") !== "1") x.size = await receiveFile(req, this.file(x), MAX);
    this.save([...this.index(), x]);
    json(res, 200, { file: x });
  }
  /** Bytes of all the projects sent back (the public /logic page stops at a quota). */
  uploadsSize(): number {
    return this.index()
      .filter((f) => f.kind === "upload")
      .reduce((a, f) => a + f.size, 0);
  }
  patch(res: ServerResponse, id: string, b: Record<string, unknown>): void {
    const list = this.index();
    const x = list.find((f) => f.id === id) ?? fail(404, "Introuvable");
    if (b.title !== undefined) x.title = clean(b.title, 160) || x.name;
    for (const k of ["note", "goal", "steps", "expected"] as const)
      if (b[k] !== undefined) x[k] = clean(b[k], 4000);
    if (b.code !== undefined) x.code = clean(b.code, 20);
    if (b.group !== undefined) x.group = clean(b.group, 80);
    if (b.order !== undefined) x.order = Number(b.order) || 0;
    this.save(list);
    json(res, 200, { file: x });
  }
  remove(res: ServerResponse, id: string, admin = true): void {
    const list = this.index();
    const x = list.find((f) => f.id === id) ?? fail(404, "Introuvable");
    if (!admin && x.kind !== "upload") fail(403, "Réservé à l'admin");
    try {
      if (x.size) unlinkSync(this.file(x));
    } catch {
      /* already gone */
    }
    this.save(list.filter((f) => f.id !== id));
    json(res, 200, { ok: true });
  }
  send(req: IncomingMessage, res: ServerResponse, id: string): void {
    const x = this.index().find((f) => f.id === id) ?? fail(404, "Introuvable");
    if (!x.size) fail(404, "Pas de fichier");
    sendFile(req, res, this.file(x), "private, no-cache", {
      "Content-Disposition": `${/^image\//.test(typeOf(this.file(x))) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(x.name)}`,
    });
  }
}
