import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In development the API runs separately; in production the API serves the built SPA from the same origin.
    proxy: { "/api": { target: "http://localhost:3000", changeOrigin: false } },
  },
});
