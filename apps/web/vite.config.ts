import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const server = process.env.OPENBOT_SERVER_URL ?? "http://127.0.0.1:7420";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: server, changeOrigin: false, ws: true },
    },
  },
  preview: {
    proxy: {
      "/api": { target: server, changeOrigin: false, ws: true },
    },
  },
});
