/** Start-up: secrets generated on a first start, settings from the environment, the lab off by default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function start(dir: string, env: Record<string, string> = {}) {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const env0 = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("POPRECORD_")),
  );
  const proc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/main.ts")],
    {
      env: { ...env0, PORT: String(port), POPRECORD_DATA: dir, POPRECORD_WEB: dir, ...env },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let log = "";
  proc.stdout!.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + "/healthz")).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const stop = () =>
    new Promise<void>((r) => {
      proc.on("exit", () => r());
      proc.kill();
    });
  return { base, log: () => log, stop };
}

test("first start generates the secrets once; the lab is off by default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "poprecord-start-"));
  try {
    const s = await start(dir);
    const group = /group password \(singers\): (\S+)/.exec(s.log())?.[1];
    const token = /API token \(tools\/mixer\):\s+(\S+)/.exec(s.log())?.[1];
    assert.ok(group && token, s.log());
    const login = await fetch(s.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: group }),
    });
    assert.equal(login.status, 200);
    const auth = { authorization: `Bearer ${token}` };
    assert.equal((await fetch(s.base + "/api/projects", { headers: auth })).status, 200);
    assert.equal((await fetch(s.base + "/api/debug/logicx")).status, 404);
    assert.equal((await fetch(s.base + "/api/debug/logicx/key", { headers: auth })).status, 404);
    const cfg = readFileSync(join(dir, "config.json"), "utf8");
    assert.ok(!cfg.includes(group!) && !cfg.includes(token!), "only hashes are stored");
    await s.stop();
    // a restart keeps them
    const s2 = await start(dir);
    assert.doesNotMatch(s2.log(), /first start/);
    assert.equal((await fetch(s2.base + "/api/projects", { headers: auth })).status, 200);
    await s2.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings from the environment; lab behind its link in key mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "poprecord-start-"));
  try {
    const s = await start(dir, {
      POPRECORD_GROUP_PASSWORD: "g",
      POPRECORD_API_TOKEN: "t",
      POPRECORD_URL: "https://choir.example/",
      POPRECORD_ADMIN_EMAILS: "Ann=ann@example.org,bob@example.org",
      POPRECORD_MAIL_HOST: "smtp.example.org",
      POPRECORD_MAIL_FROM: "app@example.org",
      POPRECORD_LOGIC_LAB: "key",
    });
    assert.doesNotMatch(s.log(), /group password|API token/); // given; only the admin one is generated
    assert.match(s.log(), /admin password: /);
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    assert.equal(cfg.publicUrl, "https://choir.example");
    assert.deepEqual(cfg.admins, [
      { singer: "Ann", email: "ann@example.org" },
      { email: "bob@example.org" },
    ]);
    assert.deepEqual(cfg.mail, { host: "smtp.example.org", port: 25, from: "app@example.org" });
    assert.equal((await fetch(s.base + "/api/auth")).status, 200);
    assert.equal((await fetch(s.base + "/api/debug/logicx")).status, 403);
    const r = await fetch(s.base + "/api/debug/logicx/key", {
      headers: { authorization: "Bearer t" },
    });
    const { key } = (await r.json()) as { key: string };
    assert.equal((await fetch(`${s.base}/api/debug/logicx?k=${key}`)).status, 200);
    await s.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("separate media and config folders, secrets from files, read-only config", async () => {
  const root = mkdtempSync(join(tmpdir(), "poprecord-start-"));
  const data = join(root, "data");
  const media = join(root, "audio");
  const conf = join(root, "conf");
  mkdirSync(conf);
  writeFileSync(join(root, "group.txt"), "from-file\n");
  try {
    const s = await start(data, {
      POPRECORD_MEDIA: media,
      POPRECORD_CONFIG: conf,
      POPRECORD_GROUP_PASSWORD_FILE: join(root, "group.txt"),
      POPRECORD_API_TOKEN: "t",
    });
    assert.ok(existsSync(join(conf, "config.json")), "config.json in the config folder");
    assert.ok(!existsSync(join(data, "config.json")));
    const auth = { authorization: "Bearer t", "content-type": "application/json" };
    const login = (pw: string) =>
      fetch(s.base + "/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: pw }),
      });
    assert.equal((await login("from-file")).status, 200);
    const p = await (
      await fetch(s.base + "/api/projects", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "T",
          sampleRate: 48000,
          frames: 48000,
          meta: { pistes: [] },
        }),
      })
    ).json();
    const wav = Buffer.alloc(44 + 96);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + 96, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(96000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(96, 40);
    const r = await fetch(`${s.base}/api/projects/${(p as any).project.id}/refs?name=g`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "audio/wav" },
      body: wav,
    });
    assert.equal(r.status, 201, await r.text());
    const files = readdirSync(media, { recursive: true }).map(String);
    assert.ok(
      files.some((f) => f.endsWith(".wav")),
      "audio in the media folder",
    );
    assert.ok(!existsSync(join(data, "media")));
    await s.stop();
    // read-only config folder: starts, keeps the stored secrets, takes new ones from the env in memory
    chmodSync(join(conf, "config.json"), 0o444);
    chmodSync(conf, 0o555);
    const s2 = await start(data, {
      POPRECORD_MEDIA: media,
      POPRECORD_CONFIG: join(conf, "config.json"),
      POPRECORD_ADMIN_PASSWORD: "adm",
    });
    assert.match(s2.log(), /read-only/);
    const l2 = await fetch(s2.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "adm" }),
    });
    assert.equal(l2.status, 200);
    assert.equal(
      (await fetch(s2.base + "/api/projects", { headers: { authorization: "Bearer t" } })).status,
      200,
    );
    await s2.stop();
  } finally {
    chmodSync(conf, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});
