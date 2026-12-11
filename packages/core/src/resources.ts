/**
 * Resource URL policy & validation on both sides of the host's resolver.
 *
 * Single-sources inline data-URL image validation (`inlineImage`) from `@sprout-build/protocol`
 * so sanitizer, host resolver, and cross-platform static renderers never drift.
 */
import {
  MAX_INLINE_IMAGE_PIXELS,
  MAX_INLINE_IMAGE_SIDE,
  inlineImage,
} from "@sprout-build/protocol/vnode";
import { MAX_ATTRIBUTE_TEXT } from "./types.js";
import type { ResourceKind } from "./types.js";

export { MAX_INLINE_IMAGE_PIXELS, MAX_INLINE_IMAGE_SIDE, inlineImage };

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

const HTTP = /^https?:\/\//i;
// Reject percent-encoded traversal segments (`%2e`, `%2f`, `%5c`) that reverse proxies may decode.
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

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

/** What the host's resolver returned -> the URL for the tree, or undefined. */
export function checkResolvedResource(
  answer: unknown,
  kind: ResourceKind,
  policy?: ResourcePolicy,
): string | undefined {
  if (
    typeof answer !== "string" ||
    answer === "" ||
    answer.length > MAX_ATTRIBUTE_TEXT ||
    /[\s\p{C}]/u.test(answer) ||
    answer.includes("\\")
  ) {
    return undefined;
  }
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
 * only with `policy.resourceBase`, a relative path that stays strictly under that directory.
 */
export function guestResourceUrl(text: string, policy?: ResourcePolicy): string | undefined {
  if (
    !text ||
    text.length > MAX_ATTRIBUTE_TEXT ||
    /[\s\p{C}]/u.test(text) ||
    text.includes("\\") ||
    ENCODED_TRAVERSAL_RE.test(text)
  ) {
    return undefined;
  }
  if (HTTP.test(text)) {
    const url = parse(text);
    return url &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === ""
      ? url.href
      : undefined;
  }
  const baseText = policy?.resourceBase;
  // A scheme, a protocol-relative "//host", or an absolute path "/x" is not a path under the base.
  if (
    baseText === undefined ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(text) ||
    text.startsWith("/")
  ) {
    return undefined;
  }
  const normalizedBase = baseText.endsWith("/") ? baseText : `${baseText}/`;
  const base = parse(normalizedBase);
  if (!base || !HTTP.test(normalizedBase) || !allowedRemote(base, { ...policy, origins: undefined })) {
    return undefined;
  }
  const url = parse(text, base.href);
  if (
    !url ||
    url.origin !== base.origin ||
    !url.pathname.startsWith(base.pathname) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined;
  }
  return url.href;
}
