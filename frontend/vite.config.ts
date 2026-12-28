import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const localRequire = createRequire(import.meta.url);
const manifest = readFileSync(new URL("../Cargo.toml", import.meta.url), "utf8");
const workspacePackage = manifest.split(/^\s*\[workspace\.package\]\s*(?:#.*)?$/m)[1]?.split(/^\s*\[/m)[0];
const version = workspacePackage?.match(/^\s*version\s*=\s*["']([^"'\r\n]+)["']\s*(?:#.*)?$/m)?.[1];
if (!version?.trim()) throw new Error("Missing [workspace.package].version in Cargo.toml");
const tailwindConfig = localRequire("./tailwind.config.cjs");
const tailwindcss = localRequire("tailwindcss");
const autoprefixer = localRequire("autoprefixer");
const localSource = fileURLToPath(new URL("./src", import.meta.url));
const apiTarget = process.env.VITE_API_TARGET?.trim();

export default defineConfig({
  publicDir: "public",
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: apiTarget
    ? {
        host: "127.0.0.1",
        proxy: {
          "/api": {
            target: apiTarget,
            changeOrigin: true,
            headers: { origin: apiTarget },
          },
        },
      }
    : undefined,
  plugins: [react()],
  resolve: {
    alias: { "@": localSource },
    dedupe: ["react", "react-dom"],
  },
  css: {
    postcss: {
      plugins: [tailwindcss(tailwindConfig), autoprefixer()],
    },
  },
});
