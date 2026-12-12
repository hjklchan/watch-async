import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/chromium",
    emptyOutDir: true,
    rollupOptions: {
      input: { room: "room.html", background: "src/background.ts" },
      output: { entryFileNames: "[name].js" },
    },
  },
});
