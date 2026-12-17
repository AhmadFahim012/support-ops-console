import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In development the API runs separately; in production the API serves the built SPA from the same origin.
    // API_PROXY lets the dev UI run against another instance (e.g. the deployed API) without a local server.
    proxy: { "/api": { target: process.env.API_PROXY ?? "http://localhost:3000", changeOrigin: !!process.env.API_PROXY } },
  },
});
