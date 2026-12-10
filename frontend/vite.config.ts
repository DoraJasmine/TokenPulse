import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const legacyRoot = createRequire(new URL("../package.json", import.meta.url));
const legacySource = fileURLToPath(new URL("../web/src", import.meta.url));
const localSource = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": legacySource },
    dedupe: ["react", "react-dom"],
  },
  css: {
    postcss: {
      plugins: [
        legacyRoot("tailwindcss")({
          ...legacyRoot("./tailwind.config.js"),
          content: [`${legacySource}/components/ui/**/*.{jsx,js}`, `${localSource}/**/*.{tsx,ts}`],
        }),
        legacyRoot("autoprefixer")(),
      ],
    },
  },
});
