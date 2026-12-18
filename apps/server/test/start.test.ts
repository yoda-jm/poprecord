/** Start-up: secrets generated on a first start, settings from the environment, the lab off by default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    assert.doesNotMatch(s.log(), /first start/);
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
