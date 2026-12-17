import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const ROOT = resolve(__dirname, "../..");

/** Dev: the API runs on POPRECORD_DEV_API (npm run dev starts both); HTTPS cert for phones on the LAN. */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ROOT, "");
  const cert = env.POPRECORD_DEV_HTTPS_CERT ? resolve(ROOT, env.POPRECORD_DEV_HTTPS_CERT) : "";
  const key = env.POPRECORD_DEV_HTTPS_KEY ? resolve(ROOT, env.POPRECORD_DEV_HTTPS_KEY) : "";
  const https =
    cert && key && existsSync(cert) && existsSync(key)
      ? { cert: readFileSync(cert), key: readFileSync(key) }
      : undefined;
  return {
    envDir: ROOT,
    plugins: [react()],
    server: {
      host: env.POPRECORD_DEV_HOST || "localhost",
      port: Number(env.POPRECORD_DEV_PORT || 5174),
      https,
      proxy: {
        "/api": { target: env.POPRECORD_DEV_API || "http://localhost:8080", changeOrigin: false },
      },
    },
    build: { target: "es2022", sourcemap: true },
  };
});
