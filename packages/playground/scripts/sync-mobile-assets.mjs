#!/usr/bin/env node
/**
 * Syncs the offline Vite mobile-card-host bundle and built-in sample catalog JSON
 * into `mobile/kotlin/sprout-playground-android/src/main/assets/`.
 *
 * Keeps generated multi-MB Vite bundles out of git while guaranteeing Gradle APK builds
 * always embed the exact latest `@sprout-build/*` mobile-host assets.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const playgroundDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(playgroundDir, "..", "..");
const distHostDir = path.join(playgroundDir, "dist", "mobile-host");
const androidAssetsDir = path.join(
  repoRoot,
  "mobile",
  "kotlin",
  "sprout-playground-android",
  "src",
  "main",
  "assets",
);
const targetHostDir = path.join(androidAssetsDir, "sprout-card-host");

// 1. Build offline mobile-host bundle
execFileSync("pnpm", ["exec", "vite", "build", "--config", "vite.mobile-host.config.ts"], {
  cwd: playgroundDir,
  stdio: "inherit",
});

// 2. Copy dist/mobile-host -> android assets/sprout-card-host
fs.rmSync(targetHostDir, { recursive: true, force: true });
fs.mkdirSync(targetHostDir, { recursive: true });
fs.cpSync(distHostDir, targetHostDir, { recursive: true });

// 3. Export built-in DEMO_SAMPLES -> android assets/sprout-samples.json
const bundled = await esbuild.build({
  entryPoints: [path.join(playgroundDir, "src", "web", "samples.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const code = bundled.outputFiles[0]?.text;
if (!code) {
  throw new Error("Failed to bundle samples.ts for mobile export");
}
const tmpFile = path.join(playgroundDir, "dist", ".mobile-samples-export.mjs");
fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
fs.writeFileSync(tmpFile, code, "utf8");
try {
  const mod = await import(`${pathToFileURL(tmpFile).href}?t=${Date.now()}`);
  const samples = Array.isArray(mod.DEMO_SAMPLES) ? mod.DEMO_SAMPLES : [];
  fs.mkdirSync(androidAssetsDir, { recursive: true });
  fs.writeFileSync(
    path.join(androidAssetsDir, "sprout-samples.json"),
    JSON.stringify(samples, null, 2) + "\n",
    "utf8",
  );
  console.log(
    `Synced mobile-host assets (${fs.readdirSync(path.join(targetHostDir, "assets")).length} asset files) and ${samples.length} built-in samples -> ${path.relative(repoRoot, androidAssetsDir)}`,
  );
} finally {
  fs.rmSync(tmpFile, { force: true });
}
