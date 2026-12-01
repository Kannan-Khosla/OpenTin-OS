import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 4317,
    strictPort: true,
    proxy: { "/api": { target: process.env.MINUTE_BOOK_API_ORIGIN || "http://127.0.0.1:4318", changeOrigin: true } },
    fs: {
      strict: true,
      deny: [".env", ".env.*", "*.{crt,pem}", "**/data/**", "**/tests/**"],
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4317,
    strictPort: true,
    proxy: { "/api": { target: "http://127.0.0.1:4318", changeOrigin: true } },
  },
});
