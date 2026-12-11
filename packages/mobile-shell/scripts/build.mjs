import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
rmSync(distDir, { recursive: true, force: true });

// 1. ESM library build for tests and tooling
await build({
  entryPoints: {
    index: join(root, "src/index.ts"),
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  outdir: distDir,
  logLevel: "warning",
});

// 2. Standalone minified IIFE shell bundle for Android WebView & iOS WKWebView defaultClientWorld
const shellPath = join(distDir, "sprout-shell.js");
await build({
  entryPoints: [join(root, "src/browserEntry.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["chrome100", "safari15"],
  platform: "browser",
  outfile: shellPath,
  logLevel: "warning",
});

// 3. Static zero-unsafe-sink security gate on built shell bundle
const shellCode = readFileSync(shellPath, "utf8");
const FORBIDDEN_PATTERNS = [
  ["innerHTML", /\binnerHTML\b/],
  ["outerHTML", /\bouterHTML\b/],
  ["insertAdjacentHTML", /\binsertAdjacentHTML\b/],
  ["document.write", /\bdocument\.write\b/],
  ["eval()", /\beval\s*\(/],
  ["new Function", /\bnew\s+Function\b/],
  ["unsafe-inline", /unsafe-inline/],
];
for (const [label, regex] of FORBIDDEN_PATTERNS) {
  if (regex.test(shellCode)) {
    throw new Error(`Security gate failed: forbidden sink "${label}" found in dist/sprout-shell.js`);
  }
}

const rawBytes = Buffer.byteLength(shellCode, "utf8");
const gzipBytes = gzipSync(shellCode, { level: 9 }).byteLength;
const MAX_GZIP_BYTES = 18_432; // 18 KiB budget
if (gzipBytes > MAX_GZIP_BYTES) {
  throw new Error(
    `Size gate failed: dist/sprout-shell.js gzip (${gzipBytes} B) exceeds ${MAX_GZIP_BYTES} B budget`,
  );
}

// 4. Write template HTML (host substitutes __SPROUT_NONCE__ per WebView instance) and integrity manifest
const htmlTemplate = [
  "<!DOCTYPE html>",
  '<html lang="en" dir="ltr">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">',
  '<meta name="referrer" content="no-referrer">',
  '<script nonce="__SPROUT_NONCE__" src="sprout-shell.js" defer></script>',
  "</head>",
  '<body><div id="sprout-root" data-sprout-content=""></div></body>',
  "</html>",
].join("");
writeFileSync(join(distDir, "sprout-shell.html"), htmlTemplate, "utf8");

const sha256 = createHash("sha256").update(shellCode).digest("hex");
writeFileSync(
  join(distDir, "manifest.json"),
  JSON.stringify(
    {
      shellVersion: "2.0.0",
      protocolVersion: 2,
      rawBytes,
      gzipBytes,
      sha256,
      securityAudit: "pass:zero-innerHTML-zero-eval-zero-unsafe-inline",
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
