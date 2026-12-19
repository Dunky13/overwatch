/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const hub = process.env.HUB_URL ?? "http://localhost:8787";

export default defineConfig({
  plugins: [react()],
  server: { host: true, port: 5173, proxy: { "/api": { target: hub, changeOrigin: false } } },
  build: { outDir: "dist", sourcemap: false },
  test: {
    environment: "happy-dom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    css: false,
  },
});
