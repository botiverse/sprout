import { FORBIDDEN_IDENTIFIER_NAMES } from "../constants.js";
import { isPlainObject, setOwnProp } from "../value.js";
import { MAX_VNODE_ARRAY_PROP_LENGTH, SAFE_ID_RE, isAllowedVNodeEvent } from "./allowlists.js";

export const HOST_SECRET_ATTR = "data-sprout-secret" as const;

export interface StaticEventLike {
  readonly type?: unknown;
  readonly nativeEvent?: unknown;
  readonly target?: unknown;
  readonly currentTarget?: unknown;
  readonly isTrusted?: unknown;
  readonly isComposing?: unknown;
}

const STR_EV_KEYS = ["key", "code"] as const;
const BOOL_EV_KEYS = ["altKey", "ctrlKey", "metaKey", "shiftKey", "repeat", "isComposing", "isTrusted"] as const;
const NUM_EV_KEYS = ["button", "buttons", "clientX", "clientY", "offsetX", "offsetY"] as const;

function isSecretTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { type?: unknown; closest?: (sel: string) => unknown };
  if (typeof el.type === "string" && el.type.toLowerCase() === "password") return true;
  try {
    if (typeof el.closest === "function" && el.closest("[data-sprout-secret]")) return true;
  } catch {
    return true;
  }
  return false;
}

/** Extracts safe scalar DOM event fields for sandbox dispatch (zero DOM/React globals; blocks secret targets). */
export function extractVNodeEventArgument(event: StaticEventLike): {
  readonly $event: Record<string, string | number | boolean | readonly string[]>;
} {
  const f: Record<string, string | number | boolean | readonly string[]> = {};
  const native = (event.nativeEvent ?? event) as Record<string, unknown>;
  const target = event.target as {
    value?: unknown;
    checked?: unknown;
    multiple?: unknown;
    selectedOptions?: unknown;
  } | null;
  const secret = isSecretTarget(target);
  if (typeof event.type === "string") f.type = event.type;
  if (!secret) {
    if (typeof target?.value === "string") f.value = target.value;
    if (typeof target?.checked === "boolean") f.checked = target.checked;
    if (
      target?.multiple === true &&
      target.selectedOptions &&
      typeof (target.selectedOptions as ArrayLike<unknown>).length === "number"
    ) {
      const opts = target.selectedOptions as ArrayLike<{ value?: unknown }>;
      const lim = Math.min(opts.length, MAX_VNODE_ARRAY_PROP_LENGTH);
      const selected: string[] = [];
      for (let i = 0; i < lim; i++) {
        const v = opts[i]?.value;
        if (typeof v === "string") selected.push(v);
      }
      f.selectedValues = selected;
    }
    for (const k of STR_EV_KEYS) if (typeof native[k] === "string") f[k] = native[k] as string;
  }
  for (const k of BOOL_EV_KEYS) {
    if (typeof native[k] === "boolean") f[k] = native[k] as boolean;
    else if (typeof (event as Record<string, unknown>)[k] === "boolean") {
      f[k] = (event as Record<string, unknown>)[k] as boolean;
    }
  }
  for (const k of NUM_EV_KEYS) {
    const v = native[k];
    if (typeof v === "number" && Number.isFinite(v)) f[k] = v;
  }
  if (!secret) {
    const ct = event.currentTarget as {
      getBoundingClientRect?: () => { left?: unknown; top?: unknown; width?: unknown; height?: unknown };
    } | null;
    if (ct && typeof ct.getBoundingClientRect === "function") {
      try {
        const r = ct.getBoundingClientRect();
        if (
          r &&
          typeof r.left === "number" &&
          Number.isFinite(r.left) &&
          typeof r.top === "number" &&
          Number.isFinite(r.top) &&
          typeof r.width === "number" &&
          Number.isFinite(r.width) &&
          typeof r.height === "number" &&
          Number.isFinite(r.height)
        ) {
          f.rectLeft = r.left;
          f.rectTop = r.top;
          f.rectWidth = r.width;
          f.rectHeight = r.height;
          if (typeof f.clientX === "number" && f.offsetX === undefined) {
            f.offsetX = f.clientX - r.left;
          }
          if (typeof f.clientY === "number" && f.offsetY === undefined) {
            f.offsetY = f.clientY - r.top;
          }
        }
      } catch {
        // Ignore exotic host target errors.
      }
    }
  }
  return { $event: f };
}

function sanitizeSandboxCallbackArg(arg: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (arg === null || typeof arg === "boolean" || typeof arg === "string") return arg;
  if (typeof arg === "number") return Number.isFinite(arg) ? arg : null;
  if (typeof arg !== "object") return undefined;
  // React SyntheticEvent or native DOM Event
  if (
    ("nativeEvent" in arg && "target" in arg && typeof (arg as StaticEventLike).type === "string") ||
    ("target" in arg && "currentTarget" in arg && typeof (arg as StaticEventLike).type === "string")
  ) {
    return extractVNodeEventArgument(arg as StaticEventLike);
  }
  // Drop DOM Nodes, Windows, Errors with host stacks, and non-plain objects (Base UI eventDetails, etc.)
  if (Array.isArray(arg)) {
    const lim = Math.min(arg.length, MAX_VNODE_ARRAY_PROP_LENGTH);
    const out: unknown[] = [];
    for (let i = 0; i < lim; i++) {
      const item = sanitizeSandboxCallbackArg(arg[i], depth + 1);
      if (item !== undefined) out.push(item);
    }
    return out;
  }
  if (!isPlainObject(arg)) return undefined;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(arg).slice(0, 32);
  for (const k of keys) {
    if (FORBIDDEN_IDENTIFIER_NAMES.has(k) || k === "event" || k === "nativeEvent") continue;
    const val = sanitizeSandboxCallbackArg((arg as Record<string, unknown>)[k], depth + 1);
    if (val !== undefined) setOwnProp(out, k, val);
  }
  return out;
}

export function toVNodeSandboxArgs(args: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const sanitized = sanitizeSandboxCallbackArg(args[i], 0);
    if (sanitized !== undefined) out.push(sanitized);
  }
  return out;
}

/** Binds safe bubble-only VNode `events` entries to `on<Event>` callback functions for any renderer. */
export function bindVNodeEvents(
  rawEvents: unknown,
  nodeId: string,
  dispatch?: (
    handlerId: string,
    args: readonly unknown[],
    sourceNodeId: string,
    rawArgs?: readonly unknown[],
  ) => boolean | "queued" | void,
): Record<string, (...args: unknown[]) => boolean | "queued" | void> {
  const out: Record<string, (...args: unknown[]) => boolean | "queued" | void> = {};
  if (!dispatch || !isPlainObject(rawEvents)) return out;
  for (const [ev, handlerId] of Object.entries(rawEvents)) {
    if (isAllowedVNodeEvent(ev) && typeof handlerId === "string" && SAFE_ID_RE.test(handlerId)) {
      out[`on${ev.charAt(0).toUpperCase()}${ev.slice(1)}`] = (...args: unknown[]) =>
        dispatch(handlerId, toVNodeSandboxArgs(args), nodeId, args);
    }
  }
  return out;
}

