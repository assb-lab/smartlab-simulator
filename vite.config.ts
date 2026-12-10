import { defineConfig } from "vite-plus";
import solid from "@solidjs/vite-plugin";
import tailwind from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  base: "./",
  server: { forwardConsole: false },
  plugins: [solid({ performanceTracks: false }), tailwind(), viteSingleFile()],
});
