/**
 * Hardened SPA static file server with strict `relative()` root containment and security headers.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { SECURITY_HEADERS } from "./auth";

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".webp": "image/webp",
};

export function serveStaticFile(
  staticRoot: string,
  pathname: string,
  res: ServerResponse,
): boolean {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS).end("Bad Request");
    return true;
  }
  if (decodedPath.includes("\0")) {
    res.writeHead(400, SECURITY_HEADERS).end("Bad Request");
    return true;
  }
  const rel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const candidate = resolve(staticRoot, rel);
  const relToRoot = relative(staticRoot, candidate);
  const inside = relToRoot !== "" && !relToRoot.startsWith("..") && !isAbsolute(relToRoot);
  if (!inside) {
    res.writeHead(403, SECURITY_HEADERS).end("Forbidden");
    return true;
  }
  const target =
    existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(staticRoot, "index.html");
  if (!existsSync(target)) return false;

  const data = readFileSync(target);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": MIME[extname(target)] ?? "application/octet-stream",
    "Content-Length": data.length,
  });
  res.end(data);
  return true;
}
