/**
 * Host <-> Tier B Mobile WebView Shell Bridge Protocol & Strict Nonce CSP Builder.
 *
 * Security invariants:
 * - Zero untrusted agent JS ever enters the mobile WebView.
 * - Every message carries `mountEpoch` so stale events from recycled pool slots are dropped.
 * - HTTP-header CSP forbids `'unsafe-inline'`, forbids network egress (`connect-src 'none'`),
 *   and restricts scripts & styles strictly to a per-WebView 256-bit CSPRNG nonce.
 */
import type { VNode } from "@sprout-build/protocol";

export interface MobileSproutTheme {
  readonly mode: "light" | "dark";
  readonly fg: string;
  readonly fgMuted: string;
  readonly bg: string;
  readonly bgRaised: string;
  readonly border: string;
  readonly accent: string;
  readonly accentFg: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly radius: string;
}

export interface MobileRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ConflictFieldSummary {
  readonly nodeId: string;
  readonly message: string;
}

export interface ShellFramePayload {
  readonly scopeClass: string;
  readonly css?: string;
  readonly root: VNode | readonly VNode[];
  readonly readOnly?: boolean;
  readonly reducedMotion?: boolean;
  readonly dir?: "ltr" | "rtl";
  readonly maxHeightPx?: number;
  readonly conflicts?: readonly ConflictFieldSummary[];
}

export type HostToShellMessage =
  | {
      readonly type: "mount";
      readonly mountEpoch: number;
      readonly theme?: Partial<MobileSproutTheme> & { readonly mode?: "light" | "dark" };
      readonly frame: ShellFramePayload;
    }
  | {
      readonly type: "patch";
      readonly mountEpoch: number;
      readonly frame: ShellFramePayload;
    }
  | {
      readonly type: "setTheme";
      readonly mountEpoch: number;
      readonly theme: Partial<MobileSproutTheme> & { readonly mode?: "light" | "dark" };
    }
  | {
      readonly type: "setReducedMotion";
      readonly mountEpoch: number;
      readonly reducedMotion: boolean;
    }
  | {
      readonly type: "setDir";
      readonly mountEpoch: number;
      readonly dir: "ltr" | "rtl";
    }
  | {
      readonly type: "setReadOnly";
      readonly mountEpoch: number;
      readonly readOnly: boolean;
    }
  | {
      readonly type: "setConflicts";
      readonly mountEpoch: number;
      readonly conflicts: readonly ConflictFieldSummary[];
    }
  | {
      readonly type: "overlayResult";
      readonly mountEpoch: number;
      readonly requestId: string;
      readonly cancelled: boolean;
      readonly value?: string | readonly string[];
    }
  | {
      readonly type: "reset";
      readonly mountEpoch: number;
    };

export interface ShellEventPayload {
  readonly value?: string;
  readonly selectedValues?: readonly string[];
  readonly checked?: boolean;
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly href?: string;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly rectLeft?: number;
  readonly rectTop?: number;
  readonly rectWidth?: number;
  readonly rectHeight?: number;
  readonly pointerType?: string;
}

export interface SelectOverlayOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export type ShellOverlayRequest =
  | {
      readonly kind: "select";
      readonly nodeId: string;
      readonly multiple: boolean;
      readonly options: readonly SelectOverlayOption[];
      readonly selected: readonly string[];
      readonly anchorRect: MobileRect;
    }
  | {
      readonly kind: "datePicker";
      readonly nodeId: string;
      readonly inputType: "date" | "time" | "datetime-local";
      readonly value: string;
      readonly min?: string;
      readonly max?: string;
      readonly anchorRect: MobileRect;
    }
  | {
      readonly kind: "popover";
      readonly nodeId: string;
      readonly title?: string;
      readonly description?: string;
      readonly contentVNodes?: readonly VNode[];
      readonly side?: string;
      readonly align?: string;
      readonly anchorRect: MobileRect;
    }
  | {
      readonly kind: "tooltip";
      readonly nodeId: string;
      readonly text: string;
      readonly anchorRect: MobileRect;
    };

export type ShellToHostMessage =
  | { readonly type: "ready"; readonly protocolVersion: 2; readonly shellVersion: string }
  | {
      readonly type: "event";
      readonly mountEpoch: number;
      readonly nodeId: string;
      readonly eventName: string;
      readonly trusted: boolean;
      readonly payload?: ShellEventPayload;
    }
  | {
      readonly type: "resize";
      readonly mountEpoch: number;
      readonly heightCssPx: number;
      readonly overflowedMaxHeight: boolean;
      readonly scrollableRects: readonly MobileRect[];
    }
  | {
      readonly type: "focusCaret";
      readonly mountEpoch: number;
      readonly nodeId: string;
      readonly rect: MobileRect;
    }
  | {
      readonly type: "overlayRequest";
      readonly mountEpoch: number;
      readonly requestId: string;
      readonly overlay: ShellOverlayRequest;
    }
  | {
      readonly type: "secretInput";
      readonly mountEpoch: number;
      readonly nodeId: string;
      readonly fieldName: string;
      readonly label?: string;
      readonly keyId?: string;
      readonly anchorRect: MobileRect;
    }
  | {
      readonly type: "error";
      readonly mountEpoch: number;
      readonly code: string;
      readonly message: string;
    };

export const MOBILE_SHELL_VERSION = "2.0.0";
export const ANDROID_SHELL_ORIGIN = "https://sprout.localhost";
export const IOS_SHELL_SCHEME = "sprout-local:";

const NONCE_PATTERN = /^[A-Za-z0-9+/_=-]{16,128}$/;

/**
 * Builds the strict HTTP-header Content-Security-Policy for both Android WebViewAssetLoader
 * and iOS WKURLSchemeHandler responses.
 * - Zero `'unsafe-inline'` for scripts or styles.
 * - Zero network egress (`connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`).
 */
export function buildStrictShellCsp(nonce: string, extraImgOrigins: readonly string[] = []): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Sprout mobile shell CSP nonce must be 16-128 base64/url-safe characters");
  }
  const safeOrigins = extraImgOrigins.filter((o) => /^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(o));
  const imgSources = ["data:", ANDROID_SHELL_ORIGIN, IOS_SHELL_SCHEME, ...safeOrigins].join(" ");
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `img-src ${imgSources}`,
    "font-src 'self'",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * Renders the minimal static shell HTML document with a per-instance CSPRNG nonce.
 * No inline scripts exist; on iOS (`allowsContentJavaScript = false`), the shell script
 * is injected into `WKContentWorld.defaultClientWorld` rather than `pageWorld`.
 */
export function buildShellHtmlDocument(options: {
  readonly nonce: string;
  readonly scriptSrc?: string;
  readonly lang?: string;
  readonly dir?: "ltr" | "rtl";
}): string {
  if (!NONCE_PATTERN.test(options.nonce)) {
    throw new Error("Invalid CSP nonce");
  }
  const dir = options.dir === "rtl" ? "rtl" : "ltr";
  const lang = options.lang && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(options.lang) ? options.lang : "en";
  const scriptTag = options.scriptSrc
    ? `<script nonce="${options.nonce}" src="${options.scriptSrc}" defer></script>`
    : "";
  return [
    "<!DOCTYPE html>",
    `<html lang="${lang}" dir="${dir}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">',
    '<meta name="referrer" content="no-referrer">',
    scriptTag,
    "</head>",
    '<body><div id="sprout-root" data-sprout-content=""></div></body>',
    "</html>",
  ].join("");
}
