import type { ModuleProvider, ParsedPackageSpecifier } from "./types.js";

const SAFE_PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const SAFE_VERSION_RE = /^[0-9A-Za-z._^~+-]{1,48}$/;
const SAFE_SUBPATH_RE = /^[A-Za-z0-9._/@-]{1,160}$/;

export function parsePackageSpecifier(raw: string): ParsedPackageSpecifier | null {
  if (typeof raw !== "string") return null;
  const spec = raw.trim();
  if (!spec || spec.length > 256 || /[\s\p{C}\\]/u.test(spec)) return null;
  // Block relative paths, URLs, data:, file:, javascript:, node:, and traversal segments.
  if (
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.includes("..") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)
  ) {
    return null;
  }

  let pkgPart: string;
  let rest = "";
  if (spec.startsWith("@")) {
    const firstSlash = spec.indexOf("/");
    if (firstSlash <= 1) return null;
    const secondSlash = spec.indexOf("/", firstSlash + 1);
    if (secondSlash === -1) {
      pkgPart = spec;
    } else {
      pkgPart = spec.slice(0, secondSlash);
      rest = spec.slice(secondSlash + 1);
    }
  } else {
    const slash = spec.indexOf("/");
    if (slash === -1) {
      pkgPart = spec;
    } else {
      pkgPart = spec.slice(0, slash);
      rest = spec.slice(slash + 1);
    }
  }

  let packageName = pkgPart;
  let version: string | undefined;
  const atIdx = pkgPart.startsWith("@") ? pkgPart.indexOf("@", 1) : pkgPart.indexOf("@");
  if (atIdx !== -1) {
    packageName = pkgPart.slice(0, atIdx);
    version = pkgPart.slice(atIdx + 1);
    if (!version || !SAFE_VERSION_RE.test(version)) return null;
  }

  if (!SAFE_PKG_NAME_RE.test(packageName)) return null;
  if (rest && (!SAFE_SUBPATH_RE.test(rest) || rest.includes("//"))) return null;

  return {
    raw: spec,
    packageName,
    ...(version ? { version } : {}),
    ...(rest ? { subpath: rest } : {}),
  };
}

// ---- Built-in CDN & Local Mirror Providers ---------------------------------

export function esmShProvider(origin = "https://esm.sh"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "esm.sh",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/${pkg}${ver}${sub}?bundle&target=es2020&external=react,react/jsx-runtime`;
    },
  };
}

export function jsDelivrProvider(origin = "https://cdn.jsdelivr.net"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "jsdelivr",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/npm/${pkg}${ver}${sub}/+esm`;
    },
  };
}

export function unpkgProvider(origin = "https://unpkg.com"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "unpkg",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/${pkg}${ver}${sub}?module`;
    },
  };
}

export function cdnjsProvider(origin = "https://cdnjs.cloudflare.com"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "cdnjs",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const file = subpath || `${pkg}.min.js`;
      return `${cleanOrigin}/ajax/libs/${pkg}/${version}/${file}`;
    },
  };
}

export function localMirrorProvider(opts: {
  readonly name?: string;
  readonly baseUrl: string;
  readonly resolvePath?: (pkg: string, version: string, subpath?: string) => string;
}): ModuleProvider {
  const cleanBase = opts.baseUrl.replace(/\/+$/, "");
  const origin = new URL(cleanBase).origin;
  return {
    name: opts.name ?? "local-mirror",
    allowedOrigins: [origin],
    resolveUrl(pkg, version, subpath) {
      if (opts.resolvePath) {
        const rel = opts.resolvePath(pkg, version, subpath).replace(/^\/+/, "");
        return `${cleanBase}/${rel}`;
      }
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "/index.js";
      return `${cleanBase}/${pkg}${ver}${sub}`;
    },
  };
}

// ---- SRI & UTF-8 helpers ---------------------------------------------------


export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}


export async function computeSriDigest(
  bytes: Uint8Array,
  algo: "SHA-256" | "SHA-384" | "SHA-512" = "SHA-256",
): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest(algo, copy);
  const prefix = algo.toLowerCase().replace("-", "");
  return `${prefix}-${bytesToBase64(new Uint8Array(digest))}`;
}


export async function verifySri(bytes: Uint8Array, expected: string): Promise<boolean> {
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/i.exec(expected.trim());
  if (!match) return false;
  const algoMap = {
    sha256: "SHA-256",
    sha384: "SHA-384",
    sha512: "SHA-512",
  } as const;
  const algo = algoMap[match[1]!.toLowerCase() as keyof typeof algoMap];
  const actual = await computeSriDigest(bytes, algo);
  return actual !== undefined && actual === `${match[1]!.toLowerCase()}-${match[2]!}`;
}


export function isAllowedContentType(ct: string | null): boolean {
  if (!ct) return true;
  const mime = ct.split(";", 1)[0]!.trim().toLowerCase();
  return (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/ecmascript" ||
    mime === "text/ecmascript" ||
    mime === "text/plain"
  );
}


export async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string; bytes: Uint8Array } | { ok: false; reason: string }> {
  const contentLen = response.headers?.get?.("content-length");
  if (contentLen) {
    const parsedLen = Number(contentLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, reason: `Module exceeds byte cap (${parsedLen} > ${maxBytes} B)` };
    }
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    const bytes = utf8Bytes(text);
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: `Module exceeds byte cap (${bytes.byteLength} > ${maxBytes} B)` };
    }
    return { ok: true, text, bytes };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: `Module exceeds byte cap (>${maxBytes} B)` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  return { ok: true, text, bytes: merged };
}


export function extractReexportStubTarget(source: string): string | null {
  if (source.length === 0 || source.length > 2048) return null;
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .trim();
  if (!stripped) return null;
  const stmts = stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (stmts.length === 0 || stmts.length > 4) return null;
  let target: string | null = null;
  const reexportRe = /^export\s+(?:\*|\{[^}]*\})\s+from\s+(["'])((?:\/|\.\.?\/)[^"']+)\1$/;
  for (const stmt of stmts) {
    const m = reexportRe.exec(stmt);
    if (!m) return null;
    const p = m[2]!;
    if (target === null) {
      target = p;
    } else if (target !== p) {
      return null;
    }
  }
  return target;
}

