import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { prerender } from "./prerender";

export default defineConfig({
  plugins: [react(), prerender()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
  },
});
