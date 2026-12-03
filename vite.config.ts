import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  publicDir: "web/public",
  // Tests are plain Node tests; booting the Worker under vitest fails on just-bash's CommonJS deps.
  plugins: [react(), process.env.VITEST ? null : cloudflare()],
  test: {
    exclude: ["node_modules/**", ".worktrees/**"],
  },
});
