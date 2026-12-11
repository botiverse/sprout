import {
  ALLOWED_INBOUND_GUEST_DIAG_CODE_SET,
  GUEST_RUNTIME_FILENAME,
} from "../constants.js";
import { MAX_ERROR_STACK_CHARS, SandboxError } from "./types.js";
import type { CodePosition, RawGuestFrame, ScheduleInfo, TickOutput } from "./types.js";

const PROGRAM_FRAME = /<input>:(\d{1,9})(?::(\d{1,9}))?\)?\s*$/;
const LOAD_LINES_BEFORE = 3;
const MAX_GUEST_DIAGNOSTICS = 16;
const MAX_GUEST_DIAG_MESSAGE_LEN = 300;
const MAX_GUEST_DIAG_NODE_ID_LEN = 128;

export function programPositionOf(stack: string | undefined): CodePosition | undefined {
  if (!stack) return undefined;
  for (const frame of stack.slice(0, MAX_ERROR_STACK_CHARS).split("\n")) {
    if (frame.includes(GUEST_RUNTIME_FILENAME)) continue;
    const found = PROGRAM_FRAME.exec(frame);
    if (!found) continue;
    const line = Number(found[1]) - LOAD_LINES_BEFORE;
    if (line < 1) return undefined;
    const column = found[2] === undefined ? 0 : Number(found[2]);
    return column >= 1 ? { line, column } : { line };
  }
  return undefined;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function validateGuestDiagnostics(
  raw: unknown,
): { code: string; message: string; nodeId?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { code: string; message: string; nodeId?: string }[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_GUEST_DIAGNOSTICS; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    if (typeof item.code !== "string" || !ALLOWED_INBOUND_GUEST_DIAG_CODE_SET.has(item.code)) continue;
    if (typeof item.message !== "string") continue;
    const message = item.message.slice(0, MAX_GUEST_DIAG_MESSAGE_LEN);
    const nodeId =
      typeof item.nodeId === "string" && item.nodeId.length > 0
        ? item.nodeId.slice(0, MAX_GUEST_DIAG_NODE_ID_LEN)
        : undefined;
    out.push(nodeId !== undefined ? { code: item.code, message, nodeId } : { code: item.code, message });
  }
  return out.length > 0 ? out : undefined;
}

export function validateGuestFrame(parsed: unknown): RawGuestFrame {
  if (!isPlainObject(parsed)) {
    throw new SandboxError("Invalid guest frame: expected an object", false);
  }
  const revision = parsed.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new SandboxError("Invalid guest frame: missing valid revision", false);
  }
  if (!Array.isArray(parsed.root)) {
    throw new SandboxError("Invalid guest frame: root must be an array", false);
  }
  const diagnostics = validateGuestDiagnostics(parsed.diagnostics);
  const semanticValues = isPlainObject(parsed.semanticValues) ? parsed.semanticValues : undefined;
  return {
    revision,
    root: parsed.root,
    usesColorScheme: parsed.usesColorScheme === true,
    hasTouchedLocalState: parsed.hasTouchedLocalState === true,
    ...(diagnostics ? { diagnostics } : {}),
    ...(semanticValues ? { semanticValues } : {}),
  };
}

export function validateScheduleInfo(parsed: unknown): ScheduleInfo {
  if (!isPlainObject(parsed)) {
    throw new SandboxError("Invalid guest schedule: expected an object", false);
  }
  const raf = parsed.raf;
  const nextAt = parsed.nextAt;
  const count = parsed.count;
  if (typeof raf !== "boolean") {
    throw new SandboxError("Invalid guest schedule: raf must be a boolean", false);
  }
  if (nextAt !== null && (typeof nextAt !== "number" || !Number.isFinite(nextAt))) {
    throw new SandboxError("Invalid guest schedule: nextAt must be a finite number or null", false);
  }
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new SandboxError("Invalid guest schedule: count must be a non-negative integer", false);
  }
  return { raf, nextAt, count };
}

export function validateTickOutput(parsed: unknown): TickOutput {
  const sched = validateScheduleInfo(parsed);
  const rec = parsed as Record<string, unknown>;
  const rawFrame = rec.frame;
  const frame = rawFrame === null || rawFrame === undefined ? null : validateGuestFrame(rawFrame);
  const ranTimer = rec.ranTimer === true;
  return { ...sched, frame, ranTimer };
}

export function parseJsonSafe(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new SandboxError(`Invalid JSON returned by guest (${label})`, false);
  }
}
