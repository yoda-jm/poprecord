/** npm run dev: the API (data in ./data, dev passwords) and the Vite dev server, together. */
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const procs = [
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "apps/server/src/main.ts"], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      PORT: process.env.PORT ?? "8080",
      POPRECORD_DATA: process.env.POPRECORD_DATA ?? resolve(ROOT, "data"),
      POPRECORD_GROUP_PASSWORD: process.env.POPRECORD_DEV_GROUP_PASSWORD ?? "groupe",
      POPRECORD_ADMIN_PASSWORD: process.env.POPRECORD_DEV_ADMIN_PASSWORD ?? "admin",
      POPRECORD_API_TOKEN: process.env.POPRECORD_DEV_API_TOKEN ?? "dev",
    },
  }),
  spawn("npm", ["run", "dev", "-w", "@poprecord/web"], { cwd: ROOT, stdio: "inherit" }),
];
const stop = () => procs.forEach((p) => p.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const p of procs) p.on("exit", stop);
