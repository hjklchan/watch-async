import { build } from "vite";
import { copyFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
await build({ root, configFile: path.join(root, "vite.config.ts") });
// Content scripts must be self-contained; MV3 does not load them as ES modules.
await build({
  root,
  configFile: false,
  build: {
    outDir: "dist/chromium",
    emptyOutDir: false,
    lib: {
      entry: path.join(root, "src/content/index.ts"),
      name: "WatchSyncContent",
      formats: ["iife"],
      fileName: () => "content.js",
    },
  },
});
await copyFile(path.join(root, "manifests/chromium.json"), path.join(root, "dist/chromium/manifest.json"));
const manifest = JSON.parse(await readFile(path.join(root, "dist/chromium/manifest.json"), "utf8"));
if (manifest.version !== JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version) {
  throw new Error("Manifest and package versions differ");
}
