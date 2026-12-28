/** End-to-end API test: a real server on a temporary data folder. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wavHeader } from "../src/wav.ts";

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let dir = "";
let proc: ChildProcess;

/** 24-bit mono PCM WAV with a sine. */
function wav24(frames: number, rate = 48000, freq = 220): Buffer {
  const data = Buffer.alloc(frames * 3);
  for (let i = 0; i < frames; i++)
    data.writeIntLE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 0x3fffff), i * 3, 3);
  return Buffer.concat([wavHeader(1, rate, 24, data.length), data]);
}

class Client {
  cookie = "";
  token = "";
  async req(
    method: string,
    path: string,
    body?: unknown,
    raw?: Buffer,
  ): Promise<{ status: number; json: any; buf: Buffer }> {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(BASE + path, {
      method,
      headers,
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const sc = r.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0]!;
    const buf = Buffer.from(await r.arrayBuffer());
    let json: any = null;
    try {
      json = JSON.parse(buf.toString("utf8"));
    } catch {
      /* binary */
    }
    return { status: r.status, json, buf };
  }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "poprecord-test-"));
  proc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/main.ts")],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        POPRECORD_DATA: dir,
        POPRECORD_WEB: dir,
        POPRECORD_GROUP_PASSWORD: "groupe",
        POPRECORD_ADMIN_PASSWORD: "admin",
        POPRECORD_API_TOKEN: "tok",
        POPRECORD_LOGIC_LAB: "open",
      },
      stdio: "inherit",
    },
  );
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(BASE + "/healthz")).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
after(() => {
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("group access, names, projects, takes, versions, export, mixes", async () => {
  const a = new Client();
  assert.equal((await a.req("GET", "/api/projects")).status, 401);
  assert.equal((await a.req("POST", "/api/login", { password: "nope" })).status, 401);
  assert.equal((await a.req("POST", "/api/login", { password: "groupe" })).status, 200);
  assert.equal((await a.req("GET", "/api/me")).json.singer, null);
  // names come from the admin's list; singers pick theirs (no free entry)
  assert.equal((await a.req("POST", "/api/me/singer", { name: "Alice" })).status, 403);
  const m = new Client();
  m.token = "tok";
  const ids: Record<string, string> = {};
  for (const [n, c] of [
    ["Alice", "#ff3d9a"],
    ["Bob", ""],
    ["Carol", ""],
  ] as const) {
    const s = await m.req("POST", "/api/singers", { name: n, color: c || undefined });
    assert.equal(s.status, 201);
    ids[n] = s.json.singer.id;
  }
  assert.equal(
    (await a.req("GET", "/api/singers")).json.singers.find((s: any) => s.name === "Alice").color,
    "#ff3d9a",
  );
  assert.notEqual(
    (await a.req("GET", "/api/singers")).json.singers.find((s: any) => s.name === "Bob").color,
    "#ff3d9a",
    "free colour for a newcomer",
  );
  const me = await a.req("POST", "/api/me/singer", { id: ids.Alice });
  assert.equal(me.json.singer.name, "Alice");

  // the mixer (API token) creates a project with two voices and a guide
  const p = await m.req("POST", "/api/projects", {
    title: "Ref A",
    frames: 48000 * 3,
    meta: {
      pistes: [
        { id: "hi", name: "Voix haute" },
        { id: "lo", name: "Voix basse" },
      ],
      markers: [{ frame: 0, label: "Début" }],
    },
  });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  const pid = p.json.project.id;
  const ref = await m.req(
    "POST",
    `/api/projects/${pid}/refs?name=Guide&startFrame=0`,
    undefined,
    wav24(48000 * 3),
  );
  assert.equal(ref.status, 201, JSON.stringify(ref.json));

  // Alice records the upper voice: two takes, a comp, then validates
  const t = await a.req("POST", `/api/projects/${pid}/tracks`, { piste: "hi" });
  assert.equal(t.status, 201, JSON.stringify(t.json));
  const tid = t.json.track.id;
  assert.equal(
    (
      await a.req(
        "POST",
        `/api/tracks/${tid}/takes?startFrame=0`,
        undefined,
        wavHeader(2, 48000, 16, 0),
      )
    ).status,
    400,
  );
  const k1 = await a.req(
    "POST",
    `/api/tracks/${tid}/takes?startFrame=-2400&latencyMs=12.5`,
    undefined,
    wav24(48000 * 2),
  );
  const k2 = await a.req(
    "POST",
    `/api/tracks/${tid}/takes?startFrame=24000&label=fin`,
    undefined,
    wav24(48000),
  );
  assert.equal(k1.status, 201, JSON.stringify(k1.json));
  assert.equal(k2.json.take.n, 2);
  const comp = {
    fadeMs: 20,
    segments: [
      { take: k1.json.take.id, start: 0, end: 30000 },
      { take: k2.json.take.id, start: 30000, end: 72000 },
    ],
  };
  assert.equal(
    (await a.req("PATCH", `/api/tracks/${tid}`, { comp })).json.track.comp.segments.length,
    2,
  );
  const v = await a.req("POST", `/api/tracks/${tid}/versions?note=ok`, undefined, wav24(48000 * 3));
  assert.equal(v.status, 201, JSON.stringify(v.json));

  // Bob sees Alice's validated version but not her takes; he cannot touch her track
  const b = new Client();
  await b.req("POST", "/api/login", { password: "groupe" });
  await b.req("POST", "/api/me/singer", { id: ids.Bob });
  const pb = (await b.req("GET", `/api/projects/${pid}`)).json;
  assert.equal(pb.tracks.length, 1);
  assert.equal(pb.tracks[0].takes, null);
  assert.equal(pb.tracks[0].versions.length, 1);
  assert.equal((await b.req("GET", `/api/media/take/${k1.json.take.id}`)).status, 403);
  assert.equal((await b.req("GET", pb.tracks[0].versions[0].url)).status, 200);
  assert.equal((await b.req("PATCH", `/api/tracks/${tid}`, { comp })).status, 403);

  // the export: takes padded to start at the project's start
  const z = await a.req("GET", `/api/tracks/${tid}/export`);
  assert.equal(z.status, 200);
  const zf = join(dir, "x.zip");
  writeFileSync(zf, z.buf);
  // python's zipfile honours the UTF-8 name flag (like macOS Archive Utility); unzip may not
  const list = execFileSync("python3", [
    "-I",
    "-c",
    "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
    zf,
  ]).toString();
  assert.match(list, /Prises\/Prise 01\.wav/);
  assert.match(list, /Prises\/Prise 02 - fin\.wav/);
  assert.match(list, /Version validée v1\.wav/);
  assert.match(list, /Guides\/Guide\.wav/);
  execFileSync("unzip", ["-tq", zf]);
  const p2 = execFileSync("unzip", [
    "-p",
    zf,
    "Ref A - Voix haute - Alice/Prises/Prise 02 - fin.wav",
  ]);
  assert.equal(p2.readUInt32LE(40), (24000 + 48000) * 3, "take 2 padded with 0.5 s of silence");
  const p1 = execFileSync("unzip", ["-p", zf, "Ref A - Voix haute - Alice/Prises/Prise 01.wav"]);
  assert.equal(p1.readUInt32LE(40), (96000 - 2400) * 3, "take 1 head cut by 50 ms");

  // the mixer uploads a main mix; everyone sees it
  const mix = await m.req(
    "POST",
    `/api/projects/${pid}/mixes?notes=premier&versions=${v.json.track.versions[0].id}`,
    undefined,
    wav24(48000 * 3),
  );
  assert.equal(mix.status, 201);
  assert.equal((await b.req("GET", `/api/projects/${pid}`)).json.mixes.length, 1);

  // any singer (Bob has no track) downloads the stems: guides, validated voices, last mix, from the song's start
  const st = await b.req("GET", `/api/projects/${pid}/stems`);
  assert.equal(st.status, 200);
  const sf = join(dir, "s.zip");
  writeFileSync(sf, st.buf);
  const sl = execFileSync("python3", [
    "-I",
    "-c",
    "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
    sf,
  ]).toString();
  assert.match(sl, /Ref A - stems\/Guides\/Guide\.wav/);
  assert.match(sl, /Ref A - stems\/Voix validées\/Voix haute - Alice v1\.wav/);
  assert.match(sl, /Ref A - stems\/Mix 1\.wav/);
  assert.match(sl, /LISEZMOI\.txt/);
  execFileSync("unzip", ["-tq", sf]);

  // Logic Pro projects: Alice's track (guides, comp, version, takes), then the song for anyone
  const lz = await a.req("GET", `/api/tracks/${tid}/export?format=logic`);
  assert.equal(lz.status, 200, lz.buf.toString());
  const lf = join(dir, "l.zip");
  writeFileSync(lf, lz.buf);
  execFileSync("unzip", ["-tq", lf]);
  const lx = join(dir, "lx");
  execFileSync("unzip", ["-q", lf, "-d", lx]);
  const model = JSON.parse(
    execFileSync("python3", [
      "-I",
      "-B",
      "-c",
      `import sys,json; sys.path.insert(0, sys.argv[2])
from pathlib import Path
from logicx.projectdata import ProjectData
from logicx.session import session_model
from logicx.takes import take_folders
pd = ProjectData.parse((Path(sys.argv[1]) / "Alternatives/000/ProjectData").read_bytes())
m = session_model(pd)
f = take_folders(pd)
print(json.dumps({"regions": [[r["name"], r["position_tick"]] for r in m["audio_regions"]], "markers": m["markers"], "tempo": m["tempo_map"],
  "folders": [{"expanded": x["expanded"], "takes": [[t["name"], t["regions"][0]["position_tick"] + x["position_tick"]] for t in x["takes"]]} for x in f]}))`,
      join(lx, "Ref A - Voix haute - Alice.logicx"),
      join(import.meta.dirname, "..", "src", "logic"),
    ]).toString(),
  );
  const names = model.regions.map((r: [string, number]) => r[0]);
  for (const n of ["Guide", "Montage", "Validée v1"])
    assert.ok(names.includes(n), `${n} in ${names}`);
  // every take in one folded take folder (Logic numbers them: "1 - Prise", "2 - fin")
  assert.equal(model.folders.length, 1);
  assert.equal(model.folders[0].expanded, false);
  const tk = Object.fromEntries(model.folders[0].takes);
  assert.deepEqual(Object.keys(tk).sort(), ["Prise", "fin"]);
  // no tempo in the project: 120 bpm, downbeat at frame 0, no lead-in; take 2 at 0.5 s = tick 960
  assert.deepEqual(model.tempo[0], [0, 120]);
  assert.equal(tk.fin, 960);
  assert.equal(model.markers[0][1], "Début");
  const lp = await b.req("GET", `/api/projects/${pid}/logic`);
  assert.equal(lp.status, 200, lp.buf.toString());
  writeFileSync(join(dir, "lp.zip"), lp.buf);
  const lpl = execFileSync("python3", [
    "-I",
    "-c",
    "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
    join(dir, "lp.zip"),
  ]).toString();
  assert.match(lpl, /Ref A\.logicx\/Alternatives\/000\/ProjectData/);
  assert.match(lpl, /Ref A\.logicx\/Media\/Audio Files\/Mix 1\.wav/);
  // the download is remembered: nothing changed since; a date gives the voices validated after it,
  // as a small Logic project with only them (no guides, no mix)
  const ch = (await b.req("GET", `/api/projects/${pid}/logic/changes`)).json;
  assert.ok(ch.last && ch.since?.id === ch.last.id);
  assert.deepEqual(ch.changed, []);
  assert.equal((await b.req("GET", `/api/projects/${pid}/logic?since=last`)).status, 400);
  const ch2 = (await b.req("GET", `/api/projects/${pid}/logic/changes?after=1`)).json;
  assert.deepEqual(
    ch2.changed.map((x: any) => [x.name, x.n, x.was]),
    [["Voix haute - Alice", 1, null]],
  );
  const lq = await b.req("GET", `/api/projects/${pid}/logic?after=1`);
  assert.equal(lq.status, 200, lq.buf.toString());
  writeFileSync(join(dir, "lq.zip"), lq.buf);
  const lql = execFileSync("python3", [
    "-I",
    "-c",
    "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
    join(dir, "lq.zip"),
  ]).toString();
  assert.match(lql, /Ref A - voix changées\.logicx\/Alternatives\/000\/ProjectData/);
  assert.doesNotMatch(lql, /Mix 1\.wav|Guide/);
  // single files: ?download=1 names them
  const gd = await fetch(BASE + `/api/media/ref/${ref.json.ref.id}?download=1`, {
    headers: { cookie: b.cookie },
  });
  assert.equal(gd.status, 200);
  assert.match(
    decodeURIComponent(gd.headers.get("content-disposition") ?? ""),
    /Ref A - Guide\.wav/,
  );
  const vd = await fetch(BASE + `${pb.tracks[0].versions[0].url}?download=1`, {
    headers: { cookie: b.cookie },
  });
  assert.match(
    decodeURIComponent(vd.headers.get("content-disposition") ?? ""),
    /Ref A - Voix haute - Alice v1\.wav/,
  );
  const kd = await fetch(BASE + `/api/media/take/${k2.json.take.id}?download=1`, {
    headers: { cookie: a.cookie },
  });
  assert.match(
    decodeURIComponent(kd.headers.get("content-disposition") ?? ""),
    /Ref A_Voix haute_Alice_prise02_fin_brut\.wav/,
  );

  // admin elevation shows work in progress
  assert.equal((await b.req("POST", "/api/admin", { password: "groupe" })).status, 401);
  assert.equal((await b.req("POST", "/api/admin", { password: "admin" })).status, 200);
  const adm = (await b.req("GET", `/api/projects/${pid}`)).json;
  assert.equal(adm.tracks[0].takes.length, 2);

  // a version already processed elsewhere: marked, then unmarked
  const vid = v.json.track.versions[0].id;
  const pv = await a.req("PATCH", `/api/versions/${vid}`, { processed: true });
  assert.equal(pv.status, 200);
  assert.equal(pv.json.track.versions[0].processed, true);
  assert.equal(
    (await a.req("PATCH", `/api/versions/${vid}`, { processed: false })).json.track.versions[0]
      .processed,
    false,
  );
  // un-validate: Bob no longer sees the track once he is not admin
  assert.equal((await a.req("DELETE", `/api/versions/${v.json.track.versions[0].id}`)).status, 200);
  const c = new Client();
  await c.req("POST", "/api/login", { password: "groupe" });
  await c.req("POST", "/api/me/singer", { id: ids.Carol });
  assert.equal((await c.req("GET", `/api/projects/${pid}`)).json.tracks.length, 0);

  // an admin's name: picking it with the admin password, then that session sees everyone's takes
  assert.equal((await m.req("PATCH", `/api/singers/${ids.Carol}`, { admin: true })).status, 200);
  assert.equal(
    (await a.req("GET", "/api/singers")).json.singers.find((s: any) => s.name === "Carol").admin,
    true,
  );
  const d = new Client();
  await d.req("POST", "/api/login", { password: "groupe" });
  // without the password: an ordinary singer's session
  assert.equal((await d.req("POST", "/api/me/singer", { id: ids.Carol })).status, 200);
  assert.equal((await d.req("GET", "/api/me")).json.admin, false);
  assert.equal(
    (await d.req("POST", "/api/me/singer", { id: ids.Carol, password: "groupe" })).status,
    401,
  );
  const dm = await d.req("POST", "/api/me/singer", { id: ids.Carol, password: "admin" });
  assert.equal(dm.status, 200);
  assert.equal((await d.req("GET", "/api/me")).json.admin, true);
  assert.equal((await d.req("GET", `/api/projects/${pid}`)).json.tracks[0].takes.length, 2);
  // a session already admin picks it without the password
  assert.equal((await b.req("POST", "/api/me/singer", { id: ids.Carol })).status, 200);

  // validation rendered by the server from the takes (no upload): the comp sent with it is saved and rendered
  const vr = await a.req("POST", `/api/tracks/${tid}/versions?note=serveur&render=1`, { comp });
  assert.equal(vr.status, 201, JSON.stringify(vr.json));
  const last = vr.json.track.versions[vr.json.track.versions.length - 1];
  const vbuf = (await a.req("GET", last.url)).buf;
  const kbuf = (await a.req("GET", `/api/media/take/${k1.json.take.id}`)).buf;
  const s24 = (b: Buffer, i: number) => b.readIntLE(44 + i * 3, 3);
  for (const f of [5000, 10000, 20000])
    assert.ok(Math.abs(s24(vbuf, f) - s24(kbuf, f + 2400)) <= 1, `frame ${f}`);
  assert.equal(s24(vbuf, 80000), 0); // after the comp: silence
  assert.equal(
    (
      await a.req("POST", `/api/tracks/${tid}/versions?render=1`, {
        comp: { fadeMs: 20, segments: [] },
      })
    ).status,
    400,
  );

  // archived takes: the track is not "modified", what is validated or heard stays, and the exports
  // leave them out unless asked, or unless the comp uses them
  const track = async () => (await a.req("GET", `/api/projects/${pid}`)).json.tracks[0];
  const exported = async (q: string) => {
    const f = join(dir, "arch.zip");
    writeFileSync(f, (await a.req("GET", `/api/tracks/${tid}/export${q}`)).buf);
    return execFileSync("python3", [
      "-I",
      "-c",
      "import sys,zipfile;print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
      f,
    ]).toString();
  };
  await a.req("PATCH", `/api/tracks/${tid}`, { comp });
  const before = await track();
  const id1 = k1.json.take.id;
  const id2 = k2.json.take.id;
  assert.equal((await c.req("PATCH", `/api/takes/${id2}`, { archived: true })).status, 403);
  for (const id of [id1, id2])
    assert.equal(
      (await a.req("PATCH", `/api/takes/${id}`, { archived: true })).json.take.archived,
      true,
    );
  const after = await track();
  assert.deepEqual(
    { ...after, takes: null },
    { ...before, takes: null },
    "comp, versions and dates untouched",
  );
  assert.match(await exported(""), /Prise 01[^]*Prise 02/, "both used by the comp: both exported");
  await a.req("PATCH", `/api/tracks/${tid}`, {
    comp: { fadeMs: 20, segments: [{ take: id1, start: 0, end: 30000 }] },
  });
  const without = await exported("");
  assert.match(without, /Prise 01/);
  assert.doesNotMatch(without, /Prise 02/);
  assert.match(await exported("?archives=1"), /Prise 01[^]*Prise 02/);
  const logicNames = async (q: string) =>
    (await exported(`?format=logic${q}`)).split("\n").filter((x) => /Audio Files\/./.test(x))
      .length;
  assert.equal(await logicNames("&archives=1"), (await logicNames("")) + 1);
  // the server still renders an archived take the comp uses
  const va = await a.req("POST", `/api/tracks/${tid}/versions?render=1`, {});
  const vabuf = (await a.req("GET", va.json.track.versions.at(-1).url)).buf;
  assert.ok(Math.abs(s24(vabuf, 10000) - s24(kbuf, 12400)) <= 1);
  await a.req("PATCH", `/api/takes/${id2}`, { archived: false });
  assert.match(await exported(""), /Prise 02/);

  // my mix kept on the server, per song and singer
  assert.equal((await a.req("GET", `/api/projects/${pid}/mymix`)).json, null);
  const mm = { lanes: { "ref:x": { gainDb: -3, muted: true } }, master: { out: -1 } };
  assert.equal((await a.req("PUT", `/api/projects/${pid}/mymix`, mm)).status, 200);
  const got = (await a.req("GET", `/api/projects/${pid}/mymix`)).json;
  assert.deepEqual({ lanes: got.lanes, master: got.master }, mm);
  assert.ok(got.updatedAt > 0);
  assert.equal((await b.req("GET", `/api/projects/${pid}/mymix`)).json, null); // Bob's own, not Alice's

  // Logic lab: the mixer publishes a test file, the admin sends a project back; singers are kept out
  const lt = await m.req(
    "POST",
    "/api/debug/logicx/tests?name=t%C3%A9moin.aif&note=voir%20l'octave",
    undefined,
    Buffer.from("abc"),
  );
  assert.equal(lt.status, 200, JSON.stringify(lt.json));
  const lu = await m.req(
    "POST",
    "/api/debug/logicx/uploads?name=retour.zip&note=coup%C3%A9",
    undefined,
    Buffer.from("zipzip"),
  );
  assert.equal(lu.status, 200);
  const ll = (await m.req("GET", "/api/debug/logicx")).json.files;
  assert.deepEqual(ll.map((f: any) => [f.kind, f.name, f.size]).sort(), [
    ["test", "témoin.aif", 3],
    ["upload", "retour.zip", 6],
  ]);
  assert.equal((await m.req("GET", `/api/debug/logicx/${lt.json.file.id}`)).buf.toString(), "abc");
  assert.equal((await a.req("GET", "/api/debug/logicx")).status, 200); // open lab
  assert.equal((await a.req("DELETE", `/api/debug/logicx/${lt.json.file.id}`)).status, 403); // tests stay admin
  assert.equal((await m.req("DELETE", `/api/debug/logicx/${lu.json.file.id}`)).status, 200);
  assert.equal((await m.req("GET", "/api/debug/logicx")).json.files.length, 1);
});

test("admin works on another singer's take: aligned download, corrected take back as a new take", async () => {
  const m = new Client();
  m.token = "tok";
  const isa = (await m.req("POST", "/api/singers", { name: "Isa" })).json.singer.id;
  await m.req("PATCH", `/api/singers/${isa}`, { admin: true });
  const mar = (await m.req("POST", "/api/singers", { name: "Mar" })).json.singer.id;
  const pid = (
    await m.req("POST", "/api/projects", {
      title: "Ref B",
      frames: 48000 * 4,
      meta: { pistes: [{ id: "s", name: "Soprano" }], markers: [] },
    })
  ).json.project.id;
  const mc = new Client();
  await mc.req("POST", "/api/login", { password: "groupe" });
  await mc.req("POST", "/api/me/singer", { id: mar });
  const tid = (await mc.req("POST", `/api/projects/${pid}/tracks`, { piste: "s" })).json.track.id;
  const k = (
    await mc.req("POST", `/api/tracks/${tid}/takes?startFrame=48000`, undefined, wav24(48000))
  ).json.take;
  // the admin (password still works as a fallback)
  const ic = new Client();
  await ic.req("POST", "/api/login", { password: "groupe" });
  await ic.req("POST", "/api/me/singer", { id: isa, password: "admin" });
  assert.equal((await ic.req("GET", "/api/me")).json.admin, true);
  const raw = await ic.req("GET", `${k.url}?download=1`);
  assert.equal(raw.status, 200);
  assert.equal(raw.buf.length, 44 + 48000 * 3);
  const al = await ic.req("GET", `${k.url}?aligned=1&download=1`);
  assert.equal(al.status, 200);
  assert.equal(al.buf.length, 44 + 2 * 48000 * 3, "silence for the second before the take");
  assert.ok(al.buf.subarray(44, 44 + 48000 * 3).every((x) => x === 0));
  // Mar cannot get the aligned file of another singer's take either way; Isa sends the corrected take
  const back = await ic.req(
    "POST",
    `/api/tracks/${tid}/takes?startFrame=48000&source=import&from=${k.id}&label=corrig%C3%A9e`,
    undefined,
    wav24(48000),
  );
  assert.equal(back.status, 201, JSON.stringify(back.json));
  assert.equal(back.json.take.n, 2);
  assert.equal(back.json.take.addedBy, "Isa");
  assert.equal(back.json.take.parent, k.id);
  const mine = (await mc.req("GET", `/api/projects/${pid}`)).json.tracks[0].takes;
  assert.deepEqual(
    mine.map((x: any) => [x.n, x.addedBy]),
    [
      [1, null],
      [2, "Isa"],
    ],
    "the original take stays; the new one says who sent it",
  );
});

test("admin link by e-mail: single use, then the session is admin", async () => {
  // a fake SMTP relay
  const mails: string[] = [];
  const smtp = createServer((s) => {
    s.write("220 test ESMTP\r\n");
    let data = false;
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      for (;;) {
        if (data) {
          const e = buf.indexOf("\r\n.\r\n");
          if (e < 0) return;
          mails.push(buf.slice(0, e));
          buf = buf.slice(e + 5);
          data = false;
          s.write("250 queued\r\n");
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const l = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (/^EHLO/i.test(l)) s.write("250-test\r\n250 8BITMIME\r\n");
        else if (/^DATA/i.test(l)) {
          data = true;
          s.write("354 go\r\n");
        } else if (/^QUIT/i.test(l)) s.end("221 bye\r\n");
        else s.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  const port = (smtp.address() as { port: number }).port;
  try {
    const m = new Client();
    m.token = "tok";
    const vin = (await m.req("POST", "/api/singers", { name: "Vin" })).json.singer.id;
    await m.req("PATCH", `/api/singers/${vin}`, { admin: true });
    const cfgFile = join(dir, "config.json");
    const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
    const c = new Client();
    assert.equal((await c.req("GET", "/api/auth")).json.magicLink, false);
    assert.equal((await c.req("POST", "/api/admin/link", { email: "a@b.c" })).status, 503);
    writeFileSync(
      cfgFile,
      JSON.stringify({
        ...cfg,
        publicUrl: "https://app.test",
        mail: { host: "127.0.0.1", port, from: "app@test.example", fromName: "PopRecord" },
        admins: [{ singer: "Vin", email: "vin+app@mail.test" }, { email: "other@mail.test" }],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await c.req("GET", "/api/auth")).json.magicLink, true);
    // an address that is not an admin's: same answer, no mail
    const no = await c.req("POST", "/api/admin/link", { email: "nobody@mail.test" });
    assert.equal(no.status, 200);
    assert.equal(mails.length, 0);
    // one click from the admin's name
    await c.req("POST", "/api/login", { password: "groupe" });
    const ask = await c.req("POST", "/api/admin/link", { singerId: vin });
    assert.equal(ask.status, 200, JSON.stringify(ask.json));
    assert.match(ask.json.sentTo, /^v•+@mail\.test$/);
    assert.equal(mails.length, 1);
    const body = mails[0]!;
    assert.match(body, /^To: vin\+app@mail\.test$/m);
    assert.match(body, /^Message-ID: <[0-9a-f]+@test\.example>$/m);
    assert.match(body, /^Date: /m);
    const text = Buffer.from(
      body
        .split(
          "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n",
        )[1]!
        .split("--")[0]!
        .replace(/\s/g, ""),
      "base64",
    ).toString("utf8");
    const token = /https:\/\/app\.test\/#\/admin-link\/([A-Za-z0-9_-]+)/.exec(text)?.[1];
    assert.ok(token, text);
    // a second ask within the minute is refused (the first link is still pending)
    assert.equal((await c.req("POST", "/api/admin/link", { singerId: vin })).status, 429);
    // opened in another browser (no session): a new admin session, with the admin's name
    const d = new Client();
    assert.equal((await d.req("POST", "/api/admin/link/redeem", { token })).status, 200);
    const me = (await d.req("GET", "/api/me")).json;
    assert.equal(me.admin, true);
    assert.equal(me.singer.name, "Vin");
    // single use
    const e = new Client();
    assert.equal((await e.req("POST", "/api/admin/link/redeem", { token })).status, 401);
    assert.equal((await c.req("GET", "/api/me")).json.admin, false);
  } finally {
    smtp.close();
  }
});
