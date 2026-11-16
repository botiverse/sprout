/**
 * What a URL the page would LOAD may be, on both sides of the host's resolver
 * (DECISIONS-step5 items 8 and 11).
 *
 * The resolver is trusted host code, but "it returned a string" is not "the resource is
 * authorised". Its answer is checked by use, protocol and scope before it reaches a tree:
 *   - `https:` (the default), without credentials in the URL, and inside
 *     `ResourcePolicy.origins` when the host lists origins;
 *   - `http:` only for an origin the host named in `httpOrigins` (a development server);
 *   - `blob:` only when the host says it minted that URL for THIS surface (`ownsBlob`);
 *   - `data:` only as a bounded inline picture (below), and only for an image;
 *   - nothing else: `file:`, `javascript:`, `ftp:`, a relative or protocol-relative
 *     path, a URL with a user name or password, text with white space or control
 *     characters.
 *
 * An INLINE PICTURE (the one resource that needs no resolver) is a `data:` URL of at
 * most MAX_DATA_IMAGE_CHARS characters (8000; a legal one is ASCII, so that is bytes)
 * that is base64 of a PNG, JPEG or WebP: the declared type must be the type of the bytes
 * (signature), the picture must be static (no APNG `acTL`, no WebP `ANIM`), and its
 * declared size must be readable and at most MAX_INLINE_IMAGE_SIDE on a side and
 * MAX_INLINE_IMAGE_PIXELS in all. SVG, GIF and anything else needs the host's explicit
 * resource policy (its resolver returning a URL it serves). This is a check of the
 * HEADER the bytes declare, not a decode: it bounds what a decoder is asked to allocate,
 * it does not prove the rest of the file is well formed.
 *
 * What the GUEST wrote is shown to the resolver only as an absolute http(s) URL without
 * credentials. A relative path is refused unless the host gave `resourceBase`: then it
 * is resolved against that base (never against the page's own URL) and must stay under
 * the base's directory.
 */
import { MAX_ATTRIBUTE_TEXT, MAX_DATA_IMAGE_CHARS } from "@genui/protocol";
import type { ResourceKind } from "@genui/protocol";

export const MAX_INLINE_IMAGE_SIDE = 2048;
export const MAX_INLINE_IMAGE_PIXELS = 1048576;

export interface ResourcePolicy {
  /** Origins (`https://cdn.example`) a resolved https URL must be in. Absent: any https
   *  origin the resolver returns. */
  origins?: readonly string[];
  /** http origins that are allowed at all (`http://localhost:5173`). Absent: none. */
  httpOrigins?: readonly string[];
  /** Whether a `blob:` URL is one the host minted for this surface. Absent: no blob URL passes. */
  ownsBlob?(url: string): boolean;
  /** A trusted absolute https (or allowed http) URL of a directory: the guest's relative
   *  resource paths are resolved against it. Absent: relative paths are refused. */
  resourceBase?: string;
}

const INLINE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

function decode(base64: string): Uint8Array | null {
  if (base64.length % 4 !== 0) return null;
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
const ascii = (bytes: Uint8Array, at: number, text: string): boolean => {
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
};
const find = (bytes: Uint8Array, text: string, from: number): number => {
  for (let i = from; i + text.length <= bytes.length; i++) if (ascii(bytes, i, text)) return i;
  return -1;
};
const be32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

/** The declared pixel size of the picture, or null when it cannot be read or the file is animated. */
function sizeOf(type: string, b: Uint8Array): { width: number; height: number } | null {
  if (type === "png") {
    // Signature, then the IHDR chunk: width and height as big-endian 32-bit numbers.
    if (b.length < 33 || be32(b, 0) !== 0x89504e47 || be32(b, 4) !== 0x0d0a1a0a || !ascii(b, 12, "IHDR")) return null;
    if (find(b, "acTL", 8) >= 0) return null;
    return { width: be32(b, 16), height: be32(b, 20) };
  }
  if (type === "jpeg") {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
    // Segments until a start-of-frame marker (SOF0..SOF15 without DHT, JPG and DAC).
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1]!;
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: (b[at + 5]! << 8) | b[at + 6]!, width: (b[at + 7]! << 8) | b[at + 8]! };
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2;
        continue;
      }
      at += 2 + ((b[at + 2]! << 8) | b[at + 3]!);
    }
    return null;
  }
  // WebP: RIFF <size> WEBP, then VP8X (extended), "VP8 " (lossy) or VP8L (lossless).
  if (b.length < 30 || !ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP")) return null;
  if (find(b, "ANIM", 12) >= 0 || find(b, "ANMF", 12) >= 0) return null;
  if (ascii(b, 12, "VP8X")) {
    if ((b[20]! & 0x02) !== 0) return null; // the animation flag
    return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
  }
  if (ascii(b, 12, "VP8 ")) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
  }
  if (ascii(b, 12, "VP8L")) {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

/** A bounded static inline PNG / JPEG / WebP (see the header), returned as given; else undefined. */
export function inlineImage(value: string): string | undefined {
  if (value.length > MAX_DATA_IMAGE_CHARS) return undefined;
  const match = INLINE.exec(value);
  if (!match) return undefined;
  const bytes = decode(match[2]!);
  const size = bytes ? sizeOf(match[1]!, bytes) : null;
  if (!size || size.width < 1 || size.height < 1 || size.width > MAX_INLINE_IMAGE_SIDE || size.height > MAX_INLINE_IMAGE_SIDE || size.width * size.height > MAX_INLINE_IMAGE_PIXELS) return undefined;
  return value;
}

const HTTP = /^https?:\/\//i;
const parse = (text: string, base?: string): URL | null => {
  try {
    return base === undefined ? new URL(text) : new URL(text, base);
  } catch {
    return null;
  }
};
/** An absolute http(s) URL that may be loaded under the policy (protocol, credentials, origin). */
function allowedRemote(url: URL, policy: ResourcePolicy | undefined): boolean {
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return !policy?.origins || policy.origins.includes(url.origin);
  return url.protocol === "http:" && policy?.httpOrigins?.includes(url.origin) === true;
}

/** What the host's resolver returned -> the URL for the tree, or undefined (see the header). */
export function checkResolvedResource(answer: unknown, kind: ResourceKind, policy?: ResourcePolicy): string | undefined {
  if (typeof answer !== "string" || answer === "" || answer.length > MAX_ATTRIBUTE_TEXT || /[\s\p{C}]/u.test(answer)) return undefined;
  const lower = answer.toLowerCase();
  if (lower.startsWith("data:")) return kind === "image" ? inlineImage(answer) : undefined;
  if (lower.startsWith("blob:")) {
    try {
      return policy?.ownsBlob?.(answer) === true ? answer : undefined;
    } catch {
      return undefined;
    }
  }
  if (!HTTP.test(answer)) return undefined;
  const url = parse(answer);
  return url && allowedRemote(url, policy) ? answer : undefined;
}

/**
 * What the guest wrote as a resource URL -> the absolute URL the resolver is asked
 * about, or undefined (never asked): an absolute http(s) URL without credentials, or,
 * only with `policy.resourceBase`, a relative path that stays under that base.
 */
export function guestResourceUrl(text: string, policy?: ResourcePolicy): string | undefined {
  if (/[\p{C}]/u.test(text) || text.includes("\\")) return undefined;
  if (HTTP.test(text)) {
    const url = parse(text);
    return url && (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" ? text : undefined;
  }
  const baseText = policy?.resourceBase;
  // A scheme, a protocol-relative "//host" or an absolute path "/x" is not a path under the base.
  if (baseText === undefined || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(text) || text.startsWith("/") || /\s/.test(text)) return undefined;
  const base = parse(baseText);
  if (!base || !HTTP.test(baseText) || !allowedRemote(base, { ...policy, origins: undefined })) return undefined;
  const url = parse(text, base.href);
  const directory = base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1);
  return url && url.origin === base.origin && url.pathname.startsWith(directory) && url.username === "" && url.password === "" ? url.href : undefined;
}
