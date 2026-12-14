import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const localRequire = createRequire(import.meta.url);
const pkg = localRequire("./package.json") as { version?: string };
const tailwindConfig = localRequire("./tailwind.config.cjs");
const tailwindcss = localRequire("tailwindcss");
const autoprefixer = localRequire("autoprefixer");
const localSource = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  publicDir: "public",
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? "0.0.0"),
  },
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
