/**
 * Logic Pro projects (.logicx) made on the server: PopRecord gathers the audio and the song's map
 * into a manifest, `logic/build_logicx.py` (python3 + the vendored `logicx` writer) writes the
 * package, and the caller zips it. See specs/05-logic.md.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const BUILDER = join(dirname(fileURLToPath(import.meta.url)), "logic", "build_logicx.py");
const TIMEOUT_MS = 5 * 60_000;

export interface LogicRegion {
  file: string;
  startFrame: number;
  name?: string;
}
export interface LogicManifest {
  sampleRate: number;
  frames: number;
  beatsPerBar: number;
  tempo: { bpm: number; beatFrame: number } | { beats: number[]; downbeat: number };
  markers: { frame: number; label: string }[];
  audio: {
    name: string;
    regions: LogicRegion[];
    /** The regions are the takes of one Logic take folder (numbers shown by Logic, comp = Comp A). */
    takeFolder?: {
      numbers?: number[];
      comp?: { region: number; start: number; end: number }[];
    };
  }[];
  midi: { name: string; notes: [number, number][] }[];
}

/** One build at a time: it reads and writes every file of the song (hundreds of MB). */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Builds `<name>.logicx` in a fresh temporary folder. The caller sends it, then calls `cleanup`.
 * `prepare` may write extra files (rendered comps...) into the folder before the build.
 */
export function buildLogic(
  name: string,
  prepare: (tmp: string) => LogicManifest,
): Promise<{ bundle: string; cleanup: () => void; summary: Record<string, unknown> }> {
  const run = async () => {
    const tmp = mkdtempSync(join(tmpdir(), "poprecord-logic-"));
    const cleanup = () => rmSync(tmp, { recursive: true, force: true });
    try {
      const manifest = prepare(tmp);
      const mf = join(tmp, "manifest.json");
      writeFileSync(mf, JSON.stringify(manifest));
      const bundle = join(tmp, "out", `${name}.logicx`);
      const out = await python([BUILDER, mf, bundle]);
      return { bundle, cleanup, summary: JSON.parse(out.trim().split("\n").pop() || "{}") };
    } catch (e) {
      cleanup();
      throw e;
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

function python(args: string[]): Promise<string> {
  return new Promise((ok, ko) => {
    const child = spawn("python3", ["-I", "-B", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (b: Buffer) => (out += b));
    child.stderr.on("data", (b: Buffer) => (err += b));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      ko(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) ok(out);
      else ko(new Error(`build_logicx failed (${code}): ${err.slice(-2000)}`));
    });
  });
}

/** Every file of a folder, recursively: [path, path relative to `root`'s parent]. */
export function walk(dir: string, base = dirname(dir)): [string, string][] {
  const out: [string, string][] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else if (statSync(p).isFile()) out.push([p, relative(base, p)]);
  }
  return out;
}

/** The song's beat grid for Logic, from the project's meta. */
export function logicTempo(meta: {
  bpm?: number;
  beatFrame?: number;
  beats?: { frame: number; acc: boolean }[];
}): LogicManifest["tempo"] {
  if (meta.beats && meta.beats.length >= 2) {
    const beats = meta.beats.map((b) => b.frame);
    const down = meta.beats.find((b) => b.acc)?.frame ?? beats[0]!;
    return { beats, downbeat: down };
  }
  return { bpm: meta.bpm || 120, beatFrame: meta.beatFrame || 0 };
}
