import { isActionDenialCode, isStateDenialCode, isSuspensionCause } from "./types";
import type {
  ActionExecutionResult,
  AgentStateReadResult,
  AgentValueChunkResult,
  CancelledOutboxActionRecord,
  ClientActionStatusRecord,
  ClientActionSubmissionStatus,
  CoordinatorChange,
  CoordinatorRequestState,
  CoordinatorView,
  EmitActionInput,
  EmitActionOutcome,
  HostAuthorizer,
  JsonObject,
  JsonValue,
  LocalDropReason,
  OutboxActionRecord,
  OversizedAgentKeyRef,
  ProposeStateInput,
  ProposeStateOutcome,
  RequestStatusOutcome,
  SourceAuthority,
  StateCommitCause,
  StateCoordinator,
  StateIntent,
  StateOperation,
  StateWriteOrigin,
  SurfaceDiagnostic,
  SurfaceDiagnosticPhase,
  SurfaceIdentity,
  SurfaceStateChangeEvent,
  SuspensionCause,
  UserActivationToken,
  ViewerStateSnapshot,
} from "./types";

const DEFAULT_MAX_STATE_BYTES = 65_536;
const DEFAULT_MAX_ACTION_PAYLOAD_BYTES = 16_384;
const DEFAULT_MAX_OPERATIONS_PER_CALL = 64;
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 4_096;
const DEFAULT_MAX_PENDING_OPS = 32;
const DEFAULT_MAX_ORPHANED_OPS = 64;
const DEFAULT_MAX_IDEMPOTENCY_RECORDS_PER_SURFACE = 8_192;
const DEFAULT_MAX_OUTBOX_ENTRIES = 512;
const DEFAULT_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const DEFAULT_RECENT_SNAPSHOT_RING = 256;
const DEFAULT_RECENT_SNAPSHOT_RING_BYTES = 32_768;
const DEFAULT_ACTIVATION_TTL_MS = 5_000;
const DEFAULT_RETRY_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_INITIAL_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;
const DEFAULT_RETRY_MAX_ELAPSED_MS = 30_000;
const MAX_DIAGNOSTIC_CODE_POINTS = 300;
const SNAPSHOT_FORMAT_V2 = "sprout-engine-snapshot/v2";
const FINGERPRINT_VERSION_V1 = 1;
const RESERVED_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class SnapshotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotValidationError";
  }
}

export interface CryptoIdSource {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (array: Uint8Array) => Uint8Array;
}

function generateSecureSessionInstanceId(cryptoOverride?: CryptoIdSource | null): string | null {
  const source: CryptoIdSource | undefined | null =
    cryptoOverride !== undefined
      ? cryptoOverride
      : (globalThis as { crypto?: CryptoIdSource }).crypto;
  if (!source) return null;
  if (typeof source.randomUUID === "function") {
    const uuid = source.randomUUID();
    if (typeof uuid === "string" && uuid.length >= 16) return uuid;
  }
  if (typeof source.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    source.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  }
  return null;
}

// ---- Pure Synchronous FIPS 180-4 SHA-256 (zero external/DOM deps, compact K4 dedup digests) ----

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function encodeUtf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      out.push(code);
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
        continue;
      }
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function decodeUtf8SafeSlice(bytes: Uint8Array, start: number, maxLen: number): { chunk: string; nextOffset: number | null } {
  const clampedStart = Math.max(0, Math.min(start, bytes.length));
  if (clampedStart >= bytes.length) {
    return { chunk: "", nextOffset: null };
  }
  let end = Math.min(bytes.length, clampedStart + Math.max(1, maxLen));
  if (end < bytes.length) {
    // Do not split multi-byte UTF-8 code points across chunk boundaries
    while (end > clampedStart && (bytes[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end === clampedStart) {
      end = Math.min(bytes.length, clampedStart + 4);
    }
  }
  let text = "";
  let i = clampedStart;
  while (i < end) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      text += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < end) {
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1]! & 0x3f);
      text += String.fromCharCode(cp);
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < end) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f);
      text += String.fromCharCode(cp);
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < end) {
      const cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i + 1]! & 0x3f) << 12) |
        ((bytes[i + 2]! & 0x3f) << 6) |
        (bytes[i + 3]! & 0x3f);
      const adj = cp - 0x10000;
      text += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
      i += 4;
    } else {
      i += 1;
    }
  }
  return {
    chunk: text,
    nextOffset: end < bytes.length ? end : null,
  };
}

export function sha256HexSync(text: string): string {
  const msg = encodeUtf8Bytes(text);
  const bitLenHi = Math.floor((msg.length * 8) / 0x100000000);
  const bitLenLo = (msg.length * 8) >>> 0;
  const padLen = (64 - ((msg.length + 9) % 64)) % 64;
  const totalLen = msg.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(msg, 0);
  buf[msg.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(totalLen - 8, bitLenHi, false);
  dv.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Int32Array(64);

  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = dv.getInt32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => (v >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

interface SessionTokenIssuerAuthority {
  liveBindingSymbol: symbol | null;
}

type TokenProvenance =
  | {
      readonly kind: "standalone";
    }
  | {
      readonly kind: "session";
      readonly issuer: SessionTokenIssuerAuthority;
      readonly bindingSymbol: symbol;
    };

const TOKEN_PROVENANCE = new WeakMap<UserActivationToken, TokenProvenance>();
const CONSUMED_TOKENS = new WeakSet<UserActivationToken>();

function isExactSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const cps = Array.from(text);
  return cps.length <= maxCodePoints ? text : cps.slice(0, maxCodePoints).join("");
}

function cloneIdentity(identity: SurfaceIdentity): SurfaceIdentity {
  return {
    scopeId: identity.scopeId,
    surfaceId: identity.surfaceId,
    surfaceGeneration: identity.surfaceGeneration,
    stateSchemaVersion: identity.stateSchemaVersion,
  };
}

function cloneCause(cause: StateCommitCause): StateCommitCause {
  return {
    actorId: cause.actorId,
    ...(cause.clientSessionId !== undefined ? { clientSessionId: cause.clientSessionId } : {}),
    operationId: cause.operationId,
    baseRevision: cause.baseRevision,
    ...(cause.source !== undefined ? { source: cause.source } : {}),
  };
}

function makeDiagnostic(
  code: SurfaceDiagnostic["code"],
  phase: SurfaceDiagnosticPhase,
  message: string,
  surfaceId: string,
  withdrawnOperationIds?: readonly string[],
  suspensionCause?: SuspensionCause,
): SurfaceDiagnostic {
  return {
    code,
    phase,
    origin: "host",
    message: truncateCodePoints(message, MAX_DIAGNOSTIC_CODE_POINTS),
    surfaceId,
    ...(withdrawnOperationIds && withdrawnOperationIds.length > 0
      ? { withdrawnOperationIds: [...withdrawnOperationIds] }
      : {}),
    ...(suspensionCause !== undefined ? { suspensionCause } : {}),
  };
}

function createUserActivationToken(
  params: {
    identity: SurfaceIdentity;
    sessionInstanceId: string;
    sourceRevision: number;
    runtimeEpoch: number;
    frameRevision: number;
    allowedAction?: string;
    nowMs?: number;
  },
  provenance: TokenProvenance,
): UserActivationToken {
  if (
    !params.identity.scopeId ||
    !params.identity.surfaceId ||
    !params.sessionInstanceId ||
    !isExactSafeNonNegativeInt(params.identity.surfaceGeneration) ||
    params.identity.surfaceGeneration < 1 ||
    !isExactSafeNonNegativeInt(params.sourceRevision) ||
    !isExactSafeNonNegativeInt(params.runtimeEpoch) ||
    !isExactSafeNonNegativeInt(params.frameRevision)
  ) {
    throw new RangeError("mintUserActivationToken requires valid SurfaceIdentity, sessionInstanceId, and exact safe integer revisions/epochs");
  }
  const issuedAtMs = params.nowMs ?? Date.now();
  if (typeof issuedAtMs !== "number" || !Number.isFinite(issuedAtMs)) {
    throw new RangeError("mintUserActivationToken requires a finite issuedAtMs timestamp");
  }
  const token = Object.freeze({
    scopeId: params.identity.scopeId,
    surfaceId: params.identity.surfaceId,
    surfaceGeneration: params.identity.surfaceGeneration,
    sessionInstanceId: params.sessionInstanceId,
    sourceRevision: params.sourceRevision,
    runtimeEpoch: params.runtimeEpoch,
    frameRevision: params.frameRevision,
    allowedAction: params.allowedAction,
    issuedAtMs,
  }) as unknown as UserActivationToken;
  TOKEN_PROVENANCE.set(token, provenance);
  return token;
}

export function mintUserActivationToken(params: {
  identity: SurfaceIdentity;
  sessionInstanceId: string;
  sourceRevision: number;
  runtimeEpoch: number;
  frameRevision: number;
  allowedAction?: string;
  nowMs?: number;
}): UserActivationToken {
  return createUserActivationToken(params, { kind: "standalone" });
}

function verifyUserActivationTokenWithReceiver(
  token: unknown,
  expected: {
    identity: SurfaceIdentity;
    sessionInstanceId: string;
    sourceRevision: number;
    runtimeEpoch: number;
    frameRevision: number;
    action?: string;
    nowMs?: number;
    maxAgeMs?: number;
    consume?: boolean;
  },
  receiverIssuer?: SessionTokenIssuerAuthority,
): { ok: true } | { ok: false; code: "USER_ACTIVATION_REQUIRED" | "STALE_ACTIVATION_TOKEN" | "GENERATION_MISMATCH" | "FORBIDDEN"; message: string } {
  if (!token || typeof token !== "object") {
    return { ok: false, code: "USER_ACTIVATION_REQUIRED", message: "Action requires an authentic host user gesture" };
  }
  const t = token as UserActivationToken;
  const provenance = TOKEN_PROVENANCE.get(t);
  if (!provenance) {
    return { ok: false, code: "USER_ACTIVATION_REQUIRED", message: "Action requires an authentic host user gesture" };
  }
  if (CONSUMED_TOKENS.has(t)) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token has already been consumed and cannot be replayed" };
  }
  if (t.scopeId !== expected.identity.scopeId || t.surfaceId !== expected.identity.surfaceId) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token belongs to a different scope or surface" };
  }
  if (t.surfaceGeneration !== expected.identity.surfaceGeneration) {
    return { ok: false, code: "GENERATION_MISMATCH", message: "Gesture token belongs to a retired surface generation" };
  }
  if (provenance.kind === "session") {
    if (
      provenance.issuer.liveBindingSymbol === null ||
      provenance.issuer.liveBindingSymbol !== provenance.bindingSymbol
    ) {
      return {
        ok: false,
        code: "STALE_ACTIVATION_TOKEN",
        message: "Gesture token belongs to a retired or unbound source binding generation",
      };
    }
    if (receiverIssuer !== undefined && provenance.issuer !== receiverIssuer) {
      return {
        ok: false,
        code: "STALE_ACTIVATION_TOKEN",
        message: "Gesture token belongs to a different coordinator instance",
      };
    }
  }
  if (t.sessionInstanceId !== expected.sessionInstanceId) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token belongs to a different mount/session instance" };
  }
  if (t.sourceRevision !== expected.sourceRevision || t.runtimeEpoch !== expected.runtimeEpoch) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token belongs to an older source revision or runtime epoch" };
  }
  if (t.frameRevision !== expected.frameRevision) {
    return {
      ok: false,
      code: "STALE_ACTIVATION_TOKEN",
      message: `Gesture token frameRevision ${t.frameRevision} does not match committed frameRevision ${expected.frameRevision}`,
    };
  }
  if (t.allowedAction !== undefined && expected.action !== undefined && t.allowedAction !== expected.action) {
    return { ok: false, code: "FORBIDDEN", message: `Gesture token is scoped to action "${t.allowedAction}", not "${expected.action}"` };
  }
  const now = expected.nowMs ?? Date.now();
  const maxAge = expected.maxAgeMs ?? DEFAULT_ACTIVATION_TTL_MS;
  if (typeof now !== "number" || !Number.isFinite(now)) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Host clock value must be finite" };
  }
  const age = now - t.issuedAtMs;
  if (!Number.isFinite(age) || age < 0 || age > maxAge) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token expired or has future timestamp" };
  }
  if (expected.consume !== false) {
    CONSUMED_TOKENS.add(t);
  }
  return { ok: true };
}

export function verifyUserActivationToken(
  token: unknown,
  expected: {
    identity: SurfaceIdentity;
    sessionInstanceId: string;
    sourceRevision: number;
    runtimeEpoch: number;
    frameRevision: number;
    action?: string;
    nowMs?: number;
    maxAgeMs?: number;
    consume?: boolean;
  },
): { ok: true } | { ok: false; code: "USER_ACTIVATION_REQUIRED" | "STALE_ACTIVATION_TOKEN" | "GENERATION_MISMATCH" | "FORBIDDEN"; message: string } {
  return verifyUserActivationTokenWithReceiver(token, expected, undefined);
}

/**
 * Versioned canonical JSON validator & serializer (v9 §18 B4 & v10 §19 F / K8):
 * - Enforces bounded depth (`32`), total node count (`4,096`), cycle detection, plain-object prototype check,
 *   and reserved prototype key filtering BEFORE serializing or fingerprinting.
 * - Rejects non-JSON values (`undefined`, `NaN`, `±Infinity`, functions, symbols, bigints).
 * - Deterministically sorts object keys while preserving exact string code units and array order.
 */
export function sanitizeAndCanonicalizeJson(
  root: unknown,
  maxDepth = MAX_JSON_DEPTH,
  maxNodes = MAX_JSON_NODES,
): { ok: true; value: JsonValue; canonical: string; utf8Bytes: number } | { ok: false; code: "INVALID_JSON_VALUE" | "LIMIT_EXCEEDED"; reason: string } {
  let visitedNodes = 0;
  const activeAncestors = new Set<object>();

  function walk(val: unknown, depth: number): { value: JsonValue; canonical: string } | null {
    if (++visitedNodes > maxNodes) {
      throw new RangeError("LIMIT_EXCEEDED:JSON node count exceeds maximum bound");
    }
    if (val === null) {
      return { value: null, canonical: "null" };
    }
    if (val === undefined) {
      return null;
    }
    if (typeof val === "boolean") {
      return { value: val, canonical: val ? "true" : "false" };
    }
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return null;
      const normalized = Object.is(val, -0) ? 0 : val;
      return { value: normalized, canonical: JSON.stringify(normalized) };
    }
    if (typeof val === "string") {
      return { value: val, canonical: JSON.stringify(val) };
    }
    if (typeof val !== "object") {
      return null;
    }
    if (depth >= maxDepth) {
      return null;
    }
    if (activeAncestors.has(val)) {
      return null;
    }

    activeAncestors.add(val);
    try {
      if (Array.isArray(val)) {
        const outArr: JsonValue[] = [];
        const parts: string[] = [];
        for (let i = 0; i < val.length; i += 1) {
          const item = walk(val[i], depth + 1);
          if (!item) return null;
          outArr.push(item.value);
          parts.push(item.canonical);
        }
        return { value: outArr, canonical: `[${parts.join(",")}]` };
      }

      const proto = Object.getPrototypeOf(val);
      if (proto !== null && proto !== Object.prototype) {
        return null;
      }

      const ownKeys = Object.keys(val);
      for (const k of ownKeys) {
        if (RESERVED_PROTOTYPE_KEYS.has(k)) return null;
      }
      const sortedKeys = [...ownKeys].sort();
      const outObj: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      const parts: string[] = [];
      for (const k of sortedKeys) {
        const rawProp = (val as Record<string, unknown>)[k];
        if (rawProp === undefined) continue;
        const propRes = walk(rawProp, depth + 1);
        if (!propRes) return null;
        outObj[k] = propRes.value;
        parts.push(`${JSON.stringify(k)}:${propRes.canonical}`);
      }
      const plainObj: Record<string, JsonValue> = {};
      for (const k of sortedKeys) {
        if (k in outObj) plainObj[k] = outObj[k]!;
      }
      return { value: plainObj, canonical: `{${parts.join(",")}}` };
    } finally {
      activeAncestors.delete(val);
    }
  }

  try {
    const res = walk(root, 0);
    if (!res) {
      return { ok: false, code: "INVALID_JSON_VALUE", reason: "Value contains non-JSON types, reserved keys, cycles, or exceeds max nesting depth" };
    }
    return {
      ok: true,
      value: res.value,
      canonical: res.canonical,
      utf8Bytes: utf8ByteLength(res.canonical),
    };
  } catch (err) {
    if (err instanceof RangeError && err.message.startsWith("LIMIT_EXCEEDED:")) {
      return { ok: false, code: "LIMIT_EXCEEDED", reason: err.message.slice("LIMIT_EXCEEDED:".length) };
    }
    return { ok: false, code: "INVALID_JSON_VALUE", reason: "Malformed JSON structure" };
  }
}

function cloneJsonObject(value: JsonObject): JsonObject {
  const checked = sanitizeAndCanonicalizeJson(value);
  if (checked.ok && checked.value && typeof checked.value === "object" && !Array.isArray(checked.value)) {
    return checked.value as JsonObject;
  }
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function canonicalJsonEquals(a: JsonObject, b: JsonObject): boolean {
  const ca = sanitizeAndCanonicalizeJson(a);
  const cb = sanitizeAndCanonicalizeJson(b);
  return ca.ok && cb.ok && ca.canonical === cb.canonical;
}

function validateAndCanonicalizeOperations(
  rawOps: unknown,
  maxOps: number,
  maxBatchBytes = DEFAULT_MAX_STATE_BYTES * 2,
):
  | { ok: true; operations: StateOperation[]; canonical: string; utf8Bytes: number }
  | { ok: false; code: "INVALID_JSON_VALUE" | "LIMIT_EXCEEDED" | "PAYLOAD_TOO_LARGE"; reason: string } {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return { ok: false, code: "INVALID_JSON_VALUE", reason: "operations must be a non-empty array" };
  }
  if (rawOps.length > maxOps) {
    return { ok: false, code: "LIMIT_EXCEEDED", reason: `operations count (${rawOps.length}) exceeds limit (${maxOps})` };
  }
  const cleanOps: StateOperation[] = [];
  const canonicalParts: string[] = [];
  let runningBytes = 2;

  for (let i = 0; i < rawOps.length; i += 1) {
    const rawOp = rawOps[i];
    if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) {
      return { ok: false, code: "INVALID_JSON_VALUE", reason: "Malformed state operation entry" };
    }
    const opObj = rawOp as Record<string, unknown>;
    for (const k of Object.keys(opObj)) {
      if (RESERVED_PROTOTYPE_KEYS.has(k)) {
        return { ok: false, code: "INVALID_JSON_VALUE", reason: `Reserved prototype key "${k}" in state operation` };
      }
    }
    const kind = opObj.op;
    if (kind === "init") {
      const initVal = opObj.initialState;
      if (!initVal || typeof initVal !== "object" || Array.isArray(initVal)) {
        return { ok: false, code: "INVALID_JSON_VALUE", reason: "Operation 'init' requires an initialState plain object" };
      }
      const checked = sanitizeAndCanonicalizeJson(initVal);
      if (!checked.ok) return checked;
      const entryCanonical = `{"initialState":${checked.canonical},"op":"init"}`;
      runningBytes += utf8ByteLength(entryCanonical) + 1;
      if (runningBytes > maxBatchBytes) {
        return { ok: false, code: "PAYLOAD_TOO_LARGE", reason: `Operations batch exceeds ${maxBatchBytes} UTF-8 bytes` };
      }
      const initObj = checked.value as JsonObject;
      for (const k of Object.keys(initObj)) {
        if (!k || RESERVED_PROTOTYPE_KEYS.has(k)) {
          return { ok: false, code: "INVALID_JSON_VALUE", reason: `Disallowed state key "${k}"` };
        }
      }
      cleanOps.push({ op: "init", initialState: initObj });
      canonicalParts.push(entryCanonical);
    } else if (kind === "set") {
      const key = opObj.key;
      if (typeof key !== "string" || !key || key.length > 256 || RESERVED_PROTOTYPE_KEYS.has(key)) {
        return { ok: false, code: "INVALID_JSON_VALUE", reason: `Disallowed shared state key "${String(key ?? "")}"` };
      }
      const checked = sanitizeAndCanonicalizeJson(opObj.value);
      if (!checked.ok) return checked;
      const entryCanonical = `{"key":${JSON.stringify(key)},"op":"set","value":${checked.canonical}}`;
      runningBytes += utf8ByteLength(entryCanonical) + 1;
      if (runningBytes > maxBatchBytes) {
        return { ok: false, code: "PAYLOAD_TOO_LARGE", reason: `Operations batch exceeds ${maxBatchBytes} UTF-8 bytes` };
      }
      cleanOps.push({ op: "set", key, value: checked.value });
      canonicalParts.push(entryCanonical);
    } else if (kind === "delete") {
      const key = opObj.key;
      if (typeof key !== "string" || !key || key.length > 256 || RESERVED_PROTOTYPE_KEYS.has(key)) {
        return { ok: false, code: "INVALID_JSON_VALUE", reason: `Disallowed shared state key "${String(key ?? "")}"` };
      }
      const entryCanonical = `{"key":${JSON.stringify(key)},"op":"delete"}`;
      runningBytes += utf8ByteLength(entryCanonical) + 1;
      if (runningBytes > maxBatchBytes) {
        return { ok: false, code: "PAYLOAD_TOO_LARGE", reason: `Operations batch exceeds ${maxBatchBytes} UTF-8 bytes` };
      }
      cleanOps.push({ op: "delete", key });
      canonicalParts.push(entryCanonical);
    } else {
      return { ok: false, code: "INVALID_JSON_VALUE", reason: `Unknown state operation kind "${String(kind ?? "")}"` };
    }
  }

  const canonical = `[${canonicalParts.join(",")}]`;
  return { ok: true, operations: cleanOps, canonical, utf8Bytes: utf8ByteLength(canonical) };
}

function applyValidatedOperations(
  base: JsonObject,
  ops: readonly StateOperation[],
  currentRevision?: number,
): { ok: true; next: JsonObject } | { ok: false; reason: string } {
  const draft: Record<string, JsonValue> = Object.assign(Object.create(null) as Record<string, JsonValue>, base);
  for (const op of ops) {
    if (op.op === "init") {
      if (currentRevision !== undefined && (currentRevision !== 0 || ops.length !== 1)) {
        return { ok: false, reason: "Operation 'init' is only valid as sole create-if-absent operation at revision 0" };
      }
      for (const [k, v] of Object.entries(op.initialState)) {
        draft[k] = v;
      }
    } else if (op.op === "set") {
      draft[op.key] = op.value;
    } else {
      delete draft[op.key];
    }
  }
  const plain: Record<string, JsonValue> = {};
  for (const k of Object.keys(draft)) {
    plain[k] = draft[k]!;
  }
  return { ok: true, next: cloneJsonObject(plain) };
}

function validateIdentityNumbers(identity: unknown): identity is SurfaceIdentity {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) return false;
  const id = identity as Partial<SurfaceIdentity>;
  return (
    typeof id.scopeId === "string" &&
    id.scopeId.length > 0 &&
    typeof id.surfaceId === "string" &&
    id.surfaceId.length > 0 &&
    isExactSafeNonNegativeInt(id.surfaceGeneration) &&
    id.surfaceGeneration >= 1 &&
    isExactSafeNonNegativeInt(id.stateSchemaVersion) &&
    id.stateSchemaVersion >= 1
  );
}

export interface PendingOverlayEntry {
  readonly operationId: string;
  readonly sourceRevision: number;
  readonly baseRevision: number;
  readonly operations: readonly StateOperation[];
  readonly utf8Bytes?: number;
}

export interface SourceUnbindOutcome {
  readonly withdrawnOperations: readonly PendingOverlayEntry[];
  readonly cancelledActionRequestIds: readonly string[];
}

interface InFlightWriteEntry extends PendingOverlayEntry {
  /** Frozen outbound wire envelope (Spec v9 §18 B3): retries ALWAYS resend this exact envelope even if sourceRevision later changes. */
  readonly frozenProposal: ProposeStateInput;
  readonly utf8Bytes: number;
  readonly fromQueuedInit?: boolean;
  handedToTransport: boolean;
  uncertainSinceMs: number | null;
  retryAttempts: number;
}

interface DeferredClientAction {
  readonly requestId: string;
  readonly sourceRevision: number;
  readonly action: string;
  readonly payload: JsonValue;
  readonly waitingOnOperationId: string;
}

interface TrackedSubmittedAction {
  readonly requestId: string;
  readonly action: string;
  /** Permanent provenance (`v12 §20 C1`): `"observed_history"` NEVER upgrades to `"submitted"` on later result updates. */
  readonly origin: "submitted" | "observed_history";
  readonly sourceRevision: number;
  readonly expectedStateRevision: number;
  readonly saveOperationId?: string;
  frozenRequest?: EmitActionInput;
  handedToTransport: boolean;
  uncertainSinceMs: number | null;
  retryAttempts: number;
  status: ClientActionStatusRecord["status"];
  submissionStatus?: ClientActionSubmissionStatus;
  executionStatus?: "running" | "succeeded" | "failed";
  committedStateRevision?: number;
  resultRevision?: number;
  result?: JsonValue;
  code?: string;
  error?: string;
  suspensionCause?: SuspensionCause;
}

export interface RetryBudgetOptions {
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxElapsedMs?: number;
}

export interface ClientStateSessionOptions {
  readonly identity: SurfaceIdentity | null;
  /** Optional local actor identifier so `applyAuthoritativePush(..., { cause })` verifies actor + session + operationId on self-write echoes (K2). */
  readonly actorId?: string;
  /**
   * Whether to attach `clientSessionId` on outbound `ProposeStateInput` / `EmitActionInput` envelopes.
   * Defaults to `true` when `actorId` is configured (K2 provenance mode) and `false` otherwise so strict
   * legacy HTTP wire validators without `clientSessionId` accept envelopes unchanged.
   */
  readonly includeClientSessionId?: boolean;
  /**
   * Host-declared guarantee (Spec §17 Item 5) under which a confirmed commit strictly above an unanswered
   * request's `expectedRevision` releases that request. Defaults to `false`.
   */
  readonly revisionFence?: boolean;
  readonly duplicateSurfaceId?: boolean;
  readonly maxPendingOperations?: number;
  /** Maximum total UTF-8 byte size across pending batches in the client queue (v10 §19 A). */
  readonly maxPendingQueueBytes?: number;
  readonly maxOperationsPerCall?: number;
  /** Maximum UTF-8 byte size of serialized shared state (default 65,536 bytes). */
  readonly maxStateBytes?: number;
  /** Legacy alias for `maxStateBytes`. */
  readonly maxStateChars?: number;
  /** Unique mount/session identifier so default operation/request IDs never collide across remounts (v6 §15 Item 5). */
  readonly sessionInstanceId?: string;
  /** Optional custom non-repeating ID generator; when omitted, requires Web Crypto CSPRNG (never Math.random). */
  readonly idGenerator?: (kind: "init" | "op" | "req", seq: number) => string;
  /** Testing hook to supply or withhold `crypto` (when null and no sessionInstanceId/idGenerator is given, fails closed). */
  readonly cryptoSource?: CryptoIdSource | null;
  readonly persistentHostAvailable?: boolean;
  readonly retryBudget?: RetryBudgetOptions;
  /** Optional monotonic/wall clock source shared across gesture tokens and uncertain recovery deadlines (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface SessionCoordinatorOptions {
  /** Synchronous transport hook invoked whenever a proposal transitions to `"sent"` (or is retried via `retry(operationId)`). */
  readonly send?: (proposal: ProposeStateInput) => void;
  /** Override `revisionFence` for this coordinator adapter; defaults to `session.revisionFence` (`false`). */
  readonly revisionFence?: boolean;
}

export interface ProposeOperationsIntent {
  readonly operationId?: string;
  readonly sourceRevision?: number;
  readonly operations: readonly StateOperation[];
  readonly deferOutbound?: boolean;
}

export type ProposeSetResult =
  | {
      readonly ok: true;
      readonly status: "outbound";
      readonly operationId: string;
      readonly outboundProposal: ProposeStateInput;
      readonly optimisticState: JsonObject;
    }
  | {
      readonly ok: true;
      readonly status: "queued";
      readonly operationId: string;
      readonly outboundProposal: null;
      readonly optimisticState: JsonObject;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SurfaceDiagnostic;
    };

export type EnqueueActionResult =
  | {
      readonly ok: true;
      readonly status: "ready";
      readonly requestId: string;
      readonly request: EmitActionInput;
    }
  | {
      readonly ok: true;
      readonly status: "waiting";
      readonly requestId: string;
      readonly waitingOnOperationId: string;
      readonly request: null;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SurfaceDiagnostic;
    };

export type UncertainRetryDecision =
  | {
      readonly decision: "retry";
      readonly attempt: number;
      readonly delayMs: number;
      readonly proposal: ProposeStateInput;
    }
  | {
      readonly decision: "exhausted";
      readonly attempt: number;
      readonly proposal: ProposeStateInput;
      readonly diagnostic: SurfaceDiagnostic;
    }
  | {
      readonly decision: "suspended";
      readonly attempt: number;
      readonly proposal: ProposeStateInput;
      readonly diagnostic: SurfaceDiagnostic;
    };

/**
 * Single client-side shared-state + action coordinator per mounted surface (v6–v10 §19 A–E, K1–K6):
 * - Single queue & atomic batch `proposeOperations` (no duplicate queue in `@genui/session`, no per-key splitting).
 * - Provenance-verified self-write push echoes (`cause: { actorId, clientSessionId, operationId, baseRevision }`).
 * - Single-gesture-consumption deferred action waiting on in-flight writes (`enqueueActionWithGesture` + `takeReadyAction`).
 * - Frozen retry envelopes (`B3`) with bounded backoff/deadline (`recordUncertainRetry`) and 401/403 capability halt.
 */
export class ClientStateSession {
  private readonly identity: SurfaceIdentity | null;
  private readonly actorId: string | null;
  private readonly emitClientSessionId: boolean;
  readonly revisionFence: boolean;
  private readonly duplicateId: boolean;
  private readonly maxPending: number;
  private readonly maxPendingQueueBytes: number;
  private readonly maxOperationsPerCall: number;
  private readonly maxStateBytes: number;
  private readonly retryBudget: Required<RetryBudgetOptions>;
  readonly sessionInstanceId: string;
  private readonly hasValidIdSource: boolean;
  private readonly idGenerator: ((kind: "init" | "op" | "req", seq: number) => string) | null;
  private readonly now: () => number;
  private readonly configuredPersistentHostAvailable: boolean;
  private persistentHostAvailable: boolean;
  private externalCapabilitiesSuspended = false;
  private externalSuspensionCause: SuspensionCause | null = null;
  private hasBoundSource = false;
  private explicitlyUnbound = false;
  private sourceFinished = false;
  private sourceRevision = 1;
  private runtimeEpoch = 1;
  private frameRevision = 0;
  private confirmedRevision = 0;
  private hasFetchedSnapshot = false;
  private initProposedForSourceRevision: number | null = null;
  private queuedInit: {
    readonly operationId: string;
    readonly sourceRevision: number;
    readonly initialState: JsonObject;
    readonly utf8Bytes: number;
  } | null = null;
  private confirmedState: JsonObject = {};
  private inFlight: InFlightWriteEntry | null = null;
  private inFlightOverlayWithdrawn = false;
  private inFlightUncertain = false;
  private queued: Array<PendingOverlayEntry & { readonly utf8Bytes: number }> = [];
  private deferredAction: DeferredClientAction | null = null;
  private readyDeferredRequest: EmitActionInput | null = null;
  private uncertainActionId: string | null = null;
  private readonly trackedActions = new Map<string, TrackedSubmittedAction>();
  private readonly orphanedInFlightIds = new Map<string, number>();
  private readonly confirmedByEchoIds = new Map<string, number>();
  private readonly acceptedLocalCommits = new Map<string, number>();
  private discardedDrafts: PendingOverlayEntry[] = [];
  private opCounter = 0;
  private reqCounter = 0;
  private readonly diagnostics: SurfaceDiagnostic[] = [];
  private readonly coordinatorListeners = new Set<(change: CoordinatorChange) => void>();
  private readonly outboundListeners = new Set<(proposal: ProposeStateInput) => void>();
  private readonly tokenIssuerAuthority: SessionTokenIssuerAuthority = {
    liveBindingSymbol: Symbol("sprout-session-binding"),
  };

  constructor(options: ClientStateSessionOptions) {
    this.identity = options.identity ? cloneIdentity(options.identity) : null;
    this.actorId = typeof options.actorId === "string" && options.actorId.length > 0 ? options.actorId : null;
    this.emitClientSessionId = options.includeClientSessionId ?? (this.actorId !== null);
    this.revisionFence = options.revisionFence ?? false;
    this.duplicateId = options.duplicateSurfaceId ?? false;
    this.maxPending = options.maxPendingOperations ?? DEFAULT_MAX_PENDING_OPS;
    this.maxStateBytes = options.maxStateBytes ?? options.maxStateChars ?? DEFAULT_MAX_STATE_BYTES;
    this.maxPendingQueueBytes = options.maxPendingQueueBytes ?? Math.max(this.maxStateBytes * 2, 8_192);
    this.maxOperationsPerCall = options.maxOperationsPerCall ?? DEFAULT_MAX_OPERATIONS_PER_CALL;
    this.retryBudget = {
      maxAttempts: options.retryBudget?.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS,
      initialDelayMs: options.retryBudget?.initialDelayMs ?? DEFAULT_RETRY_INITIAL_DELAY_MS,
      maxDelayMs: options.retryBudget?.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      maxElapsedMs: options.retryBudget?.maxElapsedMs ?? DEFAULT_RETRY_MAX_ELAPSED_MS,
    };
    this.idGenerator = options.idGenerator ?? null;
    this.now = options.now ?? (() => Date.now());
    const explicitSessionId =
      typeof options.sessionInstanceId === "string" && options.sessionInstanceId.length > 0
        ? options.sessionInstanceId
        : generateSecureSessionInstanceId(options.cryptoSource);
    this.sessionInstanceId = explicitSessionId ?? "";
    this.hasValidIdSource = Boolean(this.idGenerator || this.sessionInstanceId.length > 0);
    this.configuredPersistentHostAvailable = options.persistentHostAvailable ?? true;
    this.persistentHostAvailable = this.configuredPersistentHostAvailable;

    if (!this.identity || !this.identity.surfaceId) {
      this.diagnostics.push(
        makeDiagnostic(
          "MISSING_SURFACE_ID",
          "state",
          "genui block has no explicit id=...; shared state and actions are disabled",
          "",
        ),
      );
    } else if (this.duplicateId) {
      this.diagnostics.push(
        makeDiagnostic(
          "DUPLICATE_SURFACE_ID",
          "state",
          `Duplicate surfaceId "${this.identity.surfaceId}" in scope; shared state and actions are disabled`,
          this.identity.surfaceId,
        ),
      );
    } else if (!this.hasValidIdSource) {
      this.diagnostics.push(
        makeDiagnostic(
          "MISSING_ID_GENERATOR",
          "state",
          "No cryptographic ID source or host idGenerator available; external shared state writes and actions are disabled",
          this.identity.surfaceId,
        ),
      );
    }
  }

  private mintId(kind: "init" | "op" | "save" | "req"): string | null {
    if (!this.hasValidIdSource) return null;
    const seq = kind === "req" ? ++this.reqCounter : ++this.opCounter;
    if (this.idGenerator) {
      const custom = this.idGenerator(kind === "save" ? "op" : kind, seq);
      if (typeof custom !== "string" || custom.length === 0) {
        return null;
      }
      return kind === "save" ? `${custom}:save` : custom;
    }
    return `${this.sessionInstanceId}:${kind}:${seq}`;
  }

  mintActivationToken(params?: { allowedAction?: string; nowMs?: number }): UserActivationToken {
    if (!this.identity || !this.sessionInstanceId) {
      throw new RangeError("Cannot mint gesture token without valid SurfaceIdentity and sessionInstanceId");
    }
    const bindingSymbol =
      this.tokenIssuerAuthority.liveBindingSymbol ?? Symbol("sprout-session-unbound-dead-token");
    return createUserActivationToken(
      {
        identity: this.identity,
        sessionInstanceId: this.sessionInstanceId,
        sourceRevision: this.sourceRevision,
        runtimeEpoch: this.runtimeEpoch,
        frameRevision: this.frameRevision,
        allowedAction: params?.allowedAction,
        nowMs: params?.nowMs ?? this.now(),
      },
      {
        kind: "session",
        issuer: this.tokenIssuerAuthority,
        bindingSymbol,
      },
    );
  }

  nextRequestId(): string {
    const id = this.mintId("req");
    if (!id) throw new RangeError("No valid ID generator available");
    return id;
  }

  get isSourceUnbound(): boolean {
    return this.explicitlyUnbound;
  }

  get isExternalCapabilitiesSuspended(): boolean {
    return this.externalCapabilitiesSuspended;
  }

  get suspensionCause(): SuspensionCause | null {
    return this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : null;
  }

  get canUseExternalCapabilities(): boolean {
    return (
      this.persistentHostAvailable &&
      !this.externalCapabilitiesSuspended &&
      !this.explicitlyUnbound &&
      this.hasValidIdSource &&
      Boolean(this.identity && validateIdentityNumbers(this.identity)) &&
      !this.duplicateId &&
      this.sourceFinished
    );
  }

  private canAdvanceOutbound(): boolean {
    return this.canUseExternalCapabilities;
  }

  get currentStateRevision(): number {
    return this.confirmedRevision;
  }

  get pendingCount(): number {
    return (this.inFlight && !this.inFlightOverlayWithdrawn ? 1 : 0) + this.queued.length;
  }

  get pendingQueueBytes(): number {
    let sum = this.inFlight && !this.inFlightOverlayWithdrawn ? this.inFlight.utf8Bytes : 0;
    for (const q of this.queued) {
      sum += q.utf8Bytes;
    }
    return sum;
  }

  get hasInFlightWrite(): boolean {
    return this.inFlight !== null;
  }

  get isWriteUncertain(): boolean {
    return this.inFlight !== null && this.inFlightUncertain;
  }

  get inFlightStatus(): "idle" | "in-flight" | "uncertain" {
    if (!this.inFlight) return "idle";
    return this.inFlightUncertain ? "uncertain" : "in-flight";
  }

  private emitCoordinatorChange(change: CoordinatorChange): void {
    if (this.coordinatorListeners.size === 0) return;
    for (const fn of Array.from(this.coordinatorListeners)) {
      try {
        fn(change);
      } catch {
        // C2: Never allow a throwing observer to break coordinator state transitions
      }
    }
  }

  private emitOutboundProposal(proposal: ProposeStateInput): void {
    if (this.outboundListeners.size === 0) return;
    for (const fn of Array.from(this.outboundListeners)) {
      try {
        fn(proposal);
      } catch {
        // Isolate transport hook errors
      }
    }
  }

  private mapDroppedRequests(entries: readonly PendingOverlayEntry[]): { operationId: string; operations: StateOperation[] }[] {
    return entries.map((e) => ({
      operationId: e.operationId,
      operations: e.operations.map((op) =>
        op.op === "init"
          ? { op: "init", initialState: cloneJsonObject(op.initialState) }
          : op.op === "set"
            ? { op: "set", key: op.key, value: JSON.parse(JSON.stringify(op.value)) as JsonValue }
            : { op: "delete", key: op.key },
      ),
    }));
  }

  subscribeCoordinator(listener: (change: CoordinatorChange) => void): () => void {
    this.coordinatorListeners.add(listener);
    return () => {
      this.coordinatorListeners.delete(listener);
    };
  }

  view(): CoordinatorView {
    const requests: CoordinatorView["requests"] = [];
    if (this.inFlight) {
      const state: CoordinatorRequestState = this.inFlightUncertain ? "uncertain" : "sent";
      requests.push({
        operationId: this.inFlight.operationId,
        state,
        expectedRevision: this.inFlight.baseRevision,
        operations: this.mapDroppedRequests([this.inFlight])[0]!.operations,
        attempts: this.inFlight.retryAttempts + 1,
      });
    }
    for (const q of this.queued) {
      requests.push({
        operationId: q.operationId,
        state: "queued",
        expectedRevision: null,
        operations: this.mapDroppedRequests([q])[0]!.operations,
        attempts: 0,
      });
    }
    return {
      confirmedRevision: this.confirmedRevision,
      confirmed: cloneJsonObject(this.confirmedState) as Record<string, JsonValue>,
      shown: this.effectiveState() as Record<string, JsonValue>,
      requests,
    };
  }

  /**
   * Retries an `"uncertain"` in-flight request with the EXACT frozen envelope (`operationId`, `sourceRevision`,
   * `expectedRevision`, `operations` — never mutating `sourceRevision` after a source switch), enforcing
   * `retryBudget` (`maxAttempts` & `maxElapsedMs`) unless `options.resetBudget === true` explicitly starts a
   * fresh manual/operator recovery window (`P5-2`).
   */
  captureWriteRetrySnapshot(operationId: string): {
    readonly operationId: string;
    readonly retryAttempts: number;
    readonly uncertainSinceMs: number | null;
    readonly inFlightUncertain: boolean;
  } | null {
    if (!this.inFlight || this.inFlight.operationId !== operationId) return null;
    return {
      operationId,
      retryAttempts: this.inFlight.retryAttempts,
      uncertainSinceMs: this.inFlight.uncertainSinceMs,
      inFlightUncertain: this.inFlightUncertain,
    };
  }

  restoreWriteRetrySnapshot(
    snapshot: {
      readonly operationId: string;
      readonly retryAttempts: number;
      readonly uncertainSinceMs: number | null;
      readonly inFlightUncertain: boolean;
    } | null,
  ): void {
    if (!snapshot || !this.inFlight || this.inFlight.operationId !== snapshot.operationId) return;
    this.inFlight.retryAttempts = snapshot.retryAttempts;
    this.inFlight.uncertainSinceMs = snapshot.uncertainSinceMs;
    this.inFlightUncertain = snapshot.inFlightUncertain;
  }

  retryUncertainWriteWithStatus(
    operationId: string,
    nowMs = this.now(),
    options?: { readonly resetBudget?: boolean },
  ):
    | { readonly ok: true; readonly proposal: ProposeStateInput; readonly attempts: number }
    | {
        readonly ok: false;
        readonly code: "STALE_RECEIPT" | "FORBIDDEN" | "LIMIT_EXCEEDED";
        readonly message: string;
        readonly suspensionCause?: SuspensionCause;
      } {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (!this.inFlight || this.inFlight.operationId !== operationId || !this.inFlightUncertain) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `State write "${operationId}" is not awaiting uncertain recovery`,
      };
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = `Uncertain write "${operationId}" retry blocked because external capabilities are suspended`;
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    const prevSnapshot = this.captureWriteRetrySnapshot(operationId);
    if (options?.resetBudget === true) {
      this.inFlight.retryAttempts = 0;
      this.inFlight.uncertainSinceMs = nowMs;
    }
    const startMs = this.inFlight.uncertainSinceMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - startMs);
    const nextAttempt = this.inFlight.retryAttempts + 1;
    if (nextAttempt > this.retryBudget.maxAttempts || elapsed > this.retryBudget.maxElapsedMs) {
      const msg = `Uncertain write "${operationId}" exhausted retry budget (${this.inFlight.retryAttempts + 1} attempts, ${elapsed}ms)`;
      this.diagnostics.push(makeDiagnostic("RETRY_BUDGET_EXHAUSTED", "state", msg, surfaceId));
      return { ok: false, code: "LIMIT_EXCEEDED", message: msg };
    }
    this.inFlight.retryAttempts = nextAttempt;
    const frozen = this.inFlight.frozenProposal;
    this.emitCoordinatorChange({ type: "view" });
    // R6-7: Revalidate after synchronous `view` observers before emitting outbound proposal or returning `ok: true`!
    if (!this.inFlight || this.inFlight.operationId !== operationId || !this.inFlightUncertain) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `State write "${operationId}" is no longer awaiting uncertain recovery`,
      };
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      this.restoreWriteRetrySnapshot(prevSnapshot);
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = `Uncertain write "${operationId}" retry blocked because external capabilities were suspended before handoff`;
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    this.emitOutboundProposal(frozen);
    if (!this.inFlight || this.inFlight.operationId !== operationId || !this.inFlightUncertain) {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `State write "${operationId}" is no longer awaiting uncertain recovery`,
      };
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      this.restoreWriteRetrySnapshot(prevSnapshot);
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = `Uncertain write "${operationId}" retry blocked because external capabilities were suspended before handoff`;
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    return {
      ok: true,
      proposal: frozen,
      attempts: nextAttempt + 1,
    };
  }

  retryUncertainWrite(
    operationId: string,
    nowMs = this.now(),
    options?: { readonly resetBudget?: boolean },
  ): boolean {
    return this.retryUncertainWriteWithStatus(operationId, nowMs, options).ok;
  }

  /**
   * Adapts this `ClientStateSession` to `@genui/session`'s `StateCoordinator` single-queue delegation interface.
   */
  asStateCoordinator(options?: SessionCoordinatorOptions): StateCoordinator {
    if (options?.revisionFence !== undefined) {
      (this as { revisionFence: boolean }).revisionFence = options.revisionFence;
    }
    if (options?.send) {
      this.outboundListeners.add(options.send);
    }
    // oxlint-disable-next-line typescript/no-this-alias -- Object-literal getter reads the outer instance.
    const self = this;
    return {
      get revisionFence(): boolean {
        return self.revisionFence;
      },
      proposeOperations: (intent: StateIntent) => {
        const res = this.proposeOperations({
          operationId: intent.operationId,
          sourceRevision: intent.sourceRevision,
          operations: intent.operations,
        });
        if (!res.ok) {
          return {
            status: "refused" as const,
            code: res.diagnostic.code,
            message: res.diagnostic.message,
          };
        }
        if (res.status === "outbound") {
          return { status: "sent" as const };
        }
        return { status: "queued" as const };
      },
      view: () => this.view(),
      subscribe: (listener) => this.subscribeCoordinator(listener),
      retry: (operationId: string) => this.retryUncertainWrite(operationId),
    };
  }

  /**
   * Marks the active outbound write as `uncertain` after a transport timeout, 5xx, or disconnect (v10 §19 E / K6):
   * - Freezes original ID and body (`frozenProposal`);
   * - Keeps `inFlight` blocking subsequent writes on this surface;
   * - Emits a visible `WRITE_UNCERTAIN` host diagnostic.
   */
  markInFlightUncertain(
    reason = "Outbound state write did not receive a definitive response; retry with same operationId",
    nowMs = this.now(),
  ): ProposeStateInput | null {
    if (!this.inFlight) return null;
    if (this.inFlight.uncertainSinceMs === null) {
      this.inFlight.uncertainSinceMs = nowMs;
    }
    if (!this.inFlightUncertain) {
      this.inFlightUncertain = true;
      this.diagnostics.push(
        makeDiagnostic("WRITE_UNCERTAIN", "state", reason, this.identity?.surfaceId ?? ""),
      );
      this.emitCoordinatorChange({
        type: "uncertain",
        operationId: this.inFlight.operationId,
        attempts: this.inFlight.retryAttempts + 1,
        reason,
      });
      this.emitCoordinatorChange({ type: "view" });
    }
    return this.inFlight.frozenProposal;
  }

  /**
   * Computes bounded exponential-backoff retry decisions for an uncertain write (v10 §19 E / K6):
   * stops automatic retries once `maxAttempts` or `maxElapsedMs` is exhausted while keeping `inFlight` frozen as `uncertain`.
   */
  recordUncertainRetry(nowMs = this.now()): UncertainRetryDecision | null {
    if (!this.inFlight) return null;
    if (!this.inFlightUncertain) {
      this.markInFlightUncertain(undefined, nowMs);
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable) {
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const diagnostic = makeDiagnostic(
        "FORBIDDEN",
        "state",
        `Uncertain write "${this.inFlight.operationId}" automatic retry blocked because external capabilities are suspended`,
        this.identity?.surfaceId ?? "",
        undefined,
        frozenCause,
      );
      this.diagnostics.push(diagnostic);
      return {
        decision: "suspended",
        attempt: this.inFlight.retryAttempts,
        proposal: this.inFlight.frozenProposal,
        diagnostic,
      };
    }
    const startMs = this.inFlight.uncertainSinceMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - startMs);
    const nextAttempt = this.inFlight.retryAttempts + 1;
    if (nextAttempt > this.retryBudget.maxAttempts || elapsed > this.retryBudget.maxElapsedMs) {
      const diagnostic = makeDiagnostic(
        "WRITE_UNCERTAIN",
        "state",
        `Uncertain write "${this.inFlight.operationId}" exhausted retry budget (${this.inFlight.retryAttempts} attempts, ${elapsed}ms); awaiting explicit recovery`,
        this.identity?.surfaceId ?? "",
      );
      this.diagnostics.push(diagnostic);
      return {
        decision: "exhausted",
        attempt: this.inFlight.retryAttempts,
        proposal: this.inFlight.frozenProposal,
        diagnostic,
      };
    }
    this.inFlight.retryAttempts = nextAttempt;
    const rawBackoff = this.retryBudget.initialDelayMs * Math.pow(2, nextAttempt - 1);
    const delayMs = Math.min(this.retryBudget.maxDelayMs, rawBackoff);
    return {
      decision: "retry",
      attempt: nextAttempt,
      delayMs,
      proposal: this.inFlight.frozenProposal,
    };
  }

  /**
   * Halts external writes/actions on 401/403 permission revocation (v10 §19 E, v12 §20 C5, & R6-1):
   * - Preserves already-external (`handedToTransport === true`) `inFlight` and submitted actions untouched for reconciliation;
   * - Synchronously aborts any prepared request that has NOT crossed into external transport yet (`!handedToTransport`),
   *   retaining local state intent in `discardedDraftOperations` and withdrawing any dependent queued writes (`dropReason: "denied"`);
   * - Blocks ALL new outbound promotions, `flushQueuedProposal`, late-receipt queue advancement, and automatic retries.
   */
  suspendExternalCapabilities(
    reasonOrOptions:
      | string
      | {
          readonly reason?: string;
          readonly cause?: SuspensionCause;
          readonly inFlightHandedToTransport?: boolean;
          readonly actionHandedToTransport?: boolean;
        } = "Surface external permissions revoked (401/403)",
  ): void {
    const reason =
      typeof reasonOrOptions === "string"
        ? reasonOrOptions
        : reasonOrOptions.reason ?? "Surface external permissions revoked (401/403)";
    const opts = typeof reasonOrOptions === "object" && reasonOrOptions !== null ? reasonOrOptions : undefined;
    const resolvedCause: SuspensionCause =
      opts && isSuspensionCause(opts.cause) ? opts.cause : "unknown";
    const inFlightHanded = opts?.inFlightHandedToTransport ?? true;
    const actionHanded = opts?.actionHandedToTransport ?? true;

    const surfaceId = this.identity?.surfaceId ?? "";
    this.externalCapabilitiesSuspended = true;
    this.externalSuspensionCause = resolvedCause;
    this.persistentHostAvailable = false;

    if (!actionHanded) {
      for (const tracked of this.trackedActions.values()) {
        if (
          tracked.origin === "submitted" &&
          tracked.submissionStatus === "submitting" &&
          !tracked.handedToTransport
        ) {
          tracked.submissionStatus = "not_sent";
          if (!tracked.executionStatus) {
            tracked.status = "not_sent";
          }
          tracked.code = "FORBIDDEN";
          tracked.error = `Action not sent: ${reason}`;
          tracked.suspensionCause = resolvedCause;
        }
      }
    }

    let queuedBehindToEmit: Array<PendingOverlayEntry & { readonly utf8Bytes: number }> = [];
    let emitView = false;
    if (this.inFlight && !inFlightHanded) {
      const isInit =
        this.inFlight.operations.length === 1 && this.inFlight.operations[0]?.op === "init";
      const unhandedEntry: PendingOverlayEntry = {
        operationId: this.inFlight.operationId,
        sourceRevision: this.inFlight.sourceRevision,
        baseRevision: this.inFlight.baseRevision,
        operations: this.inFlight.operations,
        utf8Bytes: this.inFlight.utf8Bytes,
      };
      queuedBehindToEmit = [...this.queued];
      if (isInit) {
        const initOp = this.inFlight.operations[0] as Extract<StateOperation, { op: "init" }>;
        if (
          this.inFlight.fromQueuedInit === true &&
          this.confirmedRevision === 0 &&
          this.inFlight.sourceRevision === this.sourceRevision
        ) {
          this.queuedInit = Object.freeze({
            operationId: this.inFlight.operationId,
            sourceRevision: this.inFlight.sourceRevision,
            initialState: initOp.initialState,
            utf8Bytes: this.inFlight.utf8Bytes,
          });
        }
        this.initProposedForSourceRevision = null;
        if (queuedBehindToEmit.length > 0) {
          this.discardedDrafts = queuedBehindToEmit;
        }
      } else {
        this.discardedDrafts = [unhandedEntry, ...queuedBehindToEmit];
      }
      this.clearInFlight();
      this.queued = [];
      emitView = true;
    }

    this.cancelDeferredAction("not_sent", reason, "FORBIDDEN", resolvedCause);
    this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", reason, surfaceId, undefined, resolvedCause));

    if (queuedBehindToEmit.length > 0) {
      this.emitCoordinatorChange({
        type: "dropped",
        code: "STATE_DENIED",
        dropReason: "denied",
        reason,
        requests: this.mapDroppedRequests(queuedBehindToEmit),
      });
    }
    if (emitView) {
      this.emitCoordinatorChange({ type: "view" });
    }
  }

  /**
   * Restores external capability eligibility after host credentials/access recover (`P5-1`):
   * - Preserves any `uncertain` in-flight write or action untouched as `uncertain` with its frozen ID and body
   *   so the host or user can reconcile that exact original request;
   * - When no write or uncertain action is blocking, promotes any halted valid queued write under its original envelope.
   */
  resumeExternalCapabilities(): ProposeStateInput | null {
    this.externalCapabilitiesSuspended = false;
    this.externalSuspensionCause = null;
    this.persistentHostAvailable = this.configuredPersistentHostAvailable;
    if (!this.canAdvanceOutbound() || this.inFlight !== null || this.uncertainActionId !== null) {
      return null;
    }
    if (
      this.confirmedRevision === 0 &&
      this.queuedInit !== null &&
      this.queuedInit.sourceRevision === this.sourceRevision
    ) {
      const promotedInit = this.promoteQueuedInitToInFlight();
      if (promotedInit) {
        this.emitCoordinatorChange({ type: "view" });
        if (this.currentOutboundProposal()?.operationId === promotedInit.operationId && !this.externalCapabilitiesSuspended) {
          this.emitOutboundProposal(promotedInit);
          return promotedInit;
        }
        return null;
      }
    }
    if (this.queued.length > 0) {
      const nextHead = this.queued[0]!;
      if (nextHead.sourceRevision === this.sourceRevision && nextHead.baseRevision === this.confirmedRevision) {
        const promoted = this.promoteQueueHeadToInFlight();
        if (promoted) {
          this.emitCoordinatorChange({ type: "view" });
          this.emitOutboundProposal(promoted);
        }
        return promoted;
      }
    }
    this.promoteDeferredActionIfReady();
    return null;
  }

  /**
   * Reconciles an uncertain in-flight write against `AuthoritativeStateEngine.getRequestStatus` after reconnect (v10 §19 E).
   */
  reconcileRequestStatus(outcome: RequestStatusOutcome): JsonObject {
    if (outcome.kind === "denied") {
      if (outcome.code === "FORBIDDEN") {
        this.suspendExternalCapabilities({ reason: outcome.message, cause: "authorization" });
      } else {
        this.diagnostics.push(makeDiagnostic(outcome.code, "state", outcome.message, this.identity?.surfaceId ?? ""));
      }
      return this.effectiveState();
    }
    if (!this.matchesExactIdentity(outcome.identity)) {
      return this.effectiveState();
    }
    if (this.inFlight && this.inFlight.operationId === outcome.id) {
      if (outcome.status === "accepted") {
        return this.applyServerOutcome({
          kind: "accepted",
          identity: outcome.identity,
          revision: outcome.currentRevision,
          committedRevision: outcome.committedRevision,
          state: outcome.currentState,
          operationId: outcome.id,
        });
      }
      if (outcome.status === "unknown" && outcome.currentRevision > this.inFlight.baseRevision) {
        // Strict monotonic CAS fence (v8 §17 Item 5 & v10 §19 E): server revision > baseRevision without a receipt proves our CAS did not commit
        return this.applyServerOutcome({
          kind: "conflict",
          identity: outcome.identity,
          revision: outcome.currentRevision,
          state: outcome.currentState,
          operationId: outcome.id,
        });
      }
    }
    const trackedAct = this.trackedActions.get(outcome.id);
    if (trackedAct && trackedAct.origin === "submitted" && outcome.requestKind === "action" && outcome.status === "accepted" && outcome.actionId) {
      return this.applyActionOutcome({
        kind: "receipt",
        identity: outcome.identity,
        actionId: outcome.actionId,
        requestId: outcome.id,
        committedStateRevision: outcome.committedRevision ?? outcome.currentRevision,
        stateRevision: outcome.currentRevision,
        state: outcome.currentState,
        status: "duplicate",
      });
    }
    return this.effectiveState();
  }

  getDiscardedDrafts(): readonly PendingOverlayEntry[] {
    return this.discardedDrafts;
  }

  /** Returns the frozen outbound proposal for retry/inspection (B3: never mutates `sourceRevision` after creation). */
  currentOutboundProposal(): ProposeStateInput | null {
    return this.inFlight ? this.inFlight.frozenProposal : null;
  }

  /** Reports whether the active `inFlight` proposal has already crossed into external transport (`R8-3`). */
  get isCurrentOutboundHandedToTransport(): boolean {
    return this.inFlight ? this.inFlight.handedToTransport : true;
  }

  /** Returns the frozen outbound action envelope when an action is currently `uncertain` (`R2`). */
  currentUncertainAction(): EmitActionInput | null {
    if (!this.uncertainActionId) return null;
    const tracked = this.trackedActions.get(this.uncertainActionId);
    return tracked?.frozenRequest ?? null;
  }

  getActionStatus(requestId: string): ClientActionStatusRecord | null {
    const tracked = this.trackedActions.get(requestId);
    if (!tracked) return null;
    return {
      requestId: tracked.requestId,
      action: tracked.action,
      origin: tracked.origin,
      sourceRevision: tracked.sourceRevision,
      status: tracked.status,
      ...(tracked.submissionStatus !== undefined ? { submissionStatus: tracked.submissionStatus } : {}),
      ...(tracked.executionStatus !== undefined ? { executionStatus: tracked.executionStatus } : {}),
      ...(tracked.committedStateRevision !== undefined ? { committedStateRevision: tracked.committedStateRevision } : {}),
      ...(tracked.resultRevision !== undefined ? { resultRevision: tracked.resultRevision } : {}),
      ...(tracked.retryAttempts > 0 || tracked.submissionStatus === "uncertain"
        ? { attempts: tracked.retryAttempts + 1 }
        : {}),
      ...(tracked.result !== undefined ? { result: tracked.result } : {}),
      ...(tracked.code !== undefined ? { code: tracked.code } : {}),
      ...(tracked.error !== undefined ? { error: tracked.error } : {}),
      ...(tracked.suspensionCause !== undefined ? { suspensionCause: tracked.suspensionCause } : {}),
    };
  }

  /**
   * Marks an outbound submitted action (and its paired `saveOperations` write, when coalesced) as `uncertain`
   * when the transport loses the response or exceeds its deadline (`R2`):
   * - NEVER reports `not_sent` (because the server may already have committed the state/outbox);
   * - Preserves the complete frozen `EmitActionInput` (`requestId`, `sourceRevision`, `expectedStateRevision`,
   *   `payload`, `saveOperations`) across subsequent source switches for bounded same-envelope recovery.
   */
  markActionUncertain(
    requestId: string,
    reason = "Outbound action did not receive a definitive response; retry with same requestId",
    nowMs = this.now(),
  ): EmitActionInput | null {
    const tracked = this.trackedActions.get(requestId);
    if (!tracked || tracked.origin !== "submitted" || !tracked.frozenRequest) return null;
    if (tracked.submissionStatus !== "submitting" && tracked.submissionStatus !== "uncertain") return null;

    const firstTransition = tracked.submissionStatus !== "uncertain";
    tracked.submissionStatus = "uncertain";
    if (!tracked.executionStatus) {
      tracked.status = "uncertain";
    }
    if (tracked.uncertainSinceMs === null) {
      tracked.uncertainSinceMs = nowMs;
    }
    tracked.code = "RESULT_UNCONFIRMED";
    tracked.error = truncateCodePoints(reason, MAX_DIAGNOSTIC_CODE_POINTS);
    this.uncertainActionId = requestId;

    if (tracked.saveOperationId && this.inFlight?.operationId === tracked.saveOperationId) {
      this.markInFlightUncertain(reason, nowMs);
    } else if (firstTransition) {
      this.diagnostics.push(
        makeDiagnostic("RESULT_UNCONFIRMED", "action", reason, this.identity?.surfaceId ?? ""),
      );
      this.emitCoordinatorChange({
        type: "uncertain",
        operationId: requestId,
        attempts: tracked.retryAttempts + 1,
        reason,
      });
      this.emitCoordinatorChange({ type: "view" });
    }
    return tracked.frozenRequest;
  }

  /**
   * Bounded explicit same-envelope recovery for an `uncertain` action (`R2`):
   * resends the EXACT original `EmitActionInput` (never minting a new `requestId` or `saveOperations.operationId`,
   * and preserving the original `sourceRevision` even after a source replacement).
   */
  captureActionRetrySnapshot(requestId: string): {
    readonly requestId: string;
    readonly retryAttempts: number;
    readonly uncertainSinceMs: number | null;
    readonly status: ClientActionStatusRecord["status"];
    readonly submissionStatus: ClientActionSubmissionStatus | undefined;
    readonly uncertainActionId: string | null;
    readonly saveSnapshot: {
      readonly operationId: string;
      readonly retryAttempts: number;
      readonly uncertainSinceMs: number | null;
      readonly inFlightUncertain: boolean;
    } | null;
  } | null {
    const tracked = this.trackedActions.get(requestId);
    if (!tracked) return null;
    return {
      requestId,
      retryAttempts: tracked.retryAttempts,
      uncertainSinceMs: tracked.uncertainSinceMs,
      status: tracked.status,
      submissionStatus: tracked.submissionStatus,
      uncertainActionId: this.uncertainActionId,
      saveSnapshot: tracked.saveOperationId ? this.captureWriteRetrySnapshot(tracked.saveOperationId) : null,
    };
  }

  restoreActionRetrySnapshot(
    snapshot: {
      readonly requestId: string;
      readonly retryAttempts: number;
      readonly uncertainSinceMs: number | null;
      readonly status: ClientActionStatusRecord["status"];
      readonly submissionStatus: ClientActionSubmissionStatus | undefined;
      readonly uncertainActionId: string | null;
      readonly saveSnapshot: {
        readonly operationId: string;
        readonly retryAttempts: number;
        readonly uncertainSinceMs: number | null;
        readonly inFlightUncertain: boolean;
      } | null;
    } | null,
  ): void {
    if (!snapshot) return;
    const tracked = this.trackedActions.get(snapshot.requestId);
    if (tracked && tracked.origin === "submitted" && tracked.submissionStatus === "submitting") {
      tracked.retryAttempts = snapshot.retryAttempts;
      tracked.uncertainSinceMs = snapshot.uncertainSinceMs;
      tracked.submissionStatus = snapshot.submissionStatus;
      if (!tracked.executionStatus) {
        tracked.status = snapshot.status;
      }
      this.uncertainActionId = snapshot.uncertainActionId;
    }
    if (snapshot.saveSnapshot) {
      this.restoreWriteRetrySnapshot(snapshot.saveSnapshot);
    }
  }

  retryUncertainAction(
    requestId: string,
    nowMs = this.now(),
    options?: { readonly resetBudget?: boolean },
  ):
    | { readonly ok: true; readonly request: EmitActionInput; readonly attempts: number }
    | {
        readonly ok: false;
        readonly code: "STALE_RECEIPT" | "FORBIDDEN" | "LIMIT_EXCEEDED";
        readonly message: string;
        readonly suspensionCause?: SuspensionCause;
      } {
    const surfaceId = this.identity?.surfaceId ?? "";
    const tracked = this.trackedActions.get(requestId);
    if (!tracked || tracked.origin !== "submitted" || !tracked.frozenRequest || tracked.submissionStatus !== "uncertain") {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `Action "${requestId}" is not awaiting uncertain recovery`,
      };
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = `Uncertain action "${requestId}" retry blocked because external capabilities are suspended`;
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "action", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    const prevSnapshot = this.captureActionRetrySnapshot(requestId);
    if (options?.resetBudget === true) {
      tracked.retryAttempts = 0;
      tracked.uncertainSinceMs = nowMs;
      if (tracked.saveOperationId && this.inFlight?.operationId === tracked.saveOperationId) {
        this.inFlight.retryAttempts = 0;
        this.inFlight.uncertainSinceMs = nowMs;
      }
    }
    const startMs = tracked.uncertainSinceMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - startMs);
    const nextAttempt = tracked.retryAttempts + 1;
    if (nextAttempt > this.retryBudget.maxAttempts || elapsed > this.retryBudget.maxElapsedMs) {
      const msg = `Uncertain action "${requestId}" exhausted retry budget (${tracked.retryAttempts + 1} attempts, ${elapsed}ms)`;
      this.diagnostics.push(makeDiagnostic("RESULT_UNCONFIRMED", "action", msg, surfaceId));
      return { ok: false, code: "LIMIT_EXCEEDED", message: msg };
    }
    tracked.retryAttempts = nextAttempt;
    tracked.submissionStatus = "submitting";
    if (!tracked.executionStatus) {
      tracked.status = "submitting";
    }
    if (tracked.saveOperationId && this.inFlight?.operationId === tracked.saveOperationId) {
      this.inFlight.retryAttempts = nextAttempt;
    }
    this.emitCoordinatorChange({ type: "view" });
    // R6-7: Revalidate after synchronous `view` observers so a mid-retry suspension keeps `tracked` as `uncertain`
    // with its original frozen envelope and unconsumed retry budget!
    if (this.trackedActions.get(requestId) !== tracked || !tracked.frozenRequest || tracked.submissionStatus !== "submitting") {
      return {
        ok: false,
        code: "STALE_RECEIPT",
        message: `Action "${requestId}" is no longer awaiting uncertain recovery`,
      };
    }
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      this.restoreActionRetrySnapshot(prevSnapshot);
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = `Uncertain action "${requestId}" retry blocked because external capabilities were suspended before handoff`;
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "action", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    return {
      ok: true,
      request: tracked.frozenRequest,
      attempts: nextAttempt + 1,
    };
  }

  /**
   * Explicitly re-opens a bounded recovery window for any currently `uncertain` write or action (`P5-2`)
   * after an extended server outage (> `maxElapsedMs`) or exhausted retry count, keeping the EXACT same
   * frozen `operationId` / `requestId`, `sourceRevision`, `expectedRevision`, and body without minting new IDs.
   */
  rearmUncertainRecovery(
    nowMs = this.now(),
  ):
    | { readonly ok: true; readonly operationId: string | null; readonly requestId: string | null }
    | { readonly ok: false; readonly code: "FORBIDDEN"; readonly message: string; readonly suspensionCause?: SuspensionCause } {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (this.externalCapabilitiesSuspended || !this.persistentHostAvailable || !this.identity || this.duplicateId) {
      const frozenCause = this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined;
      const msg = "Cannot re-arm uncertain recovery while external capabilities are suspended";
      this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", msg, surfaceId, undefined, frozenCause));
      return {
        ok: false,
        code: "FORBIDDEN",
        message: msg,
        ...(frozenCause !== undefined ? { suspensionCause: frozenCause } : {}),
      };
    }
    let operationId: string | null = null;
    if (this.inFlight && this.inFlightUncertain) {
      this.inFlight.retryAttempts = 0;
      this.inFlight.uncertainSinceMs = nowMs;
      operationId = this.inFlight.operationId;
    }
    let requestId: string | null = null;
    if (this.uncertainActionId) {
      const tracked = this.trackedActions.get(this.uncertainActionId);
      if (tracked && tracked.origin === "submitted" && tracked.submissionStatus === "uncertain") {
        tracked.retryAttempts = 0;
        tracked.uncertainSinceMs = nowMs;
        requestId = tracked.requestId;
      }
    }
    return { ok: true, operationId, requestId };
  }

  drainDiagnostics(): SurfaceDiagnostic[] {
    return this.diagnostics.splice(0, this.diagnostics.length);
  }

  private clearInFlight(): void {
    this.inFlight = null;
    this.inFlightOverlayWithdrawn = false;
    this.inFlightUncertain = false;
  }

  private recordTrackedAction(entry: TrackedSubmittedAction): void {
    if (this.trackedActions.size >= DEFAULT_MAX_ORPHANED_OPS && !this.trackedActions.has(entry.requestId)) {
      const oldest = this.trackedActions.keys().next().value;
      if (oldest !== undefined) this.trackedActions.delete(oldest);
    }
    this.trackedActions.set(entry.requestId, entry);
  }

  private cancelDeferredAction(
    status: "not_sent" | "conflict",
    reason: string,
    code: SurfaceDiagnostic["code"] = "EFFECT_SUPPRESSED",
    suspensionCause?: SuspensionCause,
  ): void {
    if (!this.deferredAction && !this.readyDeferredRequest) return;
    const frozenCause =
      suspensionCause ??
      (code === "FORBIDDEN" && this.externalCapabilitiesSuspended ? (this.externalSuspensionCause ?? "unknown") : undefined);
    const reqId = this.deferredAction?.requestId ?? this.readyDeferredRequest?.requestId;
    if (reqId) {
      const tracked = this.trackedActions.get(reqId);
      if (tracked) {
        tracked.submissionStatus = status;
        if (!tracked.executionStatus) {
          tracked.status = status;
        }
        tracked.code = code;
        tracked.error = reason;
        if (frozenCause !== undefined) {
          tracked.suspensionCause = frozenCause;
        }
      }
    }
    this.deferredAction = null;
    this.readyDeferredRequest = null;
    this.diagnostics.push(
      makeDiagnostic(code, "action", reason, this.identity?.surfaceId ?? "", undefined, frozenCause),
    );
  }

  private promoteDeferredActionIfReady(): void {
    if (!this.deferredAction || this.inFlight !== null || !this.identity) return;
    if (!this.canAdvanceOutbound()) {
      const code = this.explicitlyUnbound ? "SOURCE_UNBOUND" : this.externalCapabilitiesSuspended ? "FORBIDDEN" : "EFFECT_SUPPRESSED";
      this.cancelDeferredAction("not_sent", "Action not sent: external capabilities were suspended before action could submit", code);
      return;
    }
    if (this.deferredAction.sourceRevision !== this.sourceRevision) {
      this.cancelDeferredAction(
        "not_sent",
        "Action not sent: surface sourceRevision changed while waiting for state write",
        "SOURCE_SWITCHED",
      );
      return;
    }
    const deferred = this.deferredAction;
    this.deferredAction = null;

    let saveOperations: { operationId: string; operations: StateOperation[] } | undefined;
    const activeQueued = this.queued.filter((q) => q.sourceRevision === this.sourceRevision);
    if (activeQueued.length > 0) {
      const saveOpId = this.mintId("save");
      if (!saveOpId) {
        this.cancelDeferredAction("not_sent", "Action not sent: could not mint save operationId");
        return;
      }
      const mergedOps = activeQueued.flatMap((p) => p.operations);
      const totalBytes = activeQueued.reduce((acc, p) => acc + p.utf8Bytes, 0);
      saveOperations = {
        operationId: saveOpId,
        operations: mergedOps,
      };
      this.inFlight = this.makeInFlightEntry(saveOpId, this.sourceRevision, this.confirmedRevision, mergedOps, totalBytes);
      this.inFlightOverlayWithdrawn = false;
      this.inFlightUncertain = false;
      this.queued = [];
    }

    const req: EmitActionInput = Object.freeze({
      identity: cloneIdentity(this.identity),
      sourceRevision: deferred.sourceRevision,
      action: deferred.action,
      requestId: deferred.requestId,
      expectedStateRevision: this.confirmedRevision,
      payload: deferred.payload,
      ...(this.emitClientSessionId && this.sessionInstanceId ? { clientSessionId: this.sessionInstanceId } : {}),
      saveOperations,
    });
    const tracked = this.trackedActions.get(deferred.requestId);
    if (tracked) {
      tracked.submissionStatus = "ready";
      if (!tracked.executionStatus) {
        tracked.status = "ready";
      }
      tracked.frozenRequest = req;
      (tracked as { expectedStateRevision: number; saveOperationId?: string }).expectedStateRevision = this.confirmedRevision;
      if (saveOperations) {
        (tracked as { saveOperationId?: string }).saveOperationId = saveOperations.operationId;
      }
    }
    this.readyDeferredRequest = req;
  }

  /**
   * Retrieves the `EmitActionInput` for a deferred action once its preceding state write(s) have confirmed (v10 §19 C / K3).
   */
  takeReadyAction(): EmitActionInput | null {
    if (!this.canAdvanceOutbound()) {
      if (this.readyDeferredRequest) {
        const code = this.explicitlyUnbound
          ? "SOURCE_UNBOUND"
          : this.externalCapabilitiesSuspended
            ? "FORBIDDEN"
            : "EFFECT_SUPPRESSED";
        this.cancelDeferredAction("not_sent", "Action not sent: external capabilities are suspended", code);
      }
      return null;
    }
    const req = this.readyDeferredRequest;
    if (!req) return null;
    this.readyDeferredRequest = null;
    const tracked = this.trackedActions.get(req.requestId);
    if (tracked) {
      tracked.submissionStatus = "submitting";
      if (!tracked.executionStatus) {
        tracked.status = "submitting";
      }
    }
    return req;
  }

  private invalidateMintedTokens(active = true): void {
    this.tokenIssuerAuthority.liveBindingSymbol = active ? Symbol("sprout-session-binding") : null;
  }

  private handleSourceSwitchIfNeeded(nextSourceRevision: number): void {
    if (!this.hasBoundSource) {
      if (
        this.explicitlyUnbound ||
        this.tokenIssuerAuthority.liveBindingSymbol === null ||
        nextSourceRevision !== this.sourceRevision
      ) {
        this.invalidateMintedTokens(true);
      }
      this.explicitlyUnbound = false;
      this.hasBoundSource = true;
      this.sourceRevision = nextSourceRevision;
      return;
    }
    if (nextSourceRevision === this.sourceRevision) return;
    const prevSourceRevision = this.sourceRevision;
    const surfaceId = this.identity?.surfaceId ?? "";
    this.invalidateMintedTokens();
    const withdrawn: PendingOverlayEntry[] = [];
    if (this.inFlight && !this.inFlightOverlayWithdrawn) {
      const isInit =
        this.inFlight.operations.length === 1 && this.inFlight.operations[0]?.op === "init";
      if (!isInit) {
        withdrawn.push({
          operationId: this.inFlight.operationId,
          sourceRevision: this.inFlight.sourceRevision,
          baseRevision: this.inFlight.baseRevision,
          operations: this.inFlight.operations,
          utf8Bytes: this.inFlight.utf8Bytes,
        });
      }
      this.inFlightOverlayWithdrawn = true;
    }
    if (this.queuedInit && this.queuedInit.sourceRevision !== nextSourceRevision) {
      this.queuedInit = null;
    }
    if (this.queued.length > 0) {
      withdrawn.push(...this.queued);
      this.queued = [];
    }
    this.cancelDeferredAction(
      "not_sent",
      "Action not sent: sourceRevision changed before preceding state write confirmed",
      "SOURCE_SWITCHED",
    );
    this.sourceRevision = nextSourceRevision;
    if (withdrawn.length > 0) {
      this.discardedDrafts = withdrawn;
      const reason = `Source revision switched (${prevSourceRevision} -> ${nextSourceRevision}); withdrew unsent queued edits while tracking in-flight request`;
      this.diagnostics.push(
        makeDiagnostic(
          "STATE_CONFLICT",
          "state",
          reason,
          surfaceId,
          withdrawn.map((w) => w.operationId),
        ),
      );
      this.emitCoordinatorChange({
        type: "dropped",
        code: "STATE_CONFLICT",
        dropReason: "source-switched",
        reason,
        requests: this.mapDroppedRequests(withdrawn),
      });
      this.emitCoordinatorChange({ type: "view" });
    }
  }

  advanceFrame(params: { sourceRevision: number; runtimeEpoch: number; frameRevision: number }): void {
    if (
      !isExactSafeNonNegativeInt(params.sourceRevision) ||
      !isExactSafeNonNegativeInt(params.runtimeEpoch) ||
      !isExactSafeNonNegativeInt(params.frameRevision)
    ) {
      throw new RangeError("Frame revisions/epochs must be exact safe non-negative integers");
    }
    if (this.explicitlyUnbound) {
      this.diagnostics.push(
        makeDiagnostic(
          "SOURCE_UNBOUND",
          "state",
          "Ignored advanceFrame callback while source is unbound; call bindSource(...) to re-open",
          this.identity?.surfaceId ?? "",
        ),
      );
      return;
    }
    this.handleSourceSwitchIfNeeded(params.sourceRevision);
    this.runtimeEpoch = params.runtimeEpoch;
    this.frameRevision = params.frameRevision;
  }

  markSourceStreaming(
    sourceRevision: number,
    options?: {
      readonly inFlightHandedToTransport?: boolean;
      readonly actionHandedToTransport?: boolean;
    },
  ): void {
    if (!isExactSafeNonNegativeInt(sourceRevision)) {
      throw new RangeError("sourceRevision must be an exact safe non-negative integer");
    }
    if (this.explicitlyUnbound) {
      this.diagnostics.push(
        makeDiagnostic(
          "SOURCE_UNBOUND",
          "state",
          "Ignored markSourceStreaming callback while source is unbound; call bindSource(...) to re-open",
          this.identity?.surfaceId ?? "",
        ),
      );
      return;
    }
    this.handleSourceSwitchIfNeeded(sourceRevision);
    this.unbindSource({
      keepBoundRevision: true,
      ...(options?.inFlightHandedToTransport !== undefined
        ? { inFlightHandedToTransport: options.inFlightHandedToTransport }
        : {}),
      ...(options?.actionHandedToTransport !== undefined
        ? { actionHandedToTransport: options.actionHandedToTransport }
        : {}),
    });
  }

  markSourceFinished(sourceRevision: number): void {
    if (!isExactSafeNonNegativeInt(sourceRevision)) {
      throw new RangeError("sourceRevision must be an exact safe non-negative integer");
    }
    if (this.explicitlyUnbound) {
      this.diagnostics.push(
        makeDiagnostic(
          "SOURCE_UNBOUND",
          "state",
          "Ignored markSourceFinished callback while source is unbound; call bindSource(...) to re-open",
          this.identity?.surfaceId ?? "",
        ),
      );
      return;
    }
    this.handleSourceSwitchIfNeeded(sourceRevision);
    this.hasBoundSource = true;
    this.sourceFinished = true;
  }

  /**
   * Explicitly binds (or re-binds after `unbindSource`) a real host `sourceRevision` and current
   * committed frame (`v32 §37` / Cody `83be8df6`):
   * - Invalidates all previously minted gesture tokens even if `{ sourceRevision, runtimeEpoch, frameRevision }`
   *   coincide numerically with an earlier `Surface` instance;
   * - Re-opens external writes/actions ONLY when `finished === true`.
   */
  bindSource(params: {
    readonly sourceRevision: number;
    readonly runtimeEpoch?: number;
    readonly frameRevision?: number;
    readonly finished: boolean;
  }): void {
    const runtimeEpoch = params.runtimeEpoch ?? 1;
    const frameRevision = params.frameRevision ?? 0;
    if (
      !isExactSafeNonNegativeInt(params.sourceRevision) ||
      !isExactSafeNonNegativeInt(runtimeEpoch) ||
      !isExactSafeNonNegativeInt(frameRevision)
    ) {
      throw new RangeError("bindSource requires exact safe non-negative integer sourceRevision/runtimeEpoch/frameRevision");
    }
    this.invalidateMintedTokens();
    if (this.hasBoundSource && params.sourceRevision !== this.sourceRevision) {
      this.handleSourceSwitchIfNeeded(params.sourceRevision);
    }
    this.explicitlyUnbound = false;
    this.hasBoundSource = true;
    this.sourceRevision = params.sourceRevision;
    this.runtimeEpoch = runtimeEpoch;
    this.frameRevision = frameRevision;
    this.sourceFinished = params.finished === true;
  }

  /** Records that the active outbound write was actually handed to external transport (`source-unbind-api.md`). */
  markInFlightHandedToTransport(operationId: string): void {
    if (this.inFlight && this.inFlight.operationId === operationId) {
      this.inFlight.handedToTransport = true;
    }
  }

  /** Records that a submitted action was actually handed to external transport (`source-unbind-api.md`). */
  markActionHandedToTransport(requestId: string): void {
    const tracked = this.trackedActions.get(requestId);
    if (tracked && tracked.origin === "submitted") {
      tracked.handedToTransport = true;
      if (tracked.saveOperationId && this.inFlight?.operationId === tracked.saveOperationId) {
        this.inFlight.handedToTransport = true;
      }
    }
  }

  /**
   * Unbinds / retires the active source binding without fabricating a synthetic `sourceRevision`
   * (`0`, `old + 1`, or local preview counter) and without disguising loss of source binding as
   * `STATE_CONFLICT` or `FORBIDDEN` (`v34 §37` / `source-unbind-api.md`):
   * - Synchronous and idempotent;
   * - Distinguishes locally scheduled never-external requests (`inFlightHandedToTransport: false` /
   *   `actionHandedToTransport: false`, which are completely withdrawn and cancelled) from requests
   *   already handed to external transport (whose frozen envelopes and outcome tracking remain intact);
   * - Synchronously withdraws unsent `queued` state drafts, cancels unsent `deferredAction`,
   *   withdraws old optimistic overlay, and invalidates all previously minted gesture tokens;
   * - Reports `SOURCE_UNBOUND` (local lifecycle reason) and refuses ordinary late `advanceFrame` /
   *   `markSourceFinished` callbacks until an explicit `bindSource(...)` re-binds a real host source.
   */
  unbindSource(
    reasonOrOptions?:
      | string
      | {
          readonly reason?: string;
          readonly keepBoundRevision?: boolean;
          readonly inFlightHandedToTransport?: boolean;
          readonly actionHandedToTransport?: boolean;
        },
  ): SourceUnbindOutcome {
    const customReason =
      typeof reasonOrOptions === "string"
        ? reasonOrOptions
        : reasonOrOptions?.reason ??
          "Surface source binding retired; withdrew unsent queued edits while tracking external request";
    const opts = typeof reasonOrOptions === "object" && reasonOrOptions !== null ? reasonOrOptions : undefined;
    const keepBoundRevision = opts?.keepBoundRevision === true;
    const inFlightHanded = opts?.inFlightHandedToTransport ?? true;
    const actionHanded = opts?.actionHandedToTransport ?? true;

    const wasAlreadyUnbound = !keepBoundRevision && this.explicitlyUnbound;
    if (
      wasAlreadyUnbound &&
      this.queued.length === 0 &&
      this.deferredAction === null &&
      this.readyDeferredRequest === null &&
      (this.inFlight === null || (inFlightHanded && this.inFlightOverlayWithdrawn)) &&
      actionHanded
    ) {
      this.invalidateMintedTokens(keepBoundRevision);
      return { withdrawnOperations: [], cancelledActionRequestIds: [] };
    }

    const surfaceId = this.identity?.surfaceId ?? "";
    const lifecycleCode: SurfaceDiagnostic["code"] = keepBoundRevision ? "PREVIEW_NOT_FINISHED" : "SOURCE_UNBOUND";
    this.invalidateMintedTokens(keepBoundRevision);

    const withdrawn: PendingOverlayEntry[] = [];
    const cancelledActionRequestIds: string[] = [];

    if (!actionHanded) {
      for (const tracked of this.trackedActions.values()) {
        if (
          tracked.origin === "submitted" &&
          tracked.submissionStatus === "submitting" &&
          !tracked.handedToTransport
        ) {
          tracked.submissionStatus = "not_sent";
          if (!tracked.executionStatus) {
            tracked.status = "not_sent";
          }
          tracked.code = lifecycleCode;
          tracked.error = `Action not sent: ${customReason}`;
          cancelledActionRequestIds.push(tracked.requestId);
          this.diagnostics.push(
            makeDiagnostic(lifecycleCode, "action", `Action not sent: ${customReason}`, surfaceId),
          );
        }
      }
    }

    if (this.inFlight) {
      const isInit =
        this.inFlight.operations.length === 1 && this.inFlight.operations[0]?.op === "init";
      if (!inFlightHanded) {
        if (isInit) {
          this.initProposedForSourceRevision = null;
        } else {
          withdrawn.push({
            operationId: this.inFlight.operationId,
            sourceRevision: this.inFlight.sourceRevision,
            baseRevision: this.inFlight.baseRevision,
            operations: this.inFlight.operations,
            utf8Bytes: this.inFlight.utf8Bytes,
          });
        }
        this.clearInFlight();
      } else if (!this.inFlightOverlayWithdrawn) {
        if (!isInit) {
          withdrawn.push({
            operationId: this.inFlight.operationId,
            sourceRevision: this.inFlight.sourceRevision,
            baseRevision: this.inFlight.baseRevision,
            operations: this.inFlight.operations,
            utf8Bytes: this.inFlight.utf8Bytes,
          });
        }
        this.inFlightOverlayWithdrawn = true;
      }
    }

    this.queuedInit = null;
    if (this.queued.length > 0) {
      withdrawn.push(...this.queued);
      this.queued = [];
    }

    const pendingDeferredReqId = this.deferredAction?.requestId ?? this.readyDeferredRequest?.requestId;
    if (pendingDeferredReqId) {
      cancelledActionRequestIds.push(pendingDeferredReqId);
    }
    this.cancelDeferredAction(
      "not_sent",
      `Action not sent: ${customReason}`,
      lifecycleCode,
    );

    this.sourceFinished = false;
    if (!keepBoundRevision) {
      this.hasBoundSource = false;
      this.explicitlyUnbound = true;
    }

    if (withdrawn.length > 0) {
      this.discardedDrafts = withdrawn;
      this.diagnostics.push(
        makeDiagnostic(
          lifecycleCode,
          "state",
          customReason,
          surfaceId,
          withdrawn.map((w) => w.operationId),
        ),
      );
      this.emitCoordinatorChange({
        type: "dropped",
        code: "STATE_DENIED",
        dropReason: "source-unbound",
        reason: customReason,
        requests: this.mapDroppedRequests(withdrawn),
      });
      this.emitCoordinatorChange({ type: "view" });
    } else if (!keepBoundRevision && !wasAlreadyUnbound) {
      this.diagnostics.push(makeDiagnostic(lifecycleCode, "state", customReason, surfaceId));
    }

    return {
      withdrawnOperations: withdrawn,
      cancelledActionRequestIds,
    };
  }

  /** Alias for `unbindSource(reason)` when entering an unpublished/non-authoritative preview. */
  enterUnpublishedPreview(reason?: string): SourceUnbindOutcome {
    return this.unbindSource(reason);
  }

  private visiblePendingEntries(): PendingOverlayEntry[] {
    if (this.inFlight && !this.inFlightOverlayWithdrawn) {
      return [this.inFlight, ...this.queued];
    }
    return [...this.queued];
  }

  effectiveState(): JsonObject {
    let current = this.confirmedState;
    if (
      this.confirmedRevision === 0 &&
      (this.inFlight === null || this.inFlightOverlayWithdrawn) &&
      this.queuedInit !== null &&
      this.queuedInit.sourceRevision === this.sourceRevision
    ) {
      current = this.queuedInit.initialState;
    }
    for (const entry of this.visiblePendingEntries()) {
      const applied = applyValidatedOperations(current, entry.operations);
      if (applied.ok) current = applied.next;
    }
    return cloneJsonObject(current);
  }

  private makeInFlightEntry(
    operationId: string,
    sourceRevision: number,
    baseRevision: number,
    operations: readonly StateOperation[],
    utf8Bytes: number,
    fromQueuedInit = false,
  ): InFlightWriteEntry {
    const frozenIdentity = cloneIdentity(this.identity!);
    const frozenProposal: ProposeStateInput = Object.freeze({
      identity: frozenIdentity,
      sourceRevision,
      expectedRevision: baseRevision,
      operationId,
      operations,
      ...(this.emitClientSessionId && this.sessionInstanceId ? { clientSessionId: this.sessionInstanceId } : {}),
    });
    return {
      operationId,
      sourceRevision,
      baseRevision,
      operations,
      utf8Bytes,
      ...(fromQueuedInit ? { fromQueuedInit: true } : {}),
      frozenProposal,
      handedToTransport: false,
      uncertainSinceMs: null,
      retryAttempts: 0,
    };
  }

  buildCreateIfAbsentProposal(suggestedDefaults: JsonObject, operationId?: string): ProposeStateInput | null {
    if (
      !this.canUseExternalCapabilities ||
      !this.identity ||
      this.confirmedRevision !== 0 ||
      this.initProposedForSourceRevision === this.sourceRevision ||
      this.inFlight !== null ||
      this.queued.length > 0
    ) {
      return null;
    }
    const checked = sanitizeAndCanonicalizeJson(suggestedDefaults);
    if (!checked.ok) return null;
    const cleanDefaults = checked.value as JsonObject;
    if (Object.keys(cleanDefaults).length === 0) return null;
    const opId = operationId !== undefined ? operationId : this.mintId("init");
    if (!opId) return null;
    const ops: readonly StateOperation[] = [{ op: "init", initialState: cleanDefaults }];
    this.initProposedForSourceRevision = this.sourceRevision;
    this.inFlight = this.makeInFlightEntry(opId, this.sourceRevision, 0, ops, checked.utf8Bytes);
    this.inFlightOverlayWithdrawn = false;
    this.inFlightUncertain = false;
    const frozen = this.inFlight.frozenProposal;
    this.emitCoordinatorChange({ type: "view" });
    this.emitOutboundProposal(frozen);
    return frozen;
  }

  get stagedCreateIfAbsent(): {
    readonly operationId: string;
    readonly sourceRevision: number;
    readonly initialState: JsonObject;
  } | null {
    return this.queuedInit;
  }

  clearStagedCreateIfAbsentIfMatches(operationId: string): boolean {
    if (this.queuedInit?.operationId === operationId) {
      this.queuedInit = null;
      return true;
    }
    return false;
  }

  demoteUnhandedInitToStaged(operationId: string): boolean {
    if (
      !this.inFlight ||
      this.inFlight.operationId !== operationId ||
      this.inFlight.handedToTransport ||
      this.inFlight.fromQueuedInit !== true ||
      this.confirmedRevision !== 0 ||
      this.inFlight.operations.length !== 1 ||
      this.inFlight.operations[0]?.op !== "init"
    ) {
      return false;
    }
    if (this.inFlight.sourceRevision === this.sourceRevision) {
      this.queuedInit = Object.freeze({
        operationId: this.inFlight.operationId,
        sourceRevision: this.inFlight.sourceRevision,
        initialState: this.inFlight.operations[0].initialState,
        utf8Bytes: this.inFlight.utf8Bytes,
      });
    }
    this.initProposedForSourceRevision = null;
    this.clearInFlight();
    return true;
  }

  cancelUnhandedInFlightInit(operationId: string): boolean {
    if (
      !this.inFlight ||
      this.inFlight.operationId !== operationId ||
      this.inFlight.handedToTransport ||
      this.inFlight.operations.length !== 1 ||
      this.inFlight.operations[0]?.op !== "init"
    ) {
      return false;
    }
    if (this.initProposedForSourceRevision === this.inFlight.sourceRevision) {
      this.initProposedForSourceRevision = null;
    }
    this.clearInFlight();
    return true;
  }

  recordSuspendedWriteRetryDiagnostic(operationId: string): {
    readonly code: "FORBIDDEN";
    readonly message: string;
    readonly suspensionCause: SuspensionCause;
  } {
    const surfaceId = this.identity?.surfaceId ?? "";
    const frozenCause: SuspensionCause = this.externalCapabilitiesSuspended
      ? (this.externalSuspensionCause ?? "unknown")
      : "unknown";
    const msg = `Uncertain write "${operationId}" retry blocked because external capabilities are suspended`;
    this.diagnostics.push(makeDiagnostic("FORBIDDEN", "state", msg, surfaceId, undefined, frozenCause));
    return { code: "FORBIDDEN", message: msg, suspensionCause: frozenCause };
  }

  /**
   * Pure internal preparation of a staged `create-if-absent` (`init`) intent (`R8-1`):
   * captures immutable `sourceRevision` and installs `queuedInit` WITHOUT invoking any observer callbacks
   * so `SurfaceHostBridge` can register waiter ownership atomically before `publishStagedCreateIfAbsentView()`.
   */
  prepareStagedCreateIfAbsent(
    suggestedDefaults: JsonObject,
    operationId?: string,
  ): { readonly operationId: string; readonly sourceRevision: number; readonly initialState: JsonObject } | null {
    if (
      !this.canUseExternalCapabilities ||
      !this.identity ||
      this.confirmedRevision !== 0 ||
      this.initProposedForSourceRevision === this.sourceRevision
    ) {
      return null;
    }
    const checked = sanitizeAndCanonicalizeJson(suggestedDefaults);
    if (!checked.ok) return null;
    const cleanDefaults = checked.value as JsonObject;
    if (Object.keys(cleanDefaults).length === 0) return null;
    const opId = operationId !== undefined ? operationId : this.mintId("init");
    if (!opId) return null;
    const frozenSourceRev = this.sourceRevision;
    const staged = Object.freeze({
      operationId: opId,
      sourceRevision: frozenSourceRev,
      initialState: cleanDefaults,
      utf8Bytes: checked.utf8Bytes,
    });
    this.queuedInit = staged;
    return staged;
  }

  publishStagedCreateIfAbsentView(): void {
    this.emitCoordinatorChange({ type: "view" });
  }

  /**
   * Stages a `create-if-absent` (`init`) intent for the current `sourceRevision` behind an active external
   * revision-0 request from an older `sourceRevision` (`R6-9`), without overwriting the active external
   * request's frozen ID or envelope.
   */
  stageCreateIfAbsentProposal(
    suggestedDefaults: JsonObject,
    operationId?: string,
  ): { readonly operationId: string; readonly sourceRevision: number; readonly initialState: JsonObject } | null {
    const staged = this.prepareStagedCreateIfAbsent(suggestedDefaults, operationId);
    if (!staged) return null;
    this.publishStagedCreateIfAbsentView();
    return this.queuedInit?.operationId === staged.operationId ? staged : null;
  }

  private promoteQueuedInitToInFlight(): ProposeStateInput | null {
    if (this.inFlight !== null || !this.identity || !this.queuedInit || !this.canAdvanceOutbound()) {
      return null;
    }
    if (this.confirmedRevision !== 0 || this.queuedInit.sourceRevision !== this.sourceRevision) {
      this.queuedInit = null;
      return null;
    }
    const staged = this.queuedInit;
    this.queuedInit = null;
    const ops: readonly StateOperation[] = [{ op: "init", initialState: staged.initialState }];
    this.initProposedForSourceRevision = staged.sourceRevision;
    this.inFlight = this.makeInFlightEntry(staged.operationId, staged.sourceRevision, 0, ops, staged.utf8Bytes, true);
    this.inFlightOverlayWithdrawn = false;
    this.inFlightUncertain = false;
    return this.inFlight.frozenProposal;
  }

  /**
   * Atomic multi-operation batch proposal (v10 §19 A / K5):
   * - Accepts either `proposeOperations(operations, options?)` or `proposeOperations({ operations, operationId?, sourceRevision?, deferOutbound? })`.
   * - Freezes `expectedRevision` from `confirmedRevision` ONLY when transitioning to `outbound`; queued batches return `outboundProposal: null`.
   * - Enforces both batch count (`maxPendingOperations`) and total queue UTF-8 byte budget (`maxPendingQueueBytes`).
   */
  proposeOperations(
    operationsOrIntent: readonly StateOperation[] | ProposeOperationsIntent,
    options?: {
      readonly operationId?: string;
      readonly sourceRevision?: number;
      readonly expectedRevision?: number;
      readonly deferOutbound?: boolean;
    },
  ): ProposeSetResult {
    const isIntentObj = !Array.isArray(operationsOrIntent) && typeof operationsOrIntent === "object" && operationsOrIntent !== null;
    const rawOperations = isIntentObj
      ? (operationsOrIntent as ProposeOperationsIntent).operations
      : (operationsOrIntent as readonly StateOperation[]);
    const optOperationId = isIntentObj ? (operationsOrIntent as ProposeOperationsIntent).operationId : options?.operationId;
    const optSourceRevision = isIntentObj ? (operationsOrIntent as ProposeOperationsIntent).sourceRevision : options?.sourceRevision;
    const optDeferOutbound = isIntentObj ? (operationsOrIntent as ProposeOperationsIntent).deferOutbound : options?.deferOutbound;
    const optExpectedRevision = isIntentObj ? undefined : options?.expectedRevision;

    const surfaceId = this.identity?.surfaceId ?? "";
    if (this.externalCapabilitiesSuspended) {
      const diagnostic = makeDiagnostic(
        "FORBIDDEN",
        "state",
        "External capabilities are suspended (401/403); shared state writes are blocked until resumed",
        surfaceId,
        undefined,
        this.externalSuspensionCause ?? "unknown",
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.persistentHostAvailable) {
      const diagnostic = makeDiagnostic(
        "UNSUPPORTED_CAPABILITY",
        "state",
        "Persistent shared state host is unavailable; keeping state local only",
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.identity || !surfaceId) {
      const diagnostic = makeDiagnostic("MISSING_SURFACE_ID", "state", "Shared state requires an explicit surface id", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.duplicateId) {
      const diagnostic = makeDiagnostic("DUPLICATE_SURFACE_ID", "state", `Duplicate surfaceId "${surfaceId}" cannot write shared state`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.hasValidIdSource) {
      const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "state", "No cryptographic ID generator available for shared state writes", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.explicitlyUnbound) {
      const diagnostic = makeDiagnostic(
        "SOURCE_UNBOUND",
        "state",
        "Shared state writes are disabled while surface source is unbound",
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.sourceFinished) {
      const diagnostic = makeDiagnostic("PREVIEW_NOT_FINISHED", "state", "Shared state writes are disabled until finishSource succeeds", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (optSourceRevision !== undefined) {
      if (!isExactSafeNonNegativeInt(optSourceRevision)) {
        const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "state", "sourceRevision must be a safe non-negative integer", surfaceId);
        this.diagnostics.push(diagnostic);
        return { ok: false, diagnostic };
      }
      if (optSourceRevision < this.sourceRevision) {
        const diagnostic = makeDiagnostic("STALE_EVENT", "state", `Rejected stale intent from sourceRevision ${optSourceRevision}`, surfaceId);
        this.diagnostics.push(diagnostic);
        return { ok: false, diagnostic };
      }
      if (optSourceRevision > this.sourceRevision) {
        this.handleSourceSwitchIfNeeded(optSourceRevision);
      }
    }

    const totalPending = (this.inFlight ? 1 : 0) + this.queued.length;
    if (totalPending >= this.maxPending) {
      const diagnostic = makeDiagnostic("PENDING_QUEUE_FULL", "state", `Pending state queue reached batch limit (${this.maxPending})`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const checkedOps = validateAndCanonicalizeOperations(
      rawOperations,
      this.maxOperationsPerCall,
      Math.max(this.maxStateBytes * 2, 4_096),
    );
    if (!checkedOps.ok) {
      const diagnostic = makeDiagnostic(checkedOps.code, "state", checkedOps.reason, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.pendingQueueBytes + checkedOps.utf8Bytes > this.maxPendingQueueBytes) {
      const diagnostic = makeDiagnostic(
        "PENDING_QUEUE_FULL",
        "state",
        `Pending state queue exceeded byte budget (${this.maxPendingQueueBytes} UTF-8 bytes)`,
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const visibleCount = this.visiblePendingEntries().length;
    const computedBaseRevision = this.confirmedRevision + visibleCount;
    if (optExpectedRevision !== undefined) {
      if (!isExactSafeNonNegativeInt(optExpectedRevision)) {
        const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "state", "expectedRevision must be a safe non-negative integer", surfaceId);
        this.diagnostics.push(diagnostic);
        return { ok: false, diagnostic };
      }
      if (this.inFlight === null && optExpectedRevision !== computedBaseRevision) {
        const diagnostic = makeDiagnostic(
          "STATE_CONFLICT",
          "state",
          `Caller baseRevision (${optExpectedRevision}) does not match coordinator revision (${computedBaseRevision})`,
          surfaceId,
        );
        this.diagnostics.push(diagnostic);
        return { ok: false, diagnostic };
      }
    }
    const baseRevision = optExpectedRevision ?? computedBaseRevision;

    const candidate = applyValidatedOperations(this.effectiveState(), checkedOps.operations, baseRevision);
    if (!candidate.ok) {
      const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "state", candidate.reason, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (utf8ByteLength(JSON.stringify(candidate.next)) > this.maxStateBytes) {
      const diagnostic = makeDiagnostic("PAYLOAD_TOO_LARGE", "state", `Shared state exceeds ${this.maxStateBytes} UTF-8 bytes`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const opId = optOperationId !== undefined ? optOperationId : this.mintId("op");
    if (!opId) {
      const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "state", "State operationId must be non-empty", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    // C4 / P1: Always append to FIFO `this.queued` first so `effectiveState()` and server commit order NEVER invert
    // when an earlier `deferOutbound: true` batch is already waiting ahead of an immediate batch!
    this.queued.push({
      operationId: opId,
      sourceRevision: this.sourceRevision,
      baseRevision,
      operations: checkedOps.operations,
      utf8Bytes: checkedOps.utf8Bytes,
    });

    if (this.inFlight === null && !optDeferOutbound && this.canAdvanceOutbound()) {
      const promoted = this.promoteQueueHeadToInFlight();
      if (promoted) {
        this.emitCoordinatorChange({ type: "view" });
        this.emitOutboundProposal(promoted);
        if (promoted.operationId === opId) {
          return {
            ok: true,
            status: "outbound",
            operationId: opId,
            outboundProposal: promoted,
            optimisticState: candidate.next,
          };
        }
        return {
          ok: true,
          status: "queued",
          operationId: opId,
          outboundProposal: null,
          optimisticState: candidate.next,
        };
      }
    }

    this.emitCoordinatorChange({ type: "view" });
    return {
      ok: true,
      status: "queued",
      operationId: opId,
      outboundProposal: null,
      optimisticState: candidate.next,
    };
  }

  proposeSet(
    key: string,
    value: unknown,
    operationId?: string,
    options?: { deferOutbound?: boolean },
  ): ProposeSetResult {
    return this.proposeOperations([{ op: "set", key, value: value as JsonValue }], {
      operationId,
      deferOutbound: options?.deferOutbound,
    });
  }

  private promoteQueueHeadToInFlight(): ProposeStateInput | null {
    if (this.inFlight !== null || !this.identity || this.queued.length === 0 || !this.canAdvanceOutbound()) {
      return null;
    }
    while (this.queued.length > 0 && this.queued[0]!.sourceRevision !== this.sourceRevision) {
      const stale = this.queued.shift()!;
      this.discardedDrafts.push(stale);
    }
    if (this.queued.length === 0) return null;
    const nextHead = this.queued.shift()!;
    this.inFlight = this.makeInFlightEntry(
      nextHead.operationId,
      nextHead.sourceRevision,
      this.confirmedRevision,
      nextHead.operations,
      nextHead.utf8Bytes,
    );
    this.inFlightOverlayWithdrawn = false;
    this.inFlightUncertain = false;
    return this.inFlight.frozenProposal;
  }

  promoteStagedInitIfIdle(): ProposeStateInput | null {
    const promoted = this.promoteQueuedInitToInFlight();
    if (promoted) {
      this.emitCoordinatorChange({ type: "view" });
      if (this.inFlight?.operationId === promoted.operationId && !this.externalCapabilitiesSuspended) {
        this.emitOutboundProposal(promoted);
        return promoted;
      }
      return null;
    }
    return null;
  }

  flushQueuedProposal(): ProposeStateInput | null {
    const promoted = this.promoteQueueHeadToInFlight();
    if (promoted) {
      this.emitCoordinatorChange({ type: "view" });
      this.emitOutboundProposal(promoted);
    }
    return promoted;
  }

  private recordBoundedMapEntry(map: Map<string, number>, id: string, rev: number): void {
    if (map.size >= DEFAULT_MAX_ORPHANED_OPS && !map.has(id)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(id, rev);
  }

  private matchesExactIdentity(other: SurfaceIdentity | undefined | null): boolean {
    if (!other || !this.identity) return false;
    return (
      other.scopeId === this.identity.scopeId &&
      other.surfaceId === this.identity.surfaceId &&
      other.surfaceGeneration === this.identity.surfaceGeneration &&
      other.stateSchemaVersion === this.identity.stateSchemaVersion
    );
  }

  applyServerOutcome(outcome: ProposeStateOutcome): JsonObject {
    return this.applyServerOutcomeWithStatus(outcome).state;
  }

  applyServerOutcomeWithStatus(
    outcome: ProposeStateOutcome,
    onSettledBeforeNotify?: () => void,
  ): { readonly applied: boolean; readonly state: JsonObject } {
    const surfaceId = this.identity?.surfaceId ?? "";

    if (
      !outcome ||
      typeof outcome !== "object" ||
      typeof outcome.operationId !== "string" ||
      outcome.operationId.length === 0 ||
      (outcome.kind !== "accepted" && outcome.kind !== "conflict" && outcome.kind !== "denied") ||
      (outcome.kind === "denied" && (!isStateDenialCode(outcome.code) || typeof outcome.message !== "string"))
    ) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", "Ignored malformed or unknown-kind state outcome", surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }

    if (!this.matchesExactIdentity(outcome.identity)) {
      this.diagnostics.push(
        makeDiagnostic(
          outcome.identity && this.identity && outcome.identity.surfaceGeneration !== this.identity.surfaceGeneration
            ? "GENERATION_MISMATCH"
            : "STALE_RECEIPT",
          "state",
          "Ignored state outcome with missing or mismatched SurfaceIdentity",
          surfaceId,
        ),
      );
      return { applied: false, state: this.effectiveState() };
    }

    // K2: HTTP response arriving after this session's own commit was already confirmed via `applyAuthoritativePush(..., { cause })`!
    if (this.confirmedByEchoIds.has(outcome.operationId)) {
      this.confirmedByEchoIds.delete(outcome.operationId);
      onSettledBeforeNotify?.();
      if (
        (outcome.kind === "accepted" || outcome.kind === "conflict") &&
        isExactSafeNonNegativeInt(outcome.revision) &&
        outcome.revision > this.confirmedRevision
      ) {
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasFetchedSnapshot = true;
      }
      return { applied: true, state: this.effectiveState() };
    }

    // Late receipt for an outbound write that was fenced by a monotonic-CAS snapshot (`monotonicCasGuaranteed: true`):
    if (this.orphanedInFlightIds.has(outcome.operationId)) {
      this.orphanedInFlightIds.delete(outcome.operationId);
      onSettledBeforeNotify?.();
      if (
        (outcome.kind === "accepted" || outcome.kind === "conflict") &&
        isExactSafeNonNegativeInt(outcome.revision) &&
        outcome.revision > this.confirmedRevision
      ) {
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasFetchedSnapshot = true;
      } else if ((outcome.kind === "accepted" || outcome.kind === "conflict") && outcome.revision < this.confirmedRevision) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored stale late receipt at revision ${outcome.revision}`, surfaceId),
        );
      }
      return { applied: true, state: this.effectiveState() };
    }

    // Withdrawn in-flight request (e.g. external push or source switch happened while in flight):
    // Section B: echo/receipt of a withdrawn request NEVER restarts old withdrawn queued chains;
    // only a brand-new edit queued on the current sourceRevision AND current confirmedRevision may proceed!
    if (this.inFlight && this.inFlightOverlayWithdrawn && this.inFlight.operationId === outcome.operationId) {
      if (
        (outcome.kind === "accepted" || outcome.kind === "conflict") &&
        (!isExactSafeNonNegativeInt(outcome.revision) || !isSafePlainObject(outcome.state))
      ) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored malformed outcome for "${outcome.operationId}"`, surfaceId),
        );
        return { applied: false, state: this.effectiveState() };
      }
      const wasWithdrawnInit =
        this.inFlight.operations.length === 1 && this.inFlight.operations[0]?.op === "init";
      const withdrawnSourceRev = this.inFlight.sourceRevision;
      if (outcome.kind === "accepted") {
        this.recordBoundedMapEntry(this.acceptedLocalCommits, outcome.operationId, outcome.revision);
      } else if (outcome.kind === "denied" && wasWithdrawnInit && this.initProposedForSourceRevision === withdrawnSourceRev) {
        this.initProposedForSourceRevision = null;
      }
      this.clearInFlight();
      onSettledBeforeNotify?.();

      let promotedAfterWithdrawn: ProposeStateInput | null = null;
      if (
        (outcome.kind === "accepted" || outcome.kind === "conflict") &&
        isExactSafeNonNegativeInt(outcome.revision) &&
        outcome.revision > this.confirmedRevision
      ) {
        const hadQueuedDrafts = this.queued.length > 0;
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasFetchedSnapshot = true;
        this.queuedInit = null;
        if (hadQueuedDrafts) {
          const dropped = [...this.queued];
          this.discardedDrafts = dropped;
          this.queued = [];
          const reason = `Late receipt advanced revision to ${outcome.revision}; discarded queued drafts`;
          this.diagnostics.push(makeDiagnostic("STATE_CONFLICT", "state", reason, surfaceId));
          this.emitCoordinatorChange({
            type: "dropped",
            code: "STATE_CONFLICT",
            dropReason: "concurrent-state",
            reason,
            requests: this.mapDroppedRequests(dropped),
          });
        }
        this.cancelDeferredAction(
          "not_sent",
          "Action not sent: preceding state write was withdrawn before settling",
          hadQueuedDrafts ? "EFFECT_SUPPRESSED" : "STATE_CONFLICT",
        );
      } else if (!this.canAdvanceOutbound()) {
        if (this.explicitlyUnbound) {
          this.queuedInit = null;
          if (this.queued.length > 0) {
            const dropped = [...this.queued];
            this.discardedDrafts = dropped;
            this.queued = [];
            const reason = "Withdrawn write settled while surface remained unbound; discarded queued drafts";
            this.diagnostics.push(makeDiagnostic("SOURCE_UNBOUND", "state", reason, surfaceId));
            this.emitCoordinatorChange({
              type: "dropped",
              code: "STATE_DENIED",
              dropReason: "source-unbound",
              reason,
              requests: this.mapDroppedRequests(dropped),
            });
          }
          this.cancelDeferredAction("not_sent", "Action not sent: surface source is unbound", "SOURCE_UNBOUND");
        } else if (this.externalCapabilitiesSuspended) {
          // C5: Leave unsent queued init & queued drafts halted while capabilities are suspended
          this.cancelDeferredAction("not_sent", "Action not sent: external capabilities are suspended", "FORBIDDEN");
        } else {
          this.queuedInit = null;
          this.cancelDeferredAction("not_sent", "Action not sent: surface is not ready for outbound submission");
        }
      } else if (
        this.confirmedRevision === 0 &&
        this.queuedInit !== null &&
        this.queuedInit.sourceRevision === this.sourceRevision
      ) {
        // R6-9: Older source version's request settled without establishing confirmed state (`confirmedRevision === 0`),
        // so promote the current source version's staged `create-if-absent` (`init`) BEFORE any ordinary queued edits!
        promotedAfterWithdrawn = this.promoteQueuedInitToInFlight();
      } else if (this.queued.length > 0) {
        const nextHead = this.queued[0]!;
        if (nextHead.sourceRevision === this.sourceRevision && nextHead.baseRevision === this.confirmedRevision) {
          promotedAfterWithdrawn = this.promoteQueueHeadToInFlight();
        } else {
          const dropReason: LocalDropReason =
            nextHead.sourceRevision !== this.sourceRevision ? "source-switched" : "concurrent-state";
          const dropped = [...this.queued];
          this.discardedDrafts = dropped;
          this.queued = [];
          const reason = "Withdrawn write did not match queued sourceRevision/baseRevision; discarded queued drafts";
          this.diagnostics.push(makeDiagnostic("STATE_CONFLICT", "state", reason, surfaceId));
          this.emitCoordinatorChange({
            type: "dropped",
            code: "STATE_CONFLICT",
            dropReason,
            reason,
            requests: this.mapDroppedRequests(dropped),
          });
          this.cancelDeferredAction(
            "not_sent",
            "Action not sent: queued state write was withdrawn",
            dropReason === "source-switched" ? "SOURCE_SWITCHED" : "EFFECT_SUPPRESSED",
          );
        }
      } else {
        this.promoteDeferredActionIfReady();
      }
      this.emitCoordinatorChange({ type: "view" });
      if (
        promotedAfterWithdrawn &&
        this.inFlight?.operationId === promotedAfterWithdrawn.operationId &&
        !this.externalCapabilitiesSuspended
      ) {
        this.emitOutboundProposal(promotedAfterWithdrawn);
      }
      return { applied: true, state: this.effectiveState() };
    }

    if (outcome.kind === "accepted") {
      const head = this.inFlight;
      if (
        !head ||
        head.operationId !== outcome.operationId ||
        !isExactSafeNonNegativeInt(outcome.revision) ||
        outcome.revision <= this.confirmedRevision ||
        !isSafePlainObject(outcome.state)
      ) {
        this.diagnostics.push(
          makeDiagnostic(
            "STALE_RECEIPT",
            "state",
            `Ignored stale or unmatched accepted receipt "${outcome.operationId}" at revision ${outcome.revision}`,
            surfaceId,
          ),
        );
        return { applied: false, state: this.effectiveState() };
      }
      let provesSameChain = false;
      if (outcome.revision === head.baseRevision + 1 && head.sourceRevision === this.sourceRevision) {
        const expectedApplied = applyValidatedOperations(this.confirmedState, head.operations);
        if (expectedApplied.ok && canonicalJsonEquals(expectedApplied.next, outcome.state)) {
          provesSameChain = true;
        }
      }

      this.recordBoundedMapEntry(this.acceptedLocalCommits, head.operationId, outcome.revision);
      this.confirmedRevision = outcome.revision;
      this.confirmedState = cloneJsonObject(outcome.state);
      this.hasFetchedSnapshot = true;
      this.queuedInit = null;
      this.clearInFlight();
      onSettledBeforeNotify?.();

      let promotedNext: ProposeStateInput | null = null;
      if (provesSameChain) {
        if (this.canAdvanceOutbound()) {
          promotedNext = this.promoteQueueHeadToInFlight();
          if (!promotedNext) {
            this.promoteDeferredActionIfReady();
          }
        } else {
          // C5: External capabilities suspended while `head` was in flight — settle `head`, hold unsent `queued` drafts without promoting!
          const code = this.explicitlyUnbound ? "SOURCE_UNBOUND" : this.externalCapabilitiesSuspended ? "FORBIDDEN" : "EFFECT_SUPPRESSED";
          this.cancelDeferredAction("not_sent", "Action not sent: external capabilities are suspended", code);
        }
      } else {
        const hadQueuedDrafts = this.queued.length > 0;
        if (hadQueuedDrafts) {
          const dropped = [...this.queued];
          this.discardedDrafts = dropped;
          this.queued = [];
          const reason = `Accepted snapshot at revision ${outcome.revision} broke queued dependency chain; discarded dependent overlays`;
          this.diagnostics.push(makeDiagnostic("STATE_CONFLICT", "state", reason, surfaceId));
          this.emitCoordinatorChange({
            type: "dropped",
            code: "STATE_CONFLICT",
            dropReason: "concurrent-state",
            reason,
            requests: this.mapDroppedRequests(dropped),
          });
        }
        this.cancelDeferredAction(
          "not_sent",
          "Action not sent: state changed concurrently before queued action could submit",
          hadQueuedDrafts ? "EFFECT_SUPPRESSED" : "STATE_CONFLICT",
        );
      }
      this.emitCoordinatorChange({ type: "view" });
      if (promotedNext && this.currentOutboundProposal()?.operationId === promotedNext.operationId && !this.externalCapabilitiesSuspended) {
        this.emitOutboundProposal(promotedNext);
      }
      return { applied: true, state: this.effectiveState() };
    }

    if (outcome.kind === "conflict") {
      if (this.inFlight?.operationId !== outcome.operationId) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored stale conflict receipt "${outcome.operationId}"`, surfaceId),
        );
        return { applied: false, state: this.effectiveState() };
      }
      if (!isExactSafeNonNegativeInt(outcome.revision) || !isSafePlainObject(outcome.state)) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored malformed conflict receipt "${outcome.operationId}"`, surfaceId),
        );
        return { applied: false, state: this.effectiveState() };
      }
      const wasCreateIfAbsentInit =
        this.inFlight.baseRevision === 0 &&
        this.inFlight.operations.length === 1 &&
        this.inFlight.operations[0]?.op === "init" &&
        this.queued.length === 0;

      if (outcome.revision > this.confirmedRevision) {
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasFetchedSnapshot = true;
        this.queuedInit = null;
      }
      const allVisible = this.visiblePendingEntries();
      this.clearInFlight();
      this.queued = [];
      onSettledBeforeNotify?.();
      if (!wasCreateIfAbsentInit) {
        this.cancelDeferredAction("not_sent", "Action not sent: the state change it depended on conflicted on the server");
      } else {
        this.promoteDeferredActionIfReady();
      }
      if (!wasCreateIfAbsentInit && allVisible.length > 0) {
        this.discardedDrafts = allVisible;
        const reason = `State conflict at revision ${outcome.revision}; restored authoritative state`;
        this.diagnostics.push(makeDiagnostic("STATE_CONFLICT", "state", reason, surfaceId));
        this.emitCoordinatorChange({
          type: "dropped",
          code: "STATE_CONFLICT",
          dropReason: "conflict",
          reason,
          requests: this.mapDroppedRequests(allVisible),
        });
      }
      this.emitCoordinatorChange({ type: "view" });
      return { applied: true, state: this.effectiveState() };
    }

    // Denied: only an active in-flight write can legitimately receive a server denial;
    // unsent `queued` drafts have never left the client, so a denial naming a queued ID is rejected as stale/unmatched (`R4a`).
    if (this.inFlight?.operationId !== outcome.operationId) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", `Ignored unmatched denial for "${outcome.operationId}"`, surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }
    const wasCreateIfAbsentInit =
      this.inFlight.operations.length === 1 && this.inFlight.operations[0]?.op === "init";
    if (wasCreateIfAbsentInit) {
      this.initProposedForSourceRevision = null;
    }
    let deniedDropped: PendingOverlayEntry[] = wasCreateIfAbsentInit
      ? [...this.queued]
      : this.visiblePendingEntries();
    if (!wasCreateIfAbsentInit && deniedDropped.length === 0) {
      deniedDropped = [this.inFlight];
    }
    this.discardedDrafts = deniedDropped;
    this.clearInFlight();
    this.queued = [];
    onSettledBeforeNotify?.();
    this.cancelDeferredAction("not_sent", `Action not sent: preceding state write was denied (${outcome.code})`);
    this.diagnostics.push(makeDiagnostic(outcome.code, "state", outcome.message, surfaceId));
    if (deniedDropped.length > 0) {
      this.emitCoordinatorChange({
        type: "dropped",
        code: "STATE_DENIED",
        dropReason: "denied",
        reason: `${outcome.code}: ${outcome.message}`,
        requests: this.mapDroppedRequests(deniedDropped),
      });
    }
    this.emitCoordinatorChange({ type: "view" });
    return { applied: true, state: this.effectiveState() };
  }

  private matchesOwnInFlightCommit(cause: unknown): cause is Required<StateCommitCause> {
    if (!this.inFlight) return false;
    if (typeof this.actorId !== "string" || this.actorId.length === 0) return false;
    if (typeof this.sessionInstanceId !== "string" || this.sessionInstanceId.length === 0) return false;
    if (!isSafePlainObject(cause)) return false;
    if (
      typeof cause.operationId !== "string" ||
      cause.operationId.length === 0 ||
      cause.operationId !== this.inFlight.operationId
    ) {
      return false;
    }
    if (typeof cause.actorId !== "string" || cause.actorId.length === 0 || cause.actorId !== this.actorId) {
      return false;
    }
    if (
      typeof cause.clientSessionId !== "string" ||
      cause.clientSessionId.length === 0 ||
      cause.clientSessionId !== this.sessionInstanceId
    ) {
      return false;
    }
    if (!isExactSafeNonNegativeInt(cause.baseRevision) || cause.baseRevision !== this.inFlight.baseRevision) {
      return false;
    }
    return true;
  }

  canCorrelateOwnInFlightPush(
    revision: number,
    state: unknown,
    snapshotIdentity: SurfaceIdentity | undefined,
    cause: unknown,
  ): boolean {
    if (!this.inFlight || !this.inFlight.handedToTransport) return false;
    if (snapshotIdentity === undefined || !this.matchesExactIdentity(snapshotIdentity)) return false;
    if (
      !isExactSafeNonNegativeInt(revision) ||
      revision <= this.confirmedRevision ||
      !isValidSnapshotStateObject(state)
    ) {
      return false;
    }
    return this.matchesOwnInFlightCommit(cause);
  }

  recordConfirmedByEcho(operationId: string, revision: number): void {
    this.recordBoundedMapEntry(this.confirmedByEchoIds, operationId, revision);
  }

  hasAcceptedLocalCommit(operationId: string, revision: number): boolean {
    return this.acceptedLocalCommits.get(operationId) === revision;
  }

  applyAuthoritativePush(
    revision: number,
    state: JsonObject,
    snapshotIdentity?: SurfaceIdentity,
    options?: {
      readonly monotonicCasGuaranteed?: boolean;
      /** Server-verified commit provenance (v10 §19 B / K2). */
      readonly cause?: StateCommitCause;
      /** Compatible alias for `cause` (`@Kirby` hostAdapter naming). */
      readonly origin?: StateWriteOrigin;
      /** Invoked synchronously once the snapshot advances confirmed state (and retires fenced work), BEFORE coordinator observers run. */
      readonly onSettledBeforeNotify?: () => void;
    },
  ): JsonObject {
    const surfaceId = this.identity?.surfaceId ?? "";
    const effectiveIdentity = snapshotIdentity ?? this.identity ?? undefined;
    if (!this.matchesExactIdentity(effectiveIdentity)) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", "Ignored snapshot for mismatched surface identity", surfaceId),
      );
      return this.effectiveState();
    }
    if (!isExactSafeNonNegativeInt(revision) || !isValidSnapshotStateObject(state)) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", "Ignored snapshot push with invalid revision or state payload", surfaceId),
      );
      return this.effectiveState();
    }

    const pushCause = options?.cause ?? options?.origin;
    // Expected duplicate push for an already-accepted commit of this session (HTTP arrived before push, even if newer writes followed):
    if (
      pushCause &&
      typeof pushCause.operationId === "string" &&
      this.acceptedLocalCommits.get(pushCause.operationId) === revision &&
      revision <= this.confirmedRevision
    ) {
      return this.effectiveState();
    }

    if (revision < this.confirmedRevision) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", `Ignored older snapshot rev ${revision} (current ${this.confirmedRevision})`, surfaceId),
      );
      return this.effectiveState();
    }
    if (this.hasFetchedSnapshot && revision === this.confirmedRevision) {
      // Idempotent duplicate push of the already-confirmed revision is a silent no-op (`session-semantic.json` ruling 6)
      return this.effectiveState();
    }

    // B1 / K1: An authoritative `revision = 0` snapshot confirms the surface is uninitialized on the server:
    // 1. It MUST NOT release or withdraw an active `expectedRevision = 0` in-flight write (0 is NOT > 0).
    // 2. When no write is active yet, it records `hasFetchedSnapshot = true` while keeping `confirmedRevision === 0`
    //    so `buildCreateIfAbsentProposal(defaults)` can still propose `init` at `expectedRevision = 0`!
    if (revision === 0 && this.confirmedRevision === 0) {
      this.hasFetchedSnapshot = true;
      if (this.inFlight === null && this.queued.length === 0) {
        this.confirmedState = cloneJsonObject(state);
      }
      return this.effectiveState();
    }

    // Section B / K2 (`P10-1`): Provenance-verified self-write commit arriving via push BEFORE HTTP response!
    // Never guessed from state equality or partial `origin` — requires complete server-verified `options.cause` matching `inFlight`.
    if (this.matchesOwnInFlightCommit(options?.cause)) {
      const confirmedOpId = this.inFlight!.operationId;
      const nextEffective = this.applyServerOutcome({
        kind: "accepted",
        identity: effectiveIdentity!,
        revision,
        state,
        operationId: confirmedOpId,
      });
      this.recordBoundedMapEntry(this.confirmedByEchoIds, confirmedOpId, revision);
      return nextEffective;
    }

    this.confirmedRevision = revision;
    this.confirmedState = cloneJsonObject(state);
    this.hasFetchedSnapshot = true;
    this.queuedInit = null;

    const visibleBefore = this.visiblePendingEntries();
    let droppedForCoordinator: PendingOverlayEntry[] = [];
    let droppedReason = "";
    if (this.inFlight !== null || this.queued.length > 0 || this.deferredAction !== null) {
      const isInFlightPureCreateIfAbsentInit =
        this.inFlight !== null &&
        this.inFlight.baseRevision === 0 &&
        this.inFlight.operations.length === 1 &&
        this.inFlight.operations[0]?.op === "init";
      const wasPureCreateIfAbsentInit = isInFlightPureCreateIfAbsentInit && this.queued.length === 0;
      const nonInitVisibleBefore = isInFlightPureCreateIfAbsentInit ? [...this.queued] : visibleBefore;

      const hadQueuedBefore = this.queued.length > 0;
      if (nonInitVisibleBefore.length > 0 && !wasPureCreateIfAbsentInit) {
        this.discardedDrafts = nonInitVisibleBefore;
        droppedForCoordinator = nonInitVisibleBefore;
        droppedReason = `External state update (rev ${revision}) superseded pending local edits`;
        this.diagnostics.push(makeDiagnostic("STATE_CONFLICT", "state", droppedReason, surfaceId));
      }
      this.queued = [];
      if (!wasPureCreateIfAbsentInit) {
        this.cancelDeferredAction(
          "not_sent",
          `Action not sent: external state update (rev ${revision}) superseded pending state`,
          hadQueuedBefore ? "EFFECT_SUPPRESSED" : "STATE_CONFLICT",
        );
      }

      if (this.inFlight) {
        const useFence = options?.monotonicCasGuaranteed ?? this.revisionFence;
        if (useFence && revision > this.inFlight.baseRevision) {
          this.recordBoundedMapEntry(this.orphanedInFlightIds, this.inFlight.operationId, this.inFlight.baseRevision);
          this.clearInFlight();
          if (wasPureCreateIfAbsentInit) {
            this.promoteDeferredActionIfReady();
          }
        } else {
          this.inFlightOverlayWithdrawn = true;
        }
      }
    }
    options?.onSettledBeforeNotify?.();
    if (droppedForCoordinator.length > 0) {
      this.emitCoordinatorChange({
        type: "dropped",
        code: "STATE_CONFLICT",
        dropReason: "concurrent-state",
        reason: droppedReason,
        requests: this.mapDroppedRequests(droppedForCoordinator),
      });
    }
    this.emitCoordinatorChange({ type: "view" });
    return this.effectiveState();
  }

  private validateActionPrerequisites(params: {
    action: string;
    payload: unknown;
    requestId?: string;
    activationToken: unknown;
    nowMs?: number;
    consumeToken: boolean;
  }):
    | { ok: true; requestId: string; payload: JsonValue }
    | { ok: false; diagnostic: SurfaceDiagnostic } {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (this.externalCapabilitiesSuspended) {
      const diagnostic = makeDiagnostic(
        "FORBIDDEN",
        "action",
        "External capabilities are suspended (401/403); actions are blocked until resumed",
        surfaceId,
        undefined,
        this.externalSuspensionCause ?? "unknown",
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.persistentHostAvailable) {
      const diagnostic = makeDiagnostic("UNSUPPORTED_CAPABILITY", "action", "Actions require an active persistent host", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.identity || !surfaceId) {
      const diagnostic = makeDiagnostic("MISSING_SURFACE_ID", "action", "Actions require surface id", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.duplicateId) {
      const diagnostic = makeDiagnostic("DUPLICATE_SURFACE_ID", "action", "Duplicate surface id", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.hasValidIdSource) {
      const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "action", "No cryptographic ID generator available for actions", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.explicitlyUnbound) {
      const diagnostic = makeDiagnostic(
        "SOURCE_UNBOUND",
        "action",
        "External actions cannot fire while surface source is unbound",
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!this.sourceFinished) {
      const diagnostic = makeDiagnostic("PREVIEW_NOT_FINISHED", "action", "External actions cannot fire before finishSource succeeds", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!params.action || RESERVED_PROTOTYPE_KEYS.has(params.action)) {
      const diagnostic = makeDiagnostic("UNKNOWN_ACTION", "action", "Invalid action name", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const gesture = verifyUserActivationTokenWithReceiver(
      params.activationToken,
      {
        identity: this.identity,
        sessionInstanceId: this.sessionInstanceId,
        sourceRevision: this.sourceRevision,
        runtimeEpoch: this.runtimeEpoch,
        frameRevision: this.frameRevision,
        action: params.action,
        nowMs: params.nowMs ?? this.now(),
        consume: params.consumeToken,
      },
      this.tokenIssuerAuthority,
    );
    if (!gesture.ok) {
      const diagnostic = makeDiagnostic(gesture.code, "action", gesture.message, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    const cleanPayload = sanitizeAndCanonicalizeJson(params.payload);
    if (!cleanPayload.ok) {
      const diagnostic = makeDiagnostic(cleanPayload.code, "action", `Action payload invalid: ${cleanPayload.reason}`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (cleanPayload.utf8Bytes > DEFAULT_MAX_ACTION_PAYLOAD_BYTES) {
      const diagnostic = makeDiagnostic("PAYLOAD_TOO_LARGE", "action", `Action payload exceeds ${DEFAULT_MAX_ACTION_PAYLOAD_BYTES} UTF-8 bytes`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const reqId = params.requestId !== undefined ? params.requestId : this.mintId("req");
    if (!reqId) {
      const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "action", "Action requestId must be non-empty", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    return { ok: true, requestId: reqId, payload: cleanPayload.value };
  }

  private buildImmediateActionInput(requestId: string, action: string, payload: JsonValue):
    | { ok: true; request: EmitActionInput }
    | { ok: false; diagnostic: SurfaceDiagnostic } {
    const surfaceId = this.identity?.surfaceId ?? "";
    let saveOperations: { operationId: string; operations: StateOperation[] } | undefined;
    const activeQueued = this.queued.filter((q) => q.sourceRevision === this.sourceRevision);
    if (activeQueued.length > 0) {
      const saveOpId = this.mintId("save");
      if (!saveOpId) {
        const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "action", "Cannot mint save operationId", surfaceId);
        this.diagnostics.push(diagnostic);
        return { ok: false, diagnostic };
      }
      const mergedOps = activeQueued.flatMap((p) => p.operations);
      const totalBytes = activeQueued.reduce((acc, p) => acc + p.utf8Bytes, 0);
      saveOperations = {
        operationId: saveOpId,
        operations: mergedOps,
      };
      this.inFlight = this.makeInFlightEntry(saveOpId, this.sourceRevision, this.confirmedRevision, mergedOps, totalBytes);
      this.inFlightOverlayWithdrawn = false;
      this.inFlightUncertain = false;
      this.queued = [];
    }

    const request: EmitActionInput = Object.freeze({
      identity: cloneIdentity(this.identity!),
      sourceRevision: this.sourceRevision,
      action,
      requestId,
      expectedStateRevision: this.confirmedRevision,
      payload,
      ...(this.emitClientSessionId && this.sessionInstanceId ? { clientSessionId: this.sessionInstanceId } : {}),
      saveOperations,
    });
    this.recordTrackedAction({
      requestId,
      action,
      origin: "submitted",
      sourceRevision: this.sourceRevision,
      expectedStateRevision: this.confirmedRevision,
      saveOperationId: saveOperations?.operationId,
      frozenRequest: request,
      handedToTransport: false,
      uncertainSinceMs: null,
      retryAttempts: 0,
      status: "submitting",
      submissionStatus: "submitting",
    });
    return { ok: true, request };
  }

  prepareAction(params: {
    action: string;
    payload: unknown;
    requestId?: string;
    activationToken: unknown;
    nowMs?: number;
  }): { ok: true; request: EmitActionInput } | { ok: false; diagnostic: SurfaceDiagnostic } {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (this.inFlight !== null || this.uncertainActionId !== null) {
      // Perform non-consuming prerequisite checks first only when basic surface readiness fails;
      // when an ordinary write or uncertain action is pending, synchronous `prepareAction` rejects immediately.
      if (!this.persistentHostAvailable || !this.identity || !surfaceId || this.duplicateId || !this.hasValidIdSource || !this.sourceFinished) {
        return this.validateActionPrerequisites({ ...params, consumeToken: false }) as { ok: false; diagnostic: SurfaceDiagnostic };
      }
      const pendingDesc = this.inFlight
        ? `state operation "${this.inFlight.operationId}" is still in flight`
        : `action "${this.uncertainActionId}" is still awaiting uncertain recovery`;
      const diagnostic = makeDiagnostic(
        "IN_FLIGHT_WRITE_PENDING",
        "action",
        `Cannot emit action "${params.action}" while ${pendingDesc}`,
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const validated = this.validateActionPrerequisites({ ...params, consumeToken: true });
    if (!validated.ok) return validated;
    return this.buildImmediateActionInput(validated.requestId, params.action, validated.payload);
  }

  /**
   * Causal action submission (v10 §19 C / K3):
   * - Consumes the authentic user gesture token ONCE at the trusted input entry point and binds `{ requestId, sourceRevision, action, payload }`.
   * - If no write is in flight, immediately returns `{ ok: true, status: "ready", request }` (taking over unsent `queued` edits as `saveOperations`).
   * - If an ordinary write is in flight, holds this bound action in `"waiting"` until the write chain settles, then exposes it via `takeReadyAction()`
   *   (or marks it `"not_sent"` if the preceding write conflicted, failed, or was superseded — never re-consuming a gesture token).
   */
  enqueueActionWithGesture(params: {
    action: string;
    payload: unknown;
    requestId?: string;
    activationToken: unknown;
    nowMs?: number;
  }): EnqueueActionResult {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (this.deferredAction !== null || this.readyDeferredRequest !== null) {
      const diagnostic = makeDiagnostic(
        "IN_FLIGHT_WRITE_PENDING",
        "action",
        "Another deferred action is already waiting for the active state write to confirm",
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    const validated = this.validateActionPrerequisites({ ...params, consumeToken: true });
    if (!validated.ok) return validated;

    if (this.uncertainActionId !== null) {
      const diagnostic = makeDiagnostic(
        "IN_FLIGHT_WRITE_PENDING",
        "action",
        `Cannot enqueue action "${params.action}" while uncertain action "${this.uncertainActionId}" has not been recovered`,
        surfaceId,
      );
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    if (this.inFlight === null) {
      const built = this.buildImmediateActionInput(validated.requestId, params.action, validated.payload);
      if (!built.ok) return built;
      return {
        ok: true,
        status: "ready",
        requestId: validated.requestId,
        request: built.request,
      };
    }

    this.deferredAction = {
      requestId: validated.requestId,
      sourceRevision: this.sourceRevision,
      action: params.action,
      payload: validated.payload,
      waitingOnOperationId: this.inFlight.operationId,
    };
    this.recordTrackedAction({
      requestId: validated.requestId,
      action: params.action,
      origin: "submitted",
      sourceRevision: this.sourceRevision,
      expectedStateRevision: this.confirmedRevision,
      handedToTransport: false,
      uncertainSinceMs: null,
      retryAttempts: 0,
      status: "waiting_for_write",
      submissionStatus: "waiting_for_write",
    });
    return {
      ok: true,
      status: "waiting",
      requestId: validated.requestId,
      waitingOnOperationId: this.inFlight.operationId,
      request: null,
    };
  }

  /**
   * Reconciles `EmitActionOutcome` (v10 §19 C / K3 & R4):
   * verifies exact `identity` + tracked `"submitted"` `requestId` (+ `saveOperationId` correlation when present)
   * BEFORE mutating state, clearing recovery state, or updating action status.
   */
  applyActionOutcome(outcome: EmitActionOutcome, saveOperationId?: string): JsonObject {
    return this.applyActionOutcomeWithStatus(outcome, saveOperationId).state;
  }

  applyActionOutcomeWithStatus(
    outcome: EmitActionOutcome,
    saveOperationId?: string,
    onSettledBeforeNotify?: () => void,
  ): { readonly applied: boolean; readonly state: JsonObject } {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (
      !outcome ||
      typeof outcome !== "object" ||
      typeof outcome.requestId !== "string" ||
      outcome.requestId.length === 0 ||
      (outcome.kind !== "receipt" && outcome.kind !== "conflict" && outcome.kind !== "denied") ||
      (outcome.kind === "receipt" &&
        (typeof outcome.actionId !== "string" ||
          outcome.actionId.length === 0 ||
          (outcome.status !== "queued" && outcome.status !== "duplicate"))) ||
      (outcome.kind === "denied" && (!isActionDenialCode(outcome.code) || typeof outcome.message !== "string"))
    ) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "action", "Ignored malformed or unknown-kind action outcome", surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }
    const resolvedIdentity =
      outcome.identity ?? (outcome.kind === "denied" && this.identity ? cloneIdentity(this.identity) : undefined);
    if (!this.matchesExactIdentity(resolvedIdentity)) {
      this.diagnostics.push(
        makeDiagnostic(
          outcome.identity && this.identity && outcome.identity.surfaceGeneration !== this.identity.surfaceGeneration
            ? "GENERATION_MISMATCH"
            : "STALE_RECEIPT",
          "action",
          "Ignored action outcome with mismatched SurfaceIdentity",
          surfaceId,
        ),
      );
      return { applied: false, state: this.effectiveState() };
    }

    const tracked = this.trackedActions.get(outcome.requestId);
    if (
      !tracked ||
      tracked.origin !== "submitted" ||
      (tracked.submissionStatus !== "submitting" && tracked.submissionStatus !== "uncertain")
    ) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "action", `Ignored untracked or already-settled action outcome "${outcome.requestId}"`, surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }

    if (saveOperationId !== undefined && saveOperationId !== tracked.saveOperationId) {
      this.diagnostics.push(
        makeDiagnostic(
          "STALE_RECEIPT",
          "action",
          `Ignored action outcome "${outcome.requestId}" with mismatched saveOperationId "${saveOperationId}"`,
          surfaceId,
        ),
      );
      return { applied: false, state: this.effectiveState() };
    }

    if (
      outcome.kind === "receipt" &&
      (!isExactSafeNonNegativeInt(outcome.committedStateRevision) || !isSafePlainObject(outcome.state))
    ) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "action", `Ignored malformed action receipt "${outcome.requestId}"`, surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }

    if (
      outcome.kind === "conflict" &&
      (!isExactSafeNonNegativeInt(outcome.currentStateRevision) || !isSafePlainObject(outcome.state))
    ) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "action", `Ignored malformed action conflict "${outcome.requestId}"`, surfaceId),
      );
      return { applied: false, state: this.effectiveState() };
    }

    const effectiveSaveOpId = tracked.saveOperationId;
    const markTrackedSettled = (): void => {
      if (this.uncertainActionId === outcome.requestId) {
        this.uncertainActionId = null;
      }
      tracked.uncertainSinceMs = null;
      if (outcome.kind === "receipt") {
        tracked.submissionStatus = "queued";
        tracked.committedStateRevision = outcome.committedStateRevision;
        // C1: Never downgrade `tracked.status` back to `"queued"` if `applyActionExecutionResult` (`running`/`succeeded`/`failed`) arrived first!
        if (tracked.executionStatus === undefined) {
          tracked.status = "queued";
        }
      } else if (outcome.kind === "conflict") {
        tracked.submissionStatus = "conflict";
        if (tracked.executionStatus === undefined) {
          tracked.status = "conflict";
        }
      } else {
        tracked.submissionStatus = "denied";
        tracked.code = outcome.code;
        if (tracked.executionStatus === undefined) {
          tracked.status = "denied";
          tracked.error = outcome.message;
        }
      }
    };

    if (effectiveSaveOpId && this.inFlight && this.inFlight.operationId === effectiveSaveOpId) {
      if (outcome.kind === "receipt") {
        const snapshotRevision = outcome.stateRevision ?? outcome.committedStateRevision;
        const serverRes = this.applyServerOutcomeWithStatus(
          {
            kind: "accepted",
            identity: outcome.identity,
            revision: snapshotRevision,
            committedRevision: outcome.committedStateRevision,
            state: outcome.state,
            operationId: effectiveSaveOpId,
          },
          onSettledBeforeNotify,
        );
        if (!serverRes.applied) return serverRes;
        markTrackedSettled();
        return serverRes;
      }
      if (outcome.kind === "conflict") {
        this.diagnostics.push(
          makeDiagnostic("STATE_CONFLICT", "action", `Action "${outcome.requestId}" conflicted at revision ${outcome.currentStateRevision}`, surfaceId),
        );
        const serverRes = this.applyServerOutcomeWithStatus(
          {
            kind: "conflict",
            identity: outcome.identity,
            revision: outcome.currentStateRevision,
            state: outcome.state,
            operationId: effectiveSaveOpId,
          },
          onSettledBeforeNotify,
        );
        if (!serverRes.applied) return serverRes;
        markTrackedSettled();
        return serverRes;
      }
      if (!isStateDenialCode(outcome.code)) {
        // Action-specific denial code (e.g. UNKNOWN_ACTION, HOST_CONFIRMATION_DECLINED) on atomic save+action:
        // settle `this.inFlight` (`effectiveSaveOpId`) atomically as denied alongside the action!
        const saveDropped = this.visiblePendingEntries().length > 0 ? this.visiblePendingEntries() : [this.inFlight];
        this.discardedDrafts = saveDropped;
        this.clearInFlight();
        this.queued = [];
        onSettledBeforeNotify?.();
        markTrackedSettled();
        this.diagnostics.push(makeDiagnostic(outcome.code, "action", outcome.message, surfaceId));
        this.emitCoordinatorChange({
          type: "dropped",
          code: "STATE_DENIED",
          dropReason: "denied",
          reason: `${outcome.code}: ${outcome.message}`,
          requests: this.mapDroppedRequests(saveDropped),
        });
        this.emitCoordinatorChange({ type: "view" });
        return { applied: true, state: this.effectiveState() };
      }
      this.diagnostics.push(makeDiagnostic(outcome.code, "action", outcome.message, surfaceId));
      const serverRes = this.applyServerOutcomeWithStatus(
        {
          kind: "denied",
          identity: resolvedIdentity!,
          code: outcome.code,
          message: outcome.message,
          operationId: effectiveSaveOpId,
        },
        onSettledBeforeNotify,
      );
      if (!serverRes.applied) return serverRes;
      markTrackedSettled();
      return serverRes;
    }

    onSettledBeforeNotify?.();
    markTrackedSettled();

    if (outcome.kind === "receipt") {
      const snapshotRevision = outcome.stateRevision ?? outcome.committedStateRevision;
      if (isExactSafeNonNegativeInt(snapshotRevision) && snapshotRevision > this.confirmedRevision) {
        this.confirmedRevision = snapshotRevision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasFetchedSnapshot = true;
        this.queuedInit = null;
      }
      return { applied: true, state: this.effectiveState() };
    }

    if (outcome.kind === "conflict") {
      this.diagnostics.push(
        makeDiagnostic("STATE_CONFLICT", "action", `Action "${outcome.requestId}" conflicted at revision ${outcome.currentStateRevision}`, surfaceId),
      );
      if (outcome.currentStateRevision > this.confirmedRevision) {
        return {
          applied: true,
          state: this.applyAuthoritativePush(outcome.currentStateRevision, outcome.state, outcome.identity),
        };
      }
      return { applied: true, state: this.effectiveState() };
    }

    this.diagnostics.push(makeDiagnostic(outcome.code, "action", outcome.message, surfaceId));
    return { applied: true, state: this.effectiveState() };
  }

  /**
   * Validates and records bounded agent execution progress/completion for an accepted action (v10 §19 C):
   * enforces monotonic `resultRevision` and reports `matchesCurrentSource = false` for older `sourceRevision` instances
   * so hosts never invoke stale guest callbacks on a newly loaded source.
   */
  applyActionExecutionResult(input: ActionExecutionResult): { accepted: boolean; matchesCurrentSource: boolean } {
    const surfaceId = this.identity?.surfaceId ?? "";
    const validStatus =
      input.status === "running" || input.status === "succeeded" || input.status === "failed";
    if (
      !validStatus ||
      !this.matchesExactIdentity(input.identity) ||
      typeof input.requestId !== "string" ||
      !input.requestId ||
      !isExactSafeNonNegativeInt(input.sourceRevision) ||
      !isExactSafeNonNegativeInt(input.resultRevision) ||
      input.resultRevision < 1
    ) {
      this.diagnostics.push(
        makeDiagnostic(
          validStatus ? "STALE_RECEIPT" : "INVALID_JSON_VALUE",
          "action",
          "Invalid or mismatched ActionExecutionResult",
          surfaceId,
        ),
      );
      return { accepted: false, matchesCurrentSource: false };
    }
    let cleanResult: JsonValue | undefined;
    if (input.result !== undefined) {
      const checked = sanitizeAndCanonicalizeJson(input.result);
      if (!checked.ok || checked.utf8Bytes > DEFAULT_MAX_ACTION_PAYLOAD_BYTES) {
        this.diagnostics.push(makeDiagnostic("PAYLOAD_TOO_LARGE", "action", "ActionExecutionResult payload invalid or too large", surfaceId));
        return { accepted: false, matchesCurrentSource: false };
      }
      cleanResult = checked.value;
    }
    const cleanError = typeof input.error === "string" ? truncateCodePoints(input.error, MAX_DIAGNOSTIC_CODE_POINTS) : undefined;

    let tracked = this.trackedActions.get(input.requestId);
    if (tracked) {
      // C1: Verify `input.sourceRevision` matches the original submitted action's `sourceRevision`!
      if (tracked.origin === "submitted" && input.sourceRevision !== tracked.sourceRevision) {
        this.diagnostics.push(
          makeDiagnostic(
            "STALE_RECEIPT",
            "action",
            `Rejected ActionExecutionResult for "${input.requestId}": sourceRevision ${input.sourceRevision} !== submitted ${tracked.sourceRevision}`,
            surfaceId,
          ),
        );
        return { accepted: false, matchesCurrentSource: false };
      }
      if (tracked.executionStatus === "succeeded" || tracked.executionStatus === "failed") {
        this.diagnostics.push(
          makeDiagnostic(
            "STALE_RECEIPT",
            "action",
            `Ignored execution result "${input.status}" at resultRevision ${input.resultRevision} after terminal "${tracked.executionStatus}" for "${input.requestId}"`,
            surfaceId,
          ),
        );
        return { accepted: false, matchesCurrentSource: false };
      }
      if (tracked.resultRevision !== undefined && input.resultRevision <= tracked.resultRevision) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "action", `Ignored non-monotonic resultRevision ${input.resultRevision} for "${input.requestId}"`, surfaceId),
        );
        return { accepted: false, matchesCurrentSource: false };
      }
      tracked.executionStatus = input.status;
      tracked.status = input.status;
      tracked.resultRevision = input.resultRevision;
      tracked.result = cleanResult;
      tracked.error = cleanError;
    } else {
      // C1: Unknown/older instance request recorded permanently as `"observed_history"` — NEVER promoted on subsequent `resultRevision` updates!
      tracked = {
        requestId: input.requestId,
        action: "",
        origin: "observed_history",
        sourceRevision: input.sourceRevision,
        expectedStateRevision: this.confirmedRevision,
        handedToTransport: false,
        uncertainSinceMs: null,
        retryAttempts: 0,
        executionStatus: input.status,
        status: input.status,
        resultRevision: input.resultRevision,
        result: cleanResult,
        error: cleanError,
      };
      this.recordTrackedAction(tracked);
      return { accepted: true, matchesCurrentSource: false };
    }

    return {
      accepted: true,
      matchesCurrentSource:
        tracked.origin === "submitted" &&
        input.sourceRevision === tracked.sourceRevision &&
        tracked.sourceRevision === this.sourceRevision,
    };
  }
}

// ---- Compact Deduplication Records (v10 §19 D & F / K4, K7, K8) ----

interface CompactOpReceipt {
  readonly fingerprintVersion: 1;
  readonly sha256: string;
  readonly revision: number;
  readonly operationId: string;
}

interface CompactActionReceipt {
  readonly fingerprintVersion: 1;
  readonly sha256: string;
  readonly actionId: string;
  readonly requestId: string;
  readonly committedStateRevision: number;
}

interface RecentRevisionSnapshot {
  readonly revision: number;
  readonly state: JsonObject;
  readonly utf8Bytes?: number;
}

interface StoredSurfaceRecord {
  scopeId: string;
  surfaceId: string;
  surfaceGeneration: number;
  stateSchemaVersion: number;
  revision: number;
  state: JsonObject;
  updatedByActor: string | null;
  lastCause: StateCommitCause | null;
  recentSnapshots: RecentRevisionSnapshot[];
  opResults: Map<string, CompactOpReceipt>;
  actionReceipts: Map<string, CompactActionReceipt>;
}

export interface AuthoritativeEngineOptions {
  readonly maxStateChars?: number;
  readonly maxStateBytes?: number;
  readonly maxActionPayloadBytes?: number;
  readonly maxOperationsPerCall?: number;
  readonly maxIdempotencyRecordsPerSurface?: number;
  readonly maxOutboxEntries?: number;
  readonly maxSnapshotBytes?: number;
  readonly maxRecentSnapshots?: number;
  readonly maxRecentSnapshotBytes?: number;
  readonly allowedActions?: ReadonlySet<string>;
  /**
   * Synchronous host-provided authority for the active `sourceRevision` of a persistent surface (`v27 §35`).
   * When omitted, `null`, or returning `null`/`undefined` for a surface, new state writes and actions are
   * refused with `UNSUPPORTED_CAPABILITY` (never defaulting to `0`/`1`), while reads and idempotent replays
   * of already-accepted requests remain available.
   */
  readonly sourceAuthority?: SourceAuthority | null;
  /** When true, commits queue into `drainPendingChangeEvents()` so durable hosts publish ONLY after fsync/rename (v12 §20 C2). */
  readonly deferChangeNotifications?: boolean;
}

interface SerializedSurfaceRecordV2 {
  readonly tupleKey: string;
  readonly surfaceGeneration: number;
  readonly stateSchemaVersion: number;
  readonly revision: number;
  readonly state: JsonObject;
  readonly updatedByActor: string | null;
  readonly lastCause?: StateCommitCause | null;
  readonly recentSnapshots?: readonly RecentRevisionSnapshot[];
  readonly opResults: ReadonlyArray<readonly [string, CompactOpReceipt]>;
  readonly actionReceipts: ReadonlyArray<readonly [string, CompactActionReceipt]>;
}

interface SerializedEngineSnapshotV2 {
  readonly snapshotFormat: typeof SNAPSHOT_FORMAT_V2;
  readonly version: 2;
  readonly actionSeq: number;
  readonly outbox: readonly OutboxActionRecord[];
  readonly cancelledOutbox?: readonly CancelledOutboxActionRecord[];
  readonly records: readonly SerializedSurfaceRecordV2[];
  readonly retiredRecords?: readonly SerializedSurfaceRecordV2[];
}

interface SurfaceSubscriptionEntry {
  readonly actorId: string;
  readonly identity: SurfaceIdentity;
  readonly onCommit: (event: SurfaceStateChangeEvent) => void;
  readonly onRevoked?: (info: { identity: SurfaceIdentity; code: "FORBIDDEN" | "GENERATION_MISMATCH"; message: string }) => void;
}

const FALLBACK_IDENTITY: SurfaceIdentity = Object.freeze({
  scopeId: "",
  surfaceId: "",
  surfaceGeneration: 1,
  stateSchemaVersion: 1,
});

export class AuthoritativeStateEngine {
  private readonly records = new Map<string, StoredSurfaceRecord>();
  private readonly retiredRecords = new Map<string, StoredSurfaceRecord>();
  private readonly outbox: OutboxActionRecord[] = [];
  private readonly cancelledOutbox: CancelledOutboxActionRecord[] = [];
  private readonly pendingChangeEvents: SurfaceStateChangeEvent[] = [];
  private readonly listeners = new Set<(event: SurfaceStateChangeEvent) => void>();
  private readonly surfaceSubscribers = new Set<SurfaceSubscriptionEntry>();
  private readonly maxStateBytes: number;
  private readonly maxActionPayloadBytes: number;
  private readonly maxOperationsPerCall: number;
  private readonly maxIdempotencyRecordsPerSurface: number;
  private readonly maxOutboxEntries: number;
  private readonly maxSnapshotBytes: number;
  private readonly maxRecentSnapshots: number;
  private readonly maxRecentSnapshotBytes: number;
  private readonly allowedActions: ReadonlySet<string> | null;
  private readonly deferChangeNotifications: boolean;
  private sourceAuthority: SourceAuthority | null;
  private actionSeq = 0;

  constructor(
    private readonly authorizer: HostAuthorizer,
    options?: AuthoritativeEngineOptions,
  ) {
    this.maxStateBytes = options?.maxStateBytes ?? options?.maxStateChars ?? DEFAULT_MAX_STATE_BYTES;
    this.maxActionPayloadBytes = options?.maxActionPayloadBytes ?? DEFAULT_MAX_ACTION_PAYLOAD_BYTES;
    this.maxOperationsPerCall = options?.maxOperationsPerCall ?? DEFAULT_MAX_OPERATIONS_PER_CALL;
    this.maxIdempotencyRecordsPerSurface = options?.maxIdempotencyRecordsPerSurface ?? DEFAULT_MAX_IDEMPOTENCY_RECORDS_PER_SURFACE;
    this.maxOutboxEntries = options?.maxOutboxEntries ?? DEFAULT_MAX_OUTBOX_ENTRIES;
    this.maxSnapshotBytes = options?.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    this.maxRecentSnapshots = options?.maxRecentSnapshots ?? DEFAULT_RECENT_SNAPSHOT_RING;
    this.maxRecentSnapshotBytes = options?.maxRecentSnapshotBytes ?? DEFAULT_RECENT_SNAPSHOT_RING_BYTES;
    this.allowedActions = options?.allowedActions ?? null;
    this.sourceAuthority = options?.sourceAuthority ?? null;
    this.deferChangeNotifications = options?.deferChangeNotifications ?? false;
  }

  /** Replaces or binds the synchronous `SourceAuthority` consulted on new writes and actions (`v27 §35`). */
  setSourceAuthority(sourceAuthority: SourceAuthority | null): void {
    this.sourceAuthority = sourceAuthority;
  }

  private verifySourceAuthority(
    identity: SurfaceIdentity,
    requestSourceRevision: number,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly code: "UNSUPPORTED_CAPABILITY" | "STALE_EVENT"; readonly message: string } {
    if (!this.sourceAuthority) {
      return {
        ok: false,
        code: "UNSUPPORTED_CAPABILITY",
        message: "Authoritative source revision authority is not configured",
      };
    }
    const authoritativeRevision = this.sourceAuthority.current(cloneIdentity(identity));
    if (
      authoritativeRevision === null ||
      authoritativeRevision === undefined ||
      !isExactSafeNonNegativeInt(authoritativeRevision)
    ) {
      return {
        ok: false,
        code: "UNSUPPORTED_CAPABILITY",
        message: `No authoritative source revision registered for surface "${identity.surfaceId}"`,
      };
    }
    if (requestSourceRevision !== authoritativeRevision) {
      return {
        ok: false,
        code: "STALE_EVENT",
        message: `Request sourceRevision ${requestSourceRevision} does not match authoritative sourceRevision ${authoritativeRevision}`,
      };
    }
    return { ok: true };
  }

  /** Low-level commit hook for server broadcast adapters (SSE/WebSocket/local bus). */
  subscribe(listener: (event: SurfaceStateChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Permission-checked per-surface subscription with initial/reconnect snapshot repair & live revocation (v10 §19 G / K9).
   */
  subscribeSurface(params: {
    actorId: string;
    identity: SurfaceIdentity;
    lastSeenRevision?: number;
    onSnapshot?: (snapshot: ViewerStateSnapshot) => void;
    onCommit: (event: SurfaceStateChangeEvent) => void;
    onRevoked?: (info: { identity: SurfaceIdentity; code: "FORBIDDEN" | "GENERATION_MISMATCH"; message: string }) => void;
  }):
    | { readonly ok: true; readonly unsubscribe: () => void }
    | { readonly ok: false; readonly code: "FORBIDDEN" | "GENERATION_MISMATCH" | "INVALID_JSON_VALUE"; readonly message: string } {
    const snap = this.readSnapshot(params.actorId, params.identity);
    if ("code" in snap) {
      return { ok: false, code: snap.code, message: snap.message };
    }
    if (params.onSnapshot && (params.lastSeenRevision === undefined || snap.revision !== params.lastSeenRevision)) {
      try {
        params.onSnapshot(snap);
      } catch {
        // C2: Isolate observer callback errors
      }
    }
    const entry: SurfaceSubscriptionEntry = {
      actorId: params.actorId,
      identity: cloneIdentity(snap.identity),
      onCommit: params.onCommit,
      onRevoked: params.onRevoked,
    };
    this.surfaceSubscribers.add(entry);
    return {
      ok: true,
      unsubscribe: () => {
        this.surfaceSubscribers.delete(entry);
      },
    };
  }

  /** Drains queued commit events when `deferChangeNotifications: true` so durable hosts publish AFTER disk commit (v12 §20 C2). */
  drainPendingChangeEvents(): SurfaceStateChangeEvent[] {
    return this.pendingChangeEvents.splice(0, this.pendingChangeEvents.length);
  }

  /** Discards queued commit events if a durable write failed and rolled back memory (v12 §20 C2). */
  discardPendingChangeEvents(): void {
    this.pendingChangeEvents.length = 0;
  }

  /** Publishes queued (or explicit) commit events to subscribers with per-observer error isolation (v12 §20 C2). */
  publishChangeEvents(events?: readonly SurfaceStateChangeEvent[]): void {
    const batch = events ?? this.drainPendingChangeEvents();
    for (const event of batch) {
      this.deliverChangeEvent(event);
    }
  }

  private emitChange(record: StoredSurfaceRecord, cause: StateCommitCause): void {
    if (!this.deferChangeNotifications && this.listeners.size === 0 && this.surfaceSubscribers.size === 0) return;
    const identity: SurfaceIdentity = {
      scopeId: record.scopeId,
      surfaceId: record.surfaceId,
      surfaceGeneration: record.surfaceGeneration,
      stateSchemaVersion: record.stateSchemaVersion,
    };
    const clonedCause = cloneCause(cause);
    const event: SurfaceStateChangeEvent = {
      identity,
      revision: record.revision,
      stateRevision: record.revision,
      state: cloneJsonObject(record.state),
      cause: clonedCause,
      origin: clonedCause,
    };
    if (this.deferChangeNotifications) {
      this.pendingChangeEvents.push(event);
      return;
    }
    this.deliverChangeEvent(event);
  }

  private deliverChangeEvent(event: SurfaceStateChangeEvent): void {
    const { identity } = event;
    for (const fn of Array.from(this.listeners)) {
      try {
        fn(event);
      } catch {
        // C2: Never allow a throwing observer to abort an engine commit or starve sibling subscribers
      }
    }
    for (const sub of Array.from(this.surfaceSubscribers)) {
      if (sub.identity.scopeId !== identity.scopeId || sub.identity.surfaceId !== identity.surfaceId) {
        continue;
      }
      if (sub.identity.surfaceGeneration !== identity.surfaceGeneration) {
        this.surfaceSubscribers.delete(sub);
        try {
          sub.onRevoked?.({
            identity: cloneIdentity(sub.identity),
            code: "GENERATION_MISMATCH",
            message: `Surface generation ${sub.identity.surfaceGeneration} was retired`,
          });
        } catch {
          // C2: Isolate observer callback errors
        }
        continue;
      }
      if (!this.authorizer.canRead(sub.actorId, identity)) {
        this.surfaceSubscribers.delete(sub);
        try {
          sub.onRevoked?.({
            identity,
            code: "FORBIDDEN",
            message: "Subscriber read permission revoked",
          });
        } catch {
          // C2: Isolate observer callback errors
        }
        continue;
      }
      try {
        sub.onCommit(event);
      } catch {
        // C2: Isolate observer callback errors
      }
    }
  }

  private totalRecentSnapshotBytes(record: StoredSurfaceRecord): number {
    let total = 0;
    for (const entry of record.recentSnapshots) {
      total += entry.utf8Bytes ?? utf8ByteLength(JSON.stringify(entry.state));
    }
    return total;
  }

  private pushRecentSnapshot(record: StoredSurfaceRecord, revision: number, state: JsonObject): void {
    const utf8Bytes = utf8ByteLength(JSON.stringify(state));
    if (utf8Bytes > this.maxRecentSnapshotBytes || this.maxRecentSnapshots <= 0) {
      record.recentSnapshots = [];
      return;
    }
    record.recentSnapshots.push({ revision, state: cloneJsonObject(state), utf8Bytes });
    while (
      record.recentSnapshots.length > this.maxRecentSnapshots ||
      this.totalRecentSnapshotBytes(record) > this.maxRecentSnapshotBytes
    ) {
      record.recentSnapshots.shift();
    }
  }

  private stateForOpReceipt(
    record: StoredSurfaceRecord,
    targetRevision: number,
  ): { stateRevision: number; state: JsonObject; exact: boolean } {
    if (targetRevision === record.revision) {
      return { stateRevision: record.revision, state: cloneJsonObject(record.state), exact: true };
    }
    const found = record.recentSnapshots.find((s) => s.revision === targetRevision);
    if (found) {
      return { stateRevision: found.revision, state: cloneJsonObject(found.state), exact: true };
    }
    return { stateRevision: record.revision, state: cloneJsonObject(record.state), exact: false };
  }

  private stateForActionReceipt(
    record: StoredSurfaceRecord,
    actorId: string,
    stored: CompactActionReceipt,
  ): { stateRevision: number; state: JsonObject; exact: boolean } {
    // Section D: while an action is still in `outbox` (pending delivery/execution), its exact original `stateSnapshot` is preserved!
    const liveOutbox = this.outbox.find(
      (o) =>
        o.actionId === stored.actionId &&
        o.actorId === actorId &&
        o.identity.scopeId === record.scopeId &&
        o.identity.surfaceId === record.surfaceId &&
        o.identity.surfaceGeneration === record.surfaceGeneration,
    );
    if (liveOutbox) {
      return {
        stateRevision: stored.committedStateRevision,
        state: cloneJsonObject(liveOutbox.stateSnapshot),
        exact: true,
      };
    }
    return this.stateForOpReceipt(record, stored.committedStateRevision);
  }

  private serializeRecordEntry(tupleKey: string, rec: StoredSurfaceRecord): SerializedSurfaceRecordV2 {
    return {
      tupleKey,
      surfaceGeneration: rec.surfaceGeneration,
      stateSchemaVersion: rec.stateSchemaVersion,
      revision: rec.revision,
      state: rec.state,
      updatedByActor: rec.updatedByActor,
      lastCause: rec.lastCause,
      recentSnapshots: rec.recentSnapshots.map(({ revision, state }) => ({ revision, state })),
      opResults: Array.from(rec.opResults.entries()),
      actionReceipts: Array.from(rec.actionReceipts.entries()),
    };
  }

  exportSnapshot(): string {
    const snap: SerializedEngineSnapshotV2 = {
      snapshotFormat: SNAPSHOT_FORMAT_V2,
      version: 2,
      actionSeq: this.actionSeq,
      outbox: this.outbox,
      ...(this.cancelledOutbox.length > 0 ? { cancelledOutbox: this.cancelledOutbox } : {}),
      records: Array.from(this.records.entries()).map(([tupleKey, rec]) => this.serializeRecordEntry(tupleKey, rec)),
      ...(this.retiredRecords.size > 0
        ? {
            retiredRecords: Array.from(this.retiredRecords.entries()).map(([tupleKey, rec]) =>
              this.serializeRecordEntry(tupleKey, rec),
            ),
          }
        : {}),
    };
    return JSON.stringify(snap);
  }

  /**
   * Restores engine state from a serialized snapshot with strict pre-parse UTF-8 byte cap, `snapshotFormat` & `fingerprintVersion`
   * checks, JSON depth/node sanitization, and outbox <-> receipt referential integrity (v10 §19 F / K7, K8).
   */
  static fromSnapshot(
    authorizer: HostAuthorizer,
    snapshotJson: string,
    options?: AuthoritativeEngineOptions,
  ): AuthoritativeStateEngine {
    if (typeof snapshotJson !== "string" || snapshotJson.length === 0) {
      throw new SnapshotValidationError("Snapshot JSON must be a non-empty string");
    }
    const maxSnapBytes = options?.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    if (utf8ByteLength(snapshotJson) > maxSnapBytes) {
      throw new SnapshotValidationError(`Snapshot exceeds maximum UTF-8 byte limit (${maxSnapBytes})`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(snapshotJson);
    } catch (err) {
      throw new SnapshotValidationError(`Malformed snapshot JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SnapshotValidationError("Snapshot root must be a plain JSON object");
    }
    const rootObj = raw as Record<string, unknown>;
    for (const k of Object.keys(rootObj)) {
      if (RESERVED_PROTOTYPE_KEYS.has(k)) {
        throw new SnapshotValidationError(`Snapshot root contains reserved key "${k}"`);
      }
    }
    if (rootObj.snapshotFormat !== SNAPSHOT_FORMAT_V2 || rootObj.version !== 2) {
      throw new SnapshotValidationError(
        `Unsupported snapshotFormat "${String(rootObj.snapshotFormat)}" / version "${String(rootObj.version)}"`,
      );
    }
    if (!isExactSafeNonNegativeInt(rootObj.actionSeq)) {
      throw new SnapshotValidationError("Snapshot 'actionSeq' must be a safe non-negative integer");
    }
    if (!Array.isArray(rootObj.outbox) || !Array.isArray(rootObj.records)) {
      throw new SnapshotValidationError("Snapshot must contain 'outbox' and 'records' arrays");
    }

    const engine = new AuthoritativeStateEngine(authorizer, options);
    engine.actionSeq = rootObj.actionSeq;
    let maxObservedActionNum = 0;

    for (const rawRec of rootObj.records) {
      if (!rawRec || typeof rawRec !== "object" || Array.isArray(rawRec)) {
        throw new SnapshotValidationError("Invalid surface record entry");
      }
      const r = rawRec as Record<string, unknown>;
      if (typeof r.tupleKey !== "string") {
        throw new SnapshotValidationError("Surface record missing string 'tupleKey'");
      }
      if (engine.records.has(r.tupleKey)) {
        throw new SnapshotValidationError(`Duplicate surface tupleKey "${r.tupleKey}" in snapshot`);
      }
      let parsedTuple: unknown;
      try {
        parsedTuple = JSON.parse(r.tupleKey);
      } catch {
        throw new SnapshotValidationError(`Invalid surface tupleKey "${r.tupleKey}"`);
      }
      if (
        !Array.isArray(parsedTuple) ||
        parsedTuple.length !== 2 ||
        typeof parsedTuple[0] !== "string" ||
        !parsedTuple[0] ||
        typeof parsedTuple[1] !== "string" ||
        !parsedTuple[1] ||
        engine.keyOf(parsedTuple[0], parsedTuple[1]) !== r.tupleKey
      ) {
        throw new SnapshotValidationError(`Non-canonical surface tupleKey "${r.tupleKey}"`);
      }
      if (
        !isExactSafeNonNegativeInt(r.surfaceGeneration) ||
        r.surfaceGeneration < 1 ||
        !isExactSafeNonNegativeInt(r.stateSchemaVersion) ||
        r.stateSchemaVersion < 1 ||
        !isExactSafeNonNegativeInt(r.revision) ||
        (r.updatedByActor !== null && typeof r.updatedByActor !== "string") ||
        !r.state ||
        typeof r.state !== "object" ||
        Array.isArray(r.state) ||
        !Array.isArray(r.opResults) ||
        !Array.isArray(r.actionReceipts)
      ) {
        throw new SnapshotValidationError("Malformed surface record fields");
      }
      const cleanState = sanitizeAndCanonicalizeJson(r.state);
      if (!cleanState.ok || cleanState.utf8Bytes > engine.maxStateBytes) {
        throw new SnapshotValidationError("Surface state failed validation or byte limit");
      }

      let cleanLastCause: StateCommitCause | null = null;
      if (r.lastCause !== undefined && r.lastCause !== null) {
        if (typeof r.lastCause !== "object" || Array.isArray(r.lastCause)) {
          throw new SnapshotValidationError("Invalid lastCause in surface record");
        }
        const lc = r.lastCause as Record<string, unknown>;
        if (
          typeof lc.actorId !== "string" ||
          !lc.actorId ||
          typeof lc.operationId !== "string" ||
          !lc.operationId ||
          !isExactSafeNonNegativeInt(lc.baseRevision)
        ) {
          throw new SnapshotValidationError("Malformed lastCause fields in surface record");
        }
        cleanLastCause = {
          actorId: lc.actorId,
          ...(typeof lc.clientSessionId === "string" ? { clientSessionId: lc.clientSessionId } : {}),
          operationId: lc.operationId,
          baseRevision: lc.baseRevision,
          ...(lc.source === "client" || lc.source === "action" || lc.source === "agent" || lc.source === "retire"
            ? { source: lc.source }
            : {}),
        };
      }

      const opMap = new Map<string, CompactOpReceipt>();
      for (const pair of r.opResults) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") {
          throw new SnapshotValidationError("Invalid opResults pair in snapshot");
        }
        const val = pair[1] as Record<string, unknown>;
        if (
          val.fingerprintVersion !== FINGERPRINT_VERSION_V1 ||
          typeof val.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(val.sha256) ||
          !isExactSafeNonNegativeInt(val.revision) ||
          val.revision > r.revision ||
          typeof val.operationId !== "string" ||
          !val.operationId
        ) {
          throw new SnapshotValidationError("Invalid or unsupported CompactOpReceipt in snapshot");
        }
        opMap.set(pair[0], {
          fingerprintVersion: FINGERPRINT_VERSION_V1,
          sha256: val.sha256,
          revision: val.revision,
          operationId: val.operationId,
        });
      }

      const actMap = new Map<string, CompactActionReceipt>();
      for (const pair of r.actionReceipts) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") {
          throw new SnapshotValidationError("Invalid actionReceipts pair in snapshot");
        }
        const val = pair[1] as Record<string, unknown>;
        if (
          val.fingerprintVersion !== FINGERPRINT_VERSION_V1 ||
          typeof val.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(val.sha256) ||
          typeof val.actionId !== "string" ||
          !val.actionId ||
          typeof val.requestId !== "string" ||
          !val.requestId ||
          !isExactSafeNonNegativeInt(val.committedStateRevision) ||
          val.committedStateRevision > r.revision
        ) {
          throw new SnapshotValidationError("Invalid or unsupported CompactActionReceipt in snapshot");
        }
        const m = /^act_(\d+)$/.exec(val.actionId);
        if (m) {
          maxObservedActionNum = Math.max(maxObservedActionNum, Number(m[1]));
        }
        actMap.set(pair[0], {
          fingerprintVersion: FINGERPRINT_VERSION_V1,
          sha256: val.sha256,
          actionId: val.actionId,
          requestId: val.requestId,
          committedStateRevision: val.committedStateRevision,
        });
      }

      const recentSnaps: RecentRevisionSnapshot[] = [];
      if (r.recentSnapshots !== undefined) {
        if (!Array.isArray(r.recentSnapshots)) {
          throw new SnapshotValidationError("recentSnapshots must be an array");
        }
        for (const s of r.recentSnapshots.slice(-engine.maxRecentSnapshots)) {
          if (!s || typeof s !== "object" || Array.isArray(s)) {
            throw new SnapshotValidationError("Invalid recentSnapshot item");
          }
          const so = s as Record<string, unknown>;
          if (
            !isExactSafeNonNegativeInt(so.revision) ||
            so.revision > r.revision ||
            !so.state ||
            typeof so.state !== "object" ||
            Array.isArray(so.state)
          ) {
            throw new SnapshotValidationError("Invalid recentSnapshot fields");
          }
          const cs = sanitizeAndCanonicalizeJson(so.state);
          if (!cs.ok) throw new SnapshotValidationError("Invalid recentSnapshot state");
          if (cs.utf8Bytes <= engine.maxRecentSnapshotBytes) {
            recentSnaps.push({ revision: so.revision, state: cs.value as JsonObject, utf8Bytes: cs.utf8Bytes });
          }
        }
        let ringBytes = recentSnaps.reduce((acc, item) => acc + (item.utf8Bytes ?? 0), 0);
        while (recentSnaps.length > 0 && ringBytes > engine.maxRecentSnapshotBytes) {
          const dropped = recentSnaps.shift()!;
          ringBytes -= dropped.utf8Bytes ?? 0;
        }
      }

      engine.records.set(r.tupleKey, {
        scopeId: parsedTuple[0],
        surfaceId: parsedTuple[1],
        surfaceGeneration: r.surfaceGeneration,
        stateSchemaVersion: r.stateSchemaVersion,
        revision: r.revision,
        state: cleanState.value as JsonObject,
        updatedByActor: r.updatedByActor as string | null,
        lastCause: cleanLastCause,
        recentSnapshots: recentSnaps,
        opResults: opMap,
        actionReceipts: actMap,
      });
    }

    if (rootObj.retiredRecords !== undefined) {
      if (!Array.isArray(rootObj.retiredRecords)) {
        throw new SnapshotValidationError("Snapshot 'retiredRecords' must be an array when present");
      }
      for (const rawRet of rootObj.retiredRecords) {
        if (!rawRet || typeof rawRet !== "object" || Array.isArray(rawRet)) {
          throw new SnapshotValidationError("Invalid retired surface record entry");
        }
        const rr = rawRet as Record<string, unknown>;
        if (typeof rr.tupleKey !== "string" || engine.retiredRecords.has(rr.tupleKey)) {
          throw new SnapshotValidationError("Missing or duplicate retiredRecords tupleKey");
        }
        let parsedRetTuple: unknown;
        try {
          parsedRetTuple = JSON.parse(rr.tupleKey);
        } catch {
          throw new SnapshotValidationError(`Invalid retired tupleKey "${rr.tupleKey}"`);
        }
        if (
          !Array.isArray(parsedRetTuple) ||
          parsedRetTuple.length !== 3 ||
          typeof parsedRetTuple[0] !== "string" ||
          !parsedRetTuple[0] ||
          typeof parsedRetTuple[1] !== "string" ||
          !parsedRetTuple[1] ||
          !isExactSafeNonNegativeInt(parsedRetTuple[2]) ||
          parsedRetTuple[2] < 1 ||
          rr.surfaceGeneration !== parsedRetTuple[2] ||
          engine.retiredKeyOf(parsedRetTuple[0], parsedRetTuple[1], parsedRetTuple[2]) !== rr.tupleKey ||
          !isExactSafeNonNegativeInt(rr.stateSchemaVersion) ||
          rr.stateSchemaVersion < 1 ||
          !isExactSafeNonNegativeInt(rr.revision) ||
          (rr.updatedByActor !== null && typeof rr.updatedByActor !== "string") ||
          !rr.state ||
          typeof rr.state !== "object" ||
          Array.isArray(rr.state) ||
          !Array.isArray(rr.opResults) ||
          !Array.isArray(rr.actionReceipts)
        ) {
          throw new SnapshotValidationError("Malformed retired surface record fields");
        }
        const liveRec = engine.records.get(engine.keyOf(parsedRetTuple[0], parsedRetTuple[1]));
        if (!liveRec || liveRec.surfaceGeneration <= rr.surfaceGeneration) {
          throw new SnapshotValidationError(`Retired record "${rr.tupleKey}" must precede active surface generation`);
        }
        const cleanRetState = sanitizeAndCanonicalizeJson(rr.state);
        if (!cleanRetState.ok || cleanRetState.utf8Bytes > engine.maxStateBytes) {
          throw new SnapshotValidationError("Retired surface state failed validation or byte limit");
        }
        const retOpMap = new Map<string, CompactOpReceipt>();
        for (const pair of rr.opResults) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") {
            throw new SnapshotValidationError("Invalid opResults pair in retiredRecord");
          }
          const val = pair[1] as Record<string, unknown>;
          if (
            val.fingerprintVersion !== FINGERPRINT_VERSION_V1 ||
            typeof val.sha256 !== "string" ||
            !/^[0-9a-f]{64}$/.test(val.sha256) ||
            !isExactSafeNonNegativeInt(val.revision) ||
            val.revision > rr.revision ||
            typeof val.operationId !== "string" ||
            !val.operationId
          ) {
            throw new SnapshotValidationError("Invalid CompactOpReceipt in retiredRecord");
          }
          retOpMap.set(pair[0], {
            fingerprintVersion: FINGERPRINT_VERSION_V1,
            sha256: val.sha256,
            revision: val.revision,
            operationId: val.operationId,
          });
        }
        const retActMap = new Map<string, CompactActionReceipt>();
        for (const pair of rr.actionReceipts) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") {
            throw new SnapshotValidationError("Invalid actionReceipts pair in retiredRecord");
          }
          const val = pair[1] as Record<string, unknown>;
          if (
            val.fingerprintVersion !== FINGERPRINT_VERSION_V1 ||
            typeof val.sha256 !== "string" ||
            !/^[0-9a-f]{64}$/.test(val.sha256) ||
            typeof val.actionId !== "string" ||
            !val.actionId ||
            typeof val.requestId !== "string" ||
            !val.requestId ||
            !isExactSafeNonNegativeInt(val.committedStateRevision) ||
            val.committedStateRevision > rr.revision
          ) {
            throw new SnapshotValidationError("Invalid CompactActionReceipt in retiredRecord");
          }
          const m = /^act_(\d+)$/.exec(val.actionId);
          if (m) {
            maxObservedActionNum = Math.max(maxObservedActionNum, Number(m[1]));
          }
          retActMap.set(pair[0], {
            fingerprintVersion: FINGERPRINT_VERSION_V1,
            sha256: val.sha256,
            actionId: val.actionId,
            requestId: val.requestId,
            committedStateRevision: val.committedStateRevision,
          });
        }
        engine.retiredRecords.set(rr.tupleKey, {
          scopeId: parsedRetTuple[0],
          surfaceId: parsedRetTuple[1],
          surfaceGeneration: rr.surfaceGeneration,
          stateSchemaVersion: rr.stateSchemaVersion,
          revision: rr.revision,
          state: cleanRetState.value as JsonObject,
          updatedByActor: rr.updatedByActor as string | null,
          lastCause: null,
          recentSnapshots: [],
          opResults: retOpMap,
          actionReceipts: retActMap,
        });
      }
    }

    const seenOutboxActionIds = new Set<string>();
    for (const rawOut of rootObj.outbox) {
      if (!rawOut || typeof rawOut !== "object" || Array.isArray(rawOut)) {
        throw new SnapshotValidationError("Invalid outbox entry");
      }
      const o = rawOut as Record<string, unknown>;
      if (
        typeof o.actionId !== "string" ||
        !o.actionId ||
        seenOutboxActionIds.has(o.actionId) ||
        typeof o.requestId !== "string" ||
        !o.requestId ||
        typeof o.actorId !== "string" ||
        !o.actorId ||
        typeof o.action !== "string" ||
        !o.action ||
        RESERVED_PROTOTYPE_KEYS.has(o.action) ||
        !validateIdentityNumbers(o.identity) ||
        !isExactSafeNonNegativeInt(o.sourceRevision) ||
        !isExactSafeNonNegativeInt(o.committedStateRevision) ||
        !o.stateSnapshot ||
        typeof o.stateSnapshot !== "object" ||
        Array.isArray(o.stateSnapshot)
      ) {
        throw new SnapshotValidationError("Malformed or duplicate outbox record fields");
      }
      seenOutboxActionIds.add(o.actionId);
      const m = /^act_(\d+)$/.exec(o.actionId);
      if (m) {
        maxObservedActionNum = Math.max(maxObservedActionNum, Number(m[1]));
      }
      // Section F: enforce referential consistency between outbox and surface `actionReceipts`!
      const rec = engine.records.get(engine.keyOf(o.identity.scopeId, o.identity.surfaceId));
      if (!rec || rec.surfaceGeneration !== o.identity.surfaceGeneration || rec.revision < o.committedStateRevision) {
        throw new SnapshotValidationError(
          `Outbox entry "${o.actionId}" references missing or mismatched surface record`,
        );
      }
      const matchingReceipt = rec.actionReceipts.get(engine.actorRequestKey(o.actorId, o.requestId));
      if (
        !matchingReceipt ||
        matchingReceipt.actionId !== o.actionId ||
        matchingReceipt.committedStateRevision !== o.committedStateRevision
      ) {
        throw new SnapshotValidationError(
          `Outbox entry "${o.actionId}" lacks consistent idempotency receipt in surface record`,
        );
      }

      const cleanPay = sanitizeAndCanonicalizeJson(o.payload);
      const cleanSnap = sanitizeAndCanonicalizeJson(o.stateSnapshot);
      if (!cleanPay.ok || !cleanSnap.ok) {
        throw new SnapshotValidationError("Outbox payload or stateSnapshot failed JSON sanitization");
      }
      engine.outbox.push({
        actionId: o.actionId,
        requestId: o.requestId,
        actorId: o.actorId,
        identity: cloneIdentity(o.identity),
        sourceRevision: o.sourceRevision,
        action: o.action,
        payload: cleanPay.value,
        committedStateRevision: o.committedStateRevision,
        stateSnapshot: cleanSnap.value as JsonObject,
      });
    }

    if (rootObj.cancelledOutbox !== undefined) {
      if (!Array.isArray(rootObj.cancelledOutbox)) {
        throw new SnapshotValidationError("Snapshot 'cancelledOutbox' must be an array when present");
      }
      for (const rawCan of rootObj.cancelledOutbox) {
        if (!rawCan || typeof rawCan !== "object" || Array.isArray(rawCan)) {
          throw new SnapshotValidationError("Invalid cancelledOutbox entry");
        }
        const co = rawCan as Record<string, unknown>;
        if (
          typeof co.actionId !== "string" ||
          !co.actionId ||
          seenOutboxActionIds.has(co.actionId) ||
          typeof co.requestId !== "string" ||
          !co.requestId ||
          typeof co.actorId !== "string" ||
          !co.actorId ||
          typeof co.action !== "string" ||
          !co.action ||
          RESERVED_PROTOTYPE_KEYS.has(co.action) ||
          !validateIdentityNumbers(co.identity) ||
          !isExactSafeNonNegativeInt(co.sourceRevision) ||
          !isExactSafeNonNegativeInt(co.committedStateRevision) ||
          co.cancelledReason !== "surface_retired" ||
          !isExactSafeNonNegativeInt(co.retiredByGeneration) ||
          co.retiredByGeneration <= co.identity.surfaceGeneration ||
          !co.stateSnapshot ||
          typeof co.stateSnapshot !== "object" ||
          Array.isArray(co.stateSnapshot)
        ) {
          throw new SnapshotValidationError("Malformed cancelledOutbox record fields");
        }
        seenOutboxActionIds.add(co.actionId);
        const m = /^act_(\d+)$/.exec(co.actionId);
        if (m) {
          maxObservedActionNum = Math.max(maxObservedActionNum, Number(m[1]));
        }
        const retRec = engine.retiredRecords.get(
          engine.retiredKeyOf(co.identity.scopeId, co.identity.surfaceId, co.identity.surfaceGeneration),
        );
        if (!retRec || retRec.revision < co.committedStateRevision) {
          throw new SnapshotValidationError(`Cancelled outbox entry "${co.actionId}" lacks matching retired surface record`);
        }
        const matchingRetReceipt = retRec.actionReceipts.get(engine.actorRequestKey(co.actorId, co.requestId));
        if (
          !matchingRetReceipt ||
          matchingRetReceipt.actionId !== co.actionId ||
          matchingRetReceipt.committedStateRevision !== co.committedStateRevision
        ) {
          throw new SnapshotValidationError(`Cancelled outbox entry "${co.actionId}" lacks matching receipt in retiredRecord`);
        }
        const cleanPay = sanitizeAndCanonicalizeJson(co.payload);
        const cleanSnap = sanitizeAndCanonicalizeJson(co.stateSnapshot);
        if (!cleanPay.ok || !cleanSnap.ok) {
          throw new SnapshotValidationError("Cancelled outbox payload or stateSnapshot failed JSON sanitization");
        }
        engine.cancelledOutbox.push({
          actionId: co.actionId,
          requestId: co.requestId,
          actorId: co.actorId,
          identity: cloneIdentity(co.identity),
          sourceRevision: co.sourceRevision,
          action: co.action,
          payload: cleanPay.value,
          committedStateRevision: co.committedStateRevision,
          stateSnapshot: cleanSnap.value as JsonObject,
          cancelledReason: "surface_retired",
          retiredByGeneration: co.retiredByGeneration,
        });
      }
    }

    if (engine.actionSeq < maxObservedActionNum) {
      throw new SnapshotValidationError(
        `Snapshot actionSeq (${engine.actionSeq}) is behind observed actionId (${maxObservedActionNum})`,
      );
    }

    return engine;
  }

  private keyOf(scopeId: string, surfaceId: string): string {
    return JSON.stringify([scopeId, surfaceId]);
  }

  private retiredKeyOf(scopeId: string, surfaceId: string, generation: number): string {
    return JSON.stringify([scopeId, surfaceId, generation]);
  }

  private totalIdempotencyRecordsForSurface(scopeId: string, surfaceId: string, liveRecord?: StoredSurfaceRecord): number {
    let total = liveRecord ? liveRecord.opResults.size + liveRecord.actionReceipts.size : 0;
    for (const ret of this.retiredRecords.values()) {
      if (ret.scopeId === scopeId && ret.surfaceId === surfaceId) {
        total += ret.opResults.size + ret.actionReceipts.size;
      }
    }
    return total;
  }

  private actorRequestKey(actorId: string, id: string): string {
    return JSON.stringify([actorId, id]);
  }

  getOutbox(): readonly OutboxActionRecord[] {
    return this.outbox;
  }

  /** Returns explicit audit records for outbox actions cancelled when their surface generation was retired (v12 §20 C3). */
  getCancelledOutbox(): readonly CancelledOutboxActionRecord[] {
    return this.cancelledOutbox;
  }

  ackOutboxAction(actionId: string): boolean {
    const idx = this.outbox.findIndex((item) => item.actionId === actionId);
    if (idx < 0) return false;
    this.outbox.splice(idx, 1);
    return true;
  }

  /**
   * Re-authenticated status lookup for uncertain state/action recovery (v10 §19 E / K6).
   */
  getRequestStatus(actorId: string, identity: SurfaceIdentity, id: string): RequestStatusOutcome {
    if (!validateIdentityNumbers(identity) || typeof id !== "string" || !id) {
      return {
        kind: "denied",
        identity: FALLBACK_IDENTITY,
        id: typeof id === "string" ? id : "",
        code: "INVALID_JSON_VALUE",
        message: "Invalid SurfaceIdentity or request ID",
      };
    }
    const cleanId = cloneIdentity(identity);
    if (!this.authorizer.canRead(actorId, cleanId)) {
      return {
        kind: "denied",
        identity: cleanId,
        id,
        code: "FORBIDDEN",
        message: "Actor lacks read permission to query request status",
      };
    }
    const record = this.records.get(this.keyOf(cleanId.scopeId, cleanId.surfaceId));
    if (!record) {
      return {
        kind: "status",
        identity: cleanId,
        id,
        requestKind: null,
        status: "unknown",
        currentRevision: 0,
        currentState: {},
      };
    }
    if (record.surfaceGeneration !== cleanId.surfaceGeneration) {
      return {
        kind: "denied",
        identity: cleanId,
        id,
        code: "GENERATION_MISMATCH",
        message: `Surface generation ${cleanId.surfaceGeneration} does not match active generation ${record.surfaceGeneration}`,
      };
    }
    const lookupKey = this.actorRequestKey(actorId, id);
    const opStored = record.opResults.get(lookupKey);
    if (opStored) {
      return {
        kind: "status",
        identity: cleanId,
        id,
        requestKind: "state",
        status: "accepted",
        committedRevision: opStored.revision,
        currentRevision: record.revision,
        currentState: cloneJsonObject(record.state),
      };
    }
    const actStored = record.actionReceipts.get(lookupKey);
    if (actStored) {
      const stillInOutbox = this.outbox.some((o) => o.actionId === actStored.actionId);
      return {
        kind: "status",
        identity: cleanId,
        id,
        requestKind: "action",
        status: "accepted",
        actionId: actStored.actionId,
        deliveryStatus: stillInOutbox ? "pending" : "acknowledged",
        committedRevision: actStored.committedStateRevision,
        currentRevision: record.revision,
        currentState: cloneJsonObject(record.state),
      };
    }
    return {
      kind: "status",
      identity: cleanId,
      id,
      requestKind: null,
      status: "unknown",
      currentRevision: record.revision,
      currentState: cloneJsonObject(record.state),
    };
  }

  queryOperationReceipt(actorId: string, identity: SurfaceIdentity, operationId: string): ProposeStateOutcome | null {
    if (!validateIdentityNumbers(identity) || !this.authorizer.canRead(actorId, identity)) return null;
    const record = this.records.get(this.keyOf(identity.scopeId, identity.surfaceId));
    if (!record || record.surfaceGeneration !== identity.surfaceGeneration) return null;
    const stored = record.opResults.get(this.actorRequestKey(actorId, operationId));
    if (!stored) return null;
    const resolved = this.stateForOpReceipt(record, stored.revision);
    return {
      kind: "accepted",
      identity: cloneIdentity(identity),
      revision: resolved.stateRevision,
      state: resolved.state,
      operationId: stored.operationId,
      ...(resolved.exact ? {} : { committedRevision: stored.revision }),
    };
  }

  queryActionReceipt(actorId: string, identity: SurfaceIdentity, requestId: string): EmitActionOutcome | null {
    if (!validateIdentityNumbers(identity) || !this.authorizer.canRead(actorId, identity)) return null;
    const record = this.records.get(this.keyOf(identity.scopeId, identity.surfaceId));
    if (!record || record.surfaceGeneration !== identity.surfaceGeneration) return null;
    const stored = record.actionReceipts.get(this.actorRequestKey(actorId, requestId));
    if (!stored) return null;
    const resolved = this.stateForActionReceipt(record, actorId, stored);
    return {
      kind: "receipt",
      identity: cloneIdentity(identity),
      actionId: stored.actionId,
      requestId: stored.requestId,
      committedStateRevision: stored.committedStateRevision,
      state: resolved.state,
      status: "duplicate",
      ...(resolved.exact ? {} : { stateRevision: resolved.stateRevision }),
    };
  }

  retireSurface(
    scopeId: string,
    surfaceId: string,
    actorId = "system",
  ): { nextGeneration: number; cancelledActions: readonly CancelledOutboxActionRecord[] } {
    const key = this.keyOf(scopeId, surfaceId);
    const existing = this.records.get(key);
    const nextGeneration = (existing?.surfaceGeneration ?? 1) + 1;
    const cancelledNow: CancelledOutboxActionRecord[] = [];

    if (existing) {
      this.retiredRecords.set(this.retiredKeyOf(scopeId, surfaceId, existing.surfaceGeneration), existing);
    }
    for (let i = this.outbox.length - 1; i >= 0; i -= 1) {
      const entry = this.outbox[i]!;
      if (
        entry.identity.scopeId === scopeId &&
        entry.identity.surfaceId === surfaceId &&
        entry.identity.surfaceGeneration < nextGeneration
      ) {
        this.outbox.splice(i, 1);
        const cancelledEntry: CancelledOutboxActionRecord = {
          ...entry,
          cancelledReason: "surface_retired",
          retiredByGeneration: nextGeneration,
        };
        cancelledNow.unshift(cancelledEntry);
      }
    }
    this.cancelledOutbox.push(...cancelledNow);

    const cause: StateCommitCause = {
      actorId,
      operationId: `retire:${nextGeneration}`,
      baseRevision: existing?.revision ?? 0,
      source: "retire",
    };
    const nextRecord: StoredSurfaceRecord = {
      scopeId,
      surfaceId,
      surfaceGeneration: nextGeneration,
      stateSchemaVersion: existing?.stateSchemaVersion ?? 1,
      revision: 0,
      state: {},
      updatedByActor: null,
      lastCause: cause,
      recentSnapshots: [],
      opResults: new Map(),
      actionReceipts: new Map(),
    };
    this.records.set(key, nextRecord);
    this.emitChange(nextRecord, cause);
    return { nextGeneration, cancelledActions: cancelledNow };
  }

  private proposeStateInternal(
    actorId: string,
    input: ProposeStateInput,
    causeSource: "client" | "action" | "agent" | null,
    emitImmediately = true,
  ): ProposeStateOutcome {
    const rawIdentity = validateIdentityNumbers(input?.identity) ? cloneIdentity(input.identity) : FALLBACK_IDENTITY;
    const rawOpId = typeof input?.operationId === "string" ? input.operationId : "";

    if (
      !validateIdentityNumbers(input?.identity) ||
      !isExactSafeNonNegativeInt(input.sourceRevision) ||
      !isExactSafeNonNegativeInt(input.expectedRevision) ||
      !rawOpId ||
      rawOpId.length > 256 ||
      actorId.length > 256 ||
      rawIdentity.scopeId.length > 256 ||
      rawIdentity.surfaceId.length > 256 ||
      (input.clientSessionId !== undefined && (typeof input.clientSessionId !== "string" || input.clientSessionId.length > 256))
    ) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: rawOpId ? "INVALID_JSON_VALUE" : "MISSING_ID_GENERATOR",
        message: "Revision, generation, actorId, and operationId fields must be valid",
        operationId: rawOpId,
      };
    }

    // B4: Validate operations count, types, cycles, nesting depth (32), node count, and UTF-8 byte bound BEFORE fingerprinting!
    const checkedOps = validateAndCanonicalizeOperations(
      input.operations,
      this.maxOperationsPerCall,
      Math.max(this.maxStateBytes * 2, 4_096),
    );
    if (!checkedOps.ok) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: checkedOps.code,
        message: checkedOps.reason,
        operationId: rawOpId,
      };
    }

    if (!this.authorizer.canWrite(actorId, rawIdentity)) {
      return { kind: "denied", identity: rawIdentity, code: "FORBIDDEN", message: "Actor lacks write permission for surface", operationId: rawOpId };
    }

    const key = this.keyOf(rawIdentity.scopeId, rawIdentity.surfaceId);
    const existing = this.records.get(key);

    if (existing) {
      if (existing.surfaceGeneration !== rawIdentity.surfaceGeneration) {
        return {
          kind: "denied",
          identity: rawIdentity,
          code: "GENERATION_MISMATCH",
          message: `Surface generation ${rawIdentity.surfaceGeneration} does not match active generation ${existing.surfaceGeneration}`,
          operationId: rawOpId,
        };
      }
      if (existing.revision > 0 && existing.stateSchemaVersion !== rawIdentity.stateSchemaVersion) {
        return {
          kind: "denied",
          identity: rawIdentity,
          code: "SCHEMA_MISMATCH",
          message: "State schema version mismatch",
          operationId: rawOpId,
        };
      }
    }

    const actorOpKey = this.actorRequestKey(actorId, rawOpId);
    if (existing?.actionReceipts.has(actorOpKey)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: "REQUEST_ID_CONFLICT",
        message: `ID "${rawOpId}" was already used as an action requestId`,
        operationId: rawOpId,
      };
    }

    const opDigest = sha256HexSync(
      JSON.stringify([
        FINGERPRINT_VERSION_V1,
        actorId,
        rawIdentity.scopeId,
        rawIdentity.surfaceId,
        rawIdentity.surfaceGeneration,
        rawIdentity.stateSchemaVersion,
        input.sourceRevision,
        input.expectedRevision,
        checkedOps.canonical,
      ]),
    );

    const prior = existing?.opResults.get(actorOpKey);
    if (existing && prior) {
      if (prior.fingerprintVersion !== FINGERPRINT_VERSION_V1 || prior.sha256 !== opDigest) {
        return {
          kind: "denied",
          identity: rawIdentity,
          code: "REQUEST_ID_CONFLICT",
          message: `Operation ID "${rawOpId}" cannot be reused with a different request body`,
          operationId: rawOpId,
        };
      }
      const resolved = this.stateForOpReceipt(existing, prior.revision);
      return {
        kind: "accepted",
        identity: rawIdentity,
        revision: resolved.stateRevision,
        state: resolved.state,
        operationId: prior.operationId,
        ...(resolved.exact ? {} : { committedRevision: prior.revision }),
      };
    }

    // v27 §35: Enforce authoritative sourceRevision fence AFTER same-ID intent deduplication and BEFORE
    // creating any surface record or performing CAS/mutations.
    const sourceFence = this.verifySourceAuthority(rawIdentity, input.sourceRevision);
    if (!sourceFence.ok) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: sourceFence.code,
        message: sourceFence.message,
        operationId: rawOpId,
      };
    }

    // K4 + C3: NEVER silently evict idempotency records, and count retired generations so `retireSurface` cannot bypass quota!
    if (this.totalIdempotencyRecordsForSurface(rawIdentity.scopeId, rawIdentity.surfaceId, existing) >= this.maxIdempotencyRecordsPerSurface) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: "LIMIT_EXCEEDED",
        message: `Surface idempotency record limit (${this.maxIdempotencyRecordsPerSurface}) reached`,
        operationId: rawOpId,
      };
    }

    if (checkedOps.operations.some((o) => o.op === "init")) {
      if (input.expectedRevision !== 0 || checkedOps.operations.length !== 1) {
        return {
          kind: "denied",
          identity: rawIdentity,
          code: "INVALID_JSON_VALUE",
          message: "Operation 'init' requires expectedRevision === 0 and sole operation",
          operationId: rawOpId,
        };
      }
    }

    const currentRevision = existing?.revision ?? 0;
    const currentState: JsonObject = existing ? existing.state : {};
    if (currentRevision !== input.expectedRevision) {
      return {
        kind: "conflict",
        identity: rawIdentity,
        revision: currentRevision,
        state: cloneJsonObject(currentState),
        operationId: rawOpId,
      };
    }

    const applied = applyValidatedOperations(currentState, checkedOps.operations, currentRevision);
    if (!applied.ok) {
      return { kind: "denied", identity: rawIdentity, code: "INVALID_JSON_VALUE", message: applied.reason, operationId: rawOpId };
    }
    if (utf8ByteLength(JSON.stringify(applied.next)) > this.maxStateBytes) {
      return { kind: "denied", identity: rawIdentity, code: "PAYLOAD_TOO_LARGE", message: "State exceeds maximum UTF-8 byte budget", operationId: rawOpId };
    }

    let record = existing;
    if (!record) {
      record = {
        scopeId: rawIdentity.scopeId,
        surfaceId: rawIdentity.surfaceId,
        surfaceGeneration: rawIdentity.surfaceGeneration,
        stateSchemaVersion: rawIdentity.stateSchemaVersion,
        revision: 0,
        state: {},
        updatedByActor: null,
        lastCause: null,
        recentSnapshots: [],
        opResults: new Map(),
        actionReceipts: new Map(),
      };
      this.records.set(key, record);
    }

    const baseRevision = record.revision;
    record.revision += 1;
    record.stateSchemaVersion = rawIdentity.stateSchemaVersion;
    record.state = applied.next;
    record.updatedByActor = actorId;
    const cause: StateCommitCause = {
      actorId,
      ...(input.clientSessionId ? { clientSessionId: input.clientSessionId } : {}),
      operationId: rawOpId,
      baseRevision,
      ...(causeSource ? { source: causeSource } : {}),
    };
    record.lastCause = cause;
    this.pushRecentSnapshot(record, record.revision, record.state);
    record.opResults.set(actorOpKey, {
      fingerprintVersion: FINGERPRINT_VERSION_V1,
      sha256: opDigest,
      revision: record.revision,
      operationId: rawOpId,
    });

    if (causeSource !== null && emitImmediately) {
      this.emitChange(record, cause);
    }

    return {
      kind: "accepted",
      identity: rawIdentity,
      revision: record.revision,
      state: cloneJsonObject(record.state),
      operationId: rawOpId,
    };
  }

  proposeState(actorId: string, input: ProposeStateInput): ProposeStateOutcome {
    return this.proposeStateInternal(actorId, input, "client");
  }

  emitAction(actorId: string, input: EmitActionInput): EmitActionOutcome {
    const rawIdentity = validateIdentityNumbers(input?.identity) ? cloneIdentity(input.identity) : FALLBACK_IDENTITY;
    const rawReqId = typeof input?.requestId === "string" ? input.requestId : "";

    if (
      !validateIdentityNumbers(input?.identity) ||
      !isExactSafeNonNegativeInt(input.sourceRevision) ||
      !isExactSafeNonNegativeInt(input.expectedStateRevision) ||
      typeof input.action !== "string" ||
      !input.action ||
      input.action.length > 256 ||
      actorId.length > 256 ||
      rawIdentity.scopeId.length > 256 ||
      rawIdentity.surfaceId.length > 256 ||
      RESERVED_PROTOTYPE_KEYS.has(input.action) ||
      (input.clientSessionId !== undefined && (typeof input.clientSessionId !== "string" || input.clientSessionId.length > 256))
    ) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "INVALID_JSON_VALUE",
        message: "Invalid action envelope numbers or reserved action name",
      };
    }
    if (!rawReqId || rawReqId.length > 256) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: rawReqId ? "INVALID_JSON_VALUE" : "MISSING_ID_GENERATOR",
        message: "Action requestId must be a non-empty string <= 256 chars",
      };
    }
    if (this.allowedActions && !this.allowedActions.has(input.action)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "UNKNOWN_ACTION",
        message: `Action "${input.action}" is not declared in allowedActions`,
      };
    }

    const cleanPayload = sanitizeAndCanonicalizeJson(input.payload);
    if (!cleanPayload.ok) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: cleanPayload.code,
        message: `Action payload invalid: ${cleanPayload.reason}`,
      };
    }
    if (cleanPayload.utf8Bytes > this.maxActionPayloadBytes) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "PAYLOAD_TOO_LARGE",
        message: `Action payload (${cleanPayload.utf8Bytes} bytes) exceeds limit (${this.maxActionPayloadBytes} bytes)`,
      };
    }

    let checkedSave: { operationId: string; operations: StateOperation[]; canonical: string } | null = null;
    if (input.saveOperations !== undefined) {
      if (!input.saveOperations || typeof input.saveOperations !== "object" || Array.isArray(input.saveOperations)) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "INVALID_JSON_VALUE",
          message: "saveOperations must be an object",
        };
      }
      const saveOpId = input.saveOperations.operationId;
      if (typeof saveOpId !== "string" || !saveOpId || saveOpId.length > 256) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: saveOpId ? "INVALID_JSON_VALUE" : "MISSING_ID_GENERATOR",
          message: "saveOperations.operationId must be a non-empty string",
        };
      }
      if (saveOpId === rawReqId) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "REQUEST_ID_CONFLICT",
          message: "saveOperations.operationId must be distinct from action requestId",
        };
      }
      const validatedSaveOps = validateAndCanonicalizeOperations(
        input.saveOperations.operations,
        this.maxOperationsPerCall,
        Math.max(this.maxStateBytes * 2, 4_096),
      );
      if (!validatedSaveOps.ok) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: validatedSaveOps.code,
          message: validatedSaveOps.reason,
        };
      }
      checkedSave = {
        operationId: saveOpId,
        operations: validatedSaveOps.operations,
        canonical: validatedSaveOps.canonical,
      };
    }

    if (!this.authorizer.canEmitAction(actorId, rawIdentity, input.action)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "FORBIDDEN",
        message: `Actor lacks permission to emit action "${input.action}"`,
      };
    }
    if (checkedSave && !this.authorizer.canWrite(actorId, rawIdentity)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "FORBIDDEN",
        message: "Actor lacks write permission for surface",
      };
    }

    const key = this.keyOf(rawIdentity.scopeId, rawIdentity.surfaceId);
    const existing = this.records.get(key);

    if (existing) {
      if (existing.surfaceGeneration !== rawIdentity.surfaceGeneration) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "GENERATION_MISMATCH",
          message: "Surface generation mismatch",
        };
      }
      if (existing.revision > 0 && existing.stateSchemaVersion !== rawIdentity.stateSchemaVersion) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "SCHEMA_MISMATCH",
          message: "State schema version mismatch on emitAction",
        };
      }
    }

    const actorReqKey = this.actorRequestKey(actorId, rawReqId);
    if (existing?.opResults.has(actorReqKey)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "REQUEST_ID_CONFLICT",
        message: `ID "${rawReqId}" was already used as a state operationId`,
      };
    }

    const actionDigest = sha256HexSync(
      JSON.stringify([
        FINGERPRINT_VERSION_V1,
        actorId,
        rawIdentity.scopeId,
        rawIdentity.surfaceId,
        rawIdentity.surfaceGeneration,
        rawIdentity.stateSchemaVersion,
        input.sourceRevision,
        input.expectedStateRevision,
        input.action,
        cleanPayload.canonical,
        checkedSave ? [checkedSave.operationId, checkedSave.canonical] : null,
      ]),
    );

    const prior = existing?.actionReceipts.get(actorReqKey);
    if (existing && prior) {
      if (prior.fingerprintVersion !== FINGERPRINT_VERSION_V1 || prior.sha256 !== actionDigest) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "REQUEST_ID_CONFLICT",
          message: `Action requestId "${rawReqId}" cannot be reused with a different request body`,
        };
      }
      const resolved = this.stateForActionReceipt(existing, actorId, prior);
      return {
        kind: "receipt",
        identity: rawIdentity,
        actionId: prior.actionId,
        requestId: prior.requestId,
        committedStateRevision: prior.committedStateRevision,
        state: resolved.state,
        status: "duplicate",
        ...(resolved.exact ? {} : { stateRevision: resolved.stateRevision }),
      };
    }

    const saveActorOpKey = checkedSave ? this.actorRequestKey(actorId, checkedSave.operationId) : null;
    if (saveActorOpKey && existing && (existing.opResults.has(saveActorOpKey) || existing.actionReceipts.has(saveActorOpKey))) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "REQUEST_ID_CONFLICT",
        message: `saveOperations.operationId "${checkedSave!.operationId}" was already used`,
      };
    }

    // v27 §35: Enforce authoritative sourceRevision fence AFTER same-ID intent deduplication and BEFORE
    // creating any surface record, executing saveOperations, or appending outbox entries.
    const sourceFence = this.verifySourceAuthority(rawIdentity, input.sourceRevision);
    if (!sourceFence.ok) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: sourceFence.code,
        message: sourceFence.message,
      };
    }

    // Section D: Check outbox & idempotency capacity BEFORE mutating state via saveOperations!
    if (this.outbox.length >= this.maxOutboxEntries) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "PENDING_QUEUE_FULL",
        message: `Unacknowledged action outbox reached limit (${this.maxOutboxEntries})`,
      };
    }
    const neededSlots = checkedSave ? 2 : 1;
    if (
      this.totalIdempotencyRecordsForSurface(rawIdentity.scopeId, rawIdentity.surfaceId, existing) + neededSlots >
      this.maxIdempotencyRecordsPerSurface
    ) {
      return {
        kind: "denied",
        identity: rawIdentity,
        requestId: rawReqId,
        code: "LIMIT_EXCEEDED",
        message: `Surface idempotency record limit (${this.maxIdempotencyRecordsPerSurface}) reached`,
      };
    }

    const currentRevision = existing?.revision ?? 0;
    const currentState: JsonObject = existing ? existing.state : {};
    if (checkedSave && checkedSave.operations.some((o) => o.op === "init")) {
      if (input.expectedStateRevision !== 0 || checkedSave.operations.length !== 1) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "INVALID_JSON_VALUE",
          message: "Operation 'init' requires expectedRevision === 0 and sole operation",
        };
      }
    }

    if (currentRevision !== input.expectedStateRevision) {
      return {
        kind: "conflict",
        identity: rawIdentity,
        requestId: rawReqId,
        currentStateRevision: currentRevision,
        state: cloneJsonObject(currentState),
      };
    }

    let saveAppliedNext: JsonObject | null = null;
    if (checkedSave) {
      const applied = applyValidatedOperations(currentState, checkedSave.operations, currentRevision);
      if (!applied.ok) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "INVALID_JSON_VALUE",
          message: applied.reason,
        };
      }
      if (utf8ByteLength(JSON.stringify(applied.next)) > this.maxStateBytes) {
        return {
          kind: "denied",
          identity: rawIdentity,
          requestId: rawReqId,
          code: "PAYLOAD_TOO_LARGE",
          message: "State exceeds maximum UTF-8 byte budget",
        };
      }
      saveAppliedNext = applied.next;
    }

    let record = existing;
    if (!record) {
      record = {
        scopeId: rawIdentity.scopeId,
        surfaceId: rawIdentity.surfaceId,
        surfaceGeneration: rawIdentity.surfaceGeneration,
        stateSchemaVersion: rawIdentity.stateSchemaVersion,
        revision: 0,
        state: {},
        updatedByActor: null,
        lastCause: null,
        recentSnapshots: [],
        opResults: new Map(),
        actionReceipts: new Map(),
      };
      this.records.set(key, record);
    }

    if (checkedSave && saveAppliedNext && saveActorOpKey) {
      const saveOpDigest = sha256HexSync(
        JSON.stringify([
          FINGERPRINT_VERSION_V1,
          actorId,
          rawIdentity.scopeId,
          rawIdentity.surfaceId,
          rawIdentity.surfaceGeneration,
          rawIdentity.stateSchemaVersion,
          input.sourceRevision,
          input.expectedStateRevision,
          checkedSave.canonical,
        ]),
      );
      const baseRevision = record.revision;
      record.revision += 1;
      record.stateSchemaVersion = rawIdentity.stateSchemaVersion;
      record.state = saveAppliedNext;
      record.updatedByActor = actorId;
      const saveCause: StateCommitCause = {
        actorId,
        ...(input.clientSessionId ? { clientSessionId: input.clientSessionId } : {}),
        operationId: checkedSave.operationId,
        baseRevision,
        source: "action",
      };
      record.lastCause = saveCause;
      this.pushRecentSnapshot(record, record.revision, record.state);
      record.opResults.set(saveActorOpKey, {
        fingerprintVersion: FINGERPRINT_VERSION_V1,
        sha256: saveOpDigest,
        revision: record.revision,
        operationId: checkedSave.operationId,
      });
    }

    const actionId = `act_${++this.actionSeq}`;
    const snapshot = cloneJsonObject(record.state);
    this.outbox.push({
      actionId,
      requestId: rawReqId,
      actorId,
      identity: rawIdentity,
      sourceRevision: input.sourceRevision,
      action: input.action,
      payload: cleanPayload.value,
      committedStateRevision: record.revision,
      stateSnapshot: snapshot,
    });

    record.actionReceipts.set(actorReqKey, {
      fingerprintVersion: FINGERPRINT_VERSION_V1,
      sha256: actionDigest,
      actionId,
      requestId: rawReqId,
      committedStateRevision: record.revision,
    });

    // C2: Now that `state`, `opResults`, `outbox`, and `actionReceipts` are ALL atomically committed, emit the change event!
    if (checkedSave && record.lastCause) {
      this.emitChange(record, record.lastCause);
    }

    return {
      kind: "receipt",
      identity: rawIdentity,
      actionId,
      requestId: rawReqId,
      committedStateRevision: record.revision,
      state: snapshot,
      status: "queued",
    };
  }

  /**
   * Unpaged authoritative snapshot read within `maxStateBytes` for viewers / SSE initial & reconnect sync (v10 §19 G / K9).
   */
  readSnapshot(
    actorId: string,
    identity: SurfaceIdentity,
  ):
    | ViewerStateSnapshot
    | {
        readonly kind: "denied";
        readonly identity: SurfaceIdentity;
        readonly code: "FORBIDDEN" | "GENERATION_MISMATCH" | "INVALID_JSON_VALUE";
        readonly message: string;
      } {
    if (!validateIdentityNumbers(identity)) {
      return {
        kind: "denied",
        identity: FALLBACK_IDENTITY,
        code: "INVALID_JSON_VALUE",
        message: "Invalid SurfaceIdentity",
      };
    }
    const cleanId = cloneIdentity(identity);
    if (!this.authorizer.canRead(actorId, cleanId)) {
      return {
        kind: "denied",
        identity: cleanId,
        code: "FORBIDDEN",
        message: "Actor lacks read permission for surface",
      };
    }
    const record = this.records.get(this.keyOf(cleanId.scopeId, cleanId.surfaceId));
    if (!record) {
      return {
        kind: "snapshot",
        identity: cleanId,
        revision: 0,
        state: {},
        updatedByActor: null,
        lastCause: null,
      };
    }
    if (record.surfaceGeneration !== cleanId.surfaceGeneration) {
      return {
        kind: "denied",
        identity: cleanId,
        code: "GENERATION_MISMATCH",
        message: `Surface generation ${cleanId.surfaceGeneration} does not match active generation ${record.surfaceGeneration}`,
      };
    }
    return {
      kind: "snapshot",
      identity: {
        scopeId: cleanId.scopeId,
        surfaceId: cleanId.surfaceId,
        surfaceGeneration: record.surfaceGeneration,
        stateSchemaVersion: record.stateSchemaVersion,
      },
      revision: record.revision,
      state: cloneJsonObject(record.state),
      updatedByActor: record.updatedByActor,
      lastCause: record.lastCause ? cloneCause(record.lastCause) : null,
    };
  }

  /** Alias for `readSnapshot`. */
  readSurfaceSnapshot(
    viewerActorId: string,
    identity: SurfaceIdentity,
  ): ReturnType<AuthoritativeStateEngine["readSnapshot"]> {
    return this.readSnapshot(viewerActorId, identity);
  }

  /**
   * Bounded untrusted summary/paginated read for agents (v4 §6 & v10 §19 G):
   * - Never exceeds `maxBytes` even when a single entry is larger than `maxBytes` (lists it in `oversizedKeys` instead).
   * - Supports both plain key `cursor` and versioned `<revision>:<key>` cursor (`versionedNextCursor`), rejecting concurrent
   *   mid-pagination mutations with `STATE_CONFLICT`.
   */
  readStateForAgent(
    agentActorId: string,
    identity: SurfaceIdentity,
    options?: { cursor?: string | null; expectedRevision?: number; maxChars?: number; maxBytes?: number },
  ):
    | AgentStateReadResult
    | { kind: "denied"; code: "FORBIDDEN" | "GENERATION_MISMATCH" | "STATE_CONFLICT"; currentRevision?: number } {
    if (!this.authorizer.canRead(agentActorId, identity)) {
      return { kind: "denied", code: "FORBIDDEN" };
    }
    const record = this.records.get(this.keyOf(identity.scopeId, identity.surfaceId));
    if (!record) {
      if (options?.expectedRevision !== undefined && options.expectedRevision !== 0) {
        return { kind: "denied", code: "STATE_CONFLICT", currentRevision: 0 };
      }
      return {
        identity: cloneIdentity(identity),
        revision: 0,
        updatedByActor: null,
        untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
        entries: {},
        truncated: false,
        nextCursor: null,
        versionedNextCursor: null,
        oversizedKeys: [],
        totalKeys: 0,
      };
    }
    if (record.surfaceGeneration !== identity.surfaceGeneration) {
      return { kind: "denied", code: "GENERATION_MISMATCH" };
    }
    if (options?.expectedRevision !== undefined && options.expectedRevision !== record.revision) {
      return { kind: "denied", code: "STATE_CONFLICT", currentRevision: record.revision };
    }

    const keys = Object.keys(record.state).sort();
    let targetKey: string | null = options?.cursor ?? null;
    if (targetKey && !(targetKey in record.state)) {
      const m = /^(\d+):(.+)$/.exec(targetKey);
      if (m) {
        const cursorRev = Number(m[1]);
        if (cursorRev !== record.revision) {
          return { kind: "denied", code: "STATE_CONFLICT", currentRevision: record.revision };
        }
        targetKey = m[2]!;
      }
    }
    const startIdx = targetKey ? Math.max(0, keys.findIndex((k) => k >= targetKey!)) : 0;
    const effectiveStart = startIdx < 0 ? keys.length : startIdx;
    const budget = Math.max(16, options?.maxBytes ?? options?.maxChars ?? 2_000);
    const page: Record<string, JsonValue> = {};
    const oversizedKeys: OversizedAgentKeyRef[] = [];
    let used = 2;
    let nextCursor: string | null = null;

    for (let i = effectiveStart; i < keys.length; i += 1) {
      const k = keys[i]!;
      const v = record.state[k]!;
      const entryBytes = utf8ByteLength(JSON.stringify({ [k]: v }));
      if (Object.keys(page).length > 0 && used + entryBytes > budget) {
        nextCursor = k;
        break;
      }
      if (entryBytes > budget) {
        // Single entry exceeds the entire `maxBytes` budget: NEVER stuff it into `entries`!
        oversizedKeys.push({ key: k, utf8Bytes: entryBytes, revision: record.revision });
        continue;
      }
      page[k] = cloneJsonObject({ w: v }).w!;
      used += entryBytes;
    }

    return {
      identity: cloneIdentity(identity),
      revision: record.revision,
      updatedByActor: record.updatedByActor,
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      entries: page,
      truncated: nextCursor !== null || oversizedKeys.length > 0,
      nextCursor,
      versionedNextCursor: nextCursor !== null ? `${record.revision}:${nextCursor}` : null,
      oversizedKeys,
      totalKeys: keys.length,
    };
  }

  /**
   * Bounded UTF-8 continuation reader for a single oversized key at `expectedRevision` (v10 §19 G).
   */
  readAgentStateValueChunk(
    agentActorId: string,
    identity: SurfaceIdentity,
    params: { key: string; expectedRevision: number; byteOffset?: number; maxBytes?: number },
  ):
    | AgentValueChunkResult
    | {
        readonly kind: "denied";
        readonly code: "FORBIDDEN" | "GENERATION_MISMATCH" | "STATE_CONFLICT" | "INVALID_JSON_VALUE";
        readonly currentRevision?: number;
        readonly message: string;
      } {
    if (!validateIdentityNumbers(identity) || typeof params.key !== "string" || !params.key || !isExactSafeNonNegativeInt(params.expectedRevision)) {
      return { kind: "denied", code: "INVALID_JSON_VALUE", message: "Invalid identity, key, or expectedRevision" };
    }
    if (!this.authorizer.canRead(agentActorId, identity)) {
      return { kind: "denied", code: "FORBIDDEN", message: "Agent lacks read permission for surface" };
    }
    const record = this.records.get(this.keyOf(identity.scopeId, identity.surfaceId));
    const currentRevision = record?.revision ?? 0;
    if (record && record.surfaceGeneration !== identity.surfaceGeneration) {
      return { kind: "denied", code: "GENERATION_MISMATCH", message: "Surface generation mismatch" };
    }
    if (currentRevision !== params.expectedRevision) {
      return {
        kind: "denied",
        code: "STATE_CONFLICT",
        currentRevision,
        message: `Surface revision changed (${params.expectedRevision} -> ${currentRevision})`,
      };
    }
    if (!record || !(params.key in record.state)) {
      return { kind: "denied", code: "INVALID_JSON_VALUE", message: `Key "${params.key}" not found at revision ${currentRevision}` };
    }
    const serialized = JSON.stringify(record.state[params.key]);
    const bytes = encodeUtf8Bytes(serialized);
    const offset = params.byteOffset ?? 0;
    if (!isExactSafeNonNegativeInt(offset)) {
      return { kind: "denied", code: "INVALID_JSON_VALUE", message: "byteOffset must be a safe non-negative integer" };
    }
    const maxChunkBytes = Math.max(16, Math.min(params.maxBytes ?? 2_000, this.maxStateBytes));
    const sliced = decodeUtf8SafeSlice(bytes, offset, maxChunkBytes);
    return {
      kind: "chunk",
      identity: cloneIdentity(identity),
      revision: record.revision,
      key: params.key,
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      utf8TotalBytes: bytes.length,
      byteOffset: Math.min(offset, bytes.length),
      nextByteOffset: sliced.nextOffset,
      utf8Chunk: sliced.chunk,
    };
  }

  agentPatchState(
    agentActorId: string,
    params: {
      identity: SurfaceIdentity;
      sourceRevision: number;
      expectedRevision: number;
      operationId: string;
      updates: JsonObject;
    },
  ): ProposeStateOutcome {
    const rawIdentity = validateIdentityNumbers(params?.identity) ? cloneIdentity(params.identity) : FALLBACK_IDENTITY;
    if (!params.updates || typeof params.updates !== "object" || Array.isArray(params.updates)) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: "INVALID_JSON_VALUE",
        message: "agentPatchState updates must be a plain object",
        operationId: params.operationId || "",
      };
    }
    const checkedUpdates = sanitizeAndCanonicalizeJson(params.updates);
    if (!checkedUpdates.ok) {
      return {
        kind: "denied",
        identity: rawIdentity,
        code: checkedUpdates.code,
        message: `Invalid agentPatchState updates: ${checkedUpdates.reason}`,
        operationId: params.operationId || "",
      };
    }
    const cleanObj = checkedUpdates.value as JsonObject;
    const operations: StateOperation[] = Object.entries(cleanObj).map(([key, value]) => ({
      op: "set",
      key,
      value,
    }));
    return this.proposeStateInternal(
      agentActorId,
      {
        identity: rawIdentity,
        sourceRevision: params.sourceRevision,
        expectedRevision: params.expectedRevision,
        operationId: params.operationId,
        operations,
      },
      "agent",
    );
  }
}

export function createSessionCoordinator(
  session: ClientStateSession,
  options?: SessionCoordinatorOptions,
): StateCoordinator {
  return session.asStateCoordinator(options);
}

// ---- Explicit Legacy V1 -> V2 Engine Snapshot Migration (stateless, zero I/O) ----

export type EngineSnapshotFormatClassification = "v2" | "legacy-v1" | "invalid";

export type LegacyEngineMigrationResult =
  | { readonly ok: true; readonly snapshot: string }
  | { readonly ok: false; readonly reason: string };

export type LegacySnapshotMigrationResult =
  | { readonly ok: true; readonly snapshotJson: string }
  | { readonly ok: false; readonly error: string };

const LEGACY_V1_ROOT_KEYS = new Set(["actionSeq", "outbox", "records"]);
const LEGACY_V1_RECORD_KEYS = new Set([
  "tupleKey",
  "surfaceGeneration",
  "stateSchemaVersion",
  "revision",
  "state",
  "updatedByActor",
  "opResults",
  "actionReceipts",
]);
const LEGACY_V1_STORED_ENTRY_KEYS = new Set(["fingerprint", "outcome"]);
const LEGACY_V1_OP_FINGERPRINT_KEYS = new Set(["actorId", "identity", "sourceRevision", "expectedRevision", "operations"]);
const LEGACY_V1_ACTION_FINGERPRINT_KEYS = new Set([
  "actorId",
  "identity",
  "sourceRevision",
  "action",
  "expectedStateRevision",
  "payload",
  "saveOperations",
]);
const LEGACY_V1_OUTBOX_KEYS = new Set([
  "actionId",
  "requestId",
  "actorId",
  "identity",
  "sourceRevision",
  "action",
  "payload",
  "committedStateRevision",
  "stateSnapshot",
]);

function hasExactKeys(obj: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.size) return false;
  for (const key of keys) {
    if (RESERVED_PROTOTYPE_KEYS.has(key) || !expected.has(key)) return false;
  }
  return true;
}

function isSafePlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== null && proto !== Object.prototype) return false;
  for (const key of Object.keys(val)) {
    if (RESERVED_PROTOTYPE_KEYS.has(key)) return false;
  }
  return true;
}

export function isValidSnapshotStateObject(val: unknown): val is JsonObject {
  if (!isSafePlainObject(val)) return false;
  for (const key of Object.keys(val)) {
    if (val[key] === undefined) return false;
  }
  const checked = sanitizeAndCanonicalizeJson(val);
  return checked.ok && isSafePlainObject(checked.value);
}

const PERMISSIVE_SNAPSHOT_VALIDATOR: HostAuthorizer = {
  canRead: () => true,
  canWrite: () => true,
  canEmitAction: () => true,
};

/**
 * Classifies a serialized engine snapshot root without performing permissive fallback:
 * - `"v2"`: declares `snapshotFormat === "sprout-engine-snapshot/v2"` and `version === 2`
 * - `"legacy-v1"`: BOTH `snapshotFormat` and `version` are absent AND root matches the exact pre-v2 shape `{ actionSeq, outbox, records }`
 * - `"invalid"`: malformed JSON, oversized, corrupted/partial V2, mixed format, or unknown version
 */
export function detectEngineSnapshotFormat(
  snapshotJson: string,
  options?: { readonly maxSnapshotBytes?: number },
): EngineSnapshotFormatClassification {
  if (typeof snapshotJson !== "string" || snapshotJson.length === 0) return "invalid";
  const maxSnapBytes = options?.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  if (utf8ByteLength(snapshotJson) > maxSnapBytes) return "invalid";
  let raw: unknown;
  try {
    raw = JSON.parse(snapshotJson);
  } catch {
    return "invalid";
  }
  if (!isSafePlainObject(raw)) return "invalid";
  const hasFormat = Object.prototype.hasOwnProperty.call(raw, "snapshotFormat");
  const hasVersion = Object.prototype.hasOwnProperty.call(raw, "version");
  if (hasFormat || hasVersion) {
    if (raw.snapshotFormat === SNAPSHOT_FORMAT_V2 && raw.version === 2) return "v2";
    return "invalid";
  }
  if (!hasExactKeys(raw, LEGACY_V1_ROOT_KEYS)) return "invalid";
  if (!isExactSafeNonNegativeInt(raw.actionSeq) || !Array.isArray(raw.outbox) || !Array.isArray(raw.records)) {
    return "invalid";
  }
  return "legacy-v1";
}

/**
 * Explicitly migrates a pre-V2 `AuthoritativeStateEngine` snapshot JSON string into `sprout-engine-snapshot/v2`
 * while preserving `AuthoritativeStateEngine.fromSnapshot` strictness:
 * - Refuses V2, corrupted V2, or mixed/unknown version envelopes (both `snapshotFormat` and `version` must be absent).
 * - Parses each legacy JSON `fingerprint`, re-validates and canonicalizes operations/payloads under V2 rules,
 *   cross-checks `(actorId, id, identity, generation, schema, committed revisions, state)` against stored outcomes,
 *   and computes canonical V2 `sha256` digests so idempotent replays return identical results and mutated intents conflict.
 * - Preserves `actionSeq`, all idempotency records, verified historical `recentSnapshots`, and unacknowledged `outbox` entries,
 *   enforcing full referential consistency between `outbox` and `actionReceipts` and validating the final output via `fromSnapshot`.
 */
export function migrateLegacyV1SnapshotToV2(
  snapshotJson: string,
  options?: AuthoritativeEngineOptions,
): LegacySnapshotMigrationResult {
  const maxSnapBytes = options?.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  if (typeof snapshotJson !== "string" || snapshotJson.length === 0) {
    return { ok: false, error: "Legacy snapshot JSON must be a non-empty string" };
  }
  if (utf8ByteLength(snapshotJson) > maxSnapBytes) {
    return { ok: false, error: `Legacy snapshot exceeds maximum UTF-8 byte limit (${maxSnapBytes})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(snapshotJson);
  } catch (err) {
    return { ok: false, error: `Malformed legacy snapshot JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isSafePlainObject(raw)) {
    return { ok: false, error: "Legacy snapshot root must be a plain JSON object without reserved keys" };
  }
  if (
    Object.prototype.hasOwnProperty.call(raw, "snapshotFormat") ||
    Object.prototype.hasOwnProperty.call(raw, "version")
  ) {
    return {
      ok: false,
      error: `Snapshot declares snapshotFormat="${String(raw.snapshotFormat)}" / version="${String(raw.version)}" and cannot be migrated as legacy V1`,
    };
  }
  if (!hasExactKeys(raw, LEGACY_V1_ROOT_KEYS)) {
    return { ok: false, error: "Legacy V1 snapshot root must contain only { actionSeq, outbox, records }" };
  }
  if (!isExactSafeNonNegativeInt(raw.actionSeq)) {
    return { ok: false, error: "Legacy snapshot 'actionSeq' must be a safe non-negative integer" };
  }
  if (!Array.isArray(raw.outbox) || !Array.isArray(raw.records)) {
    return { ok: false, error: "Legacy snapshot 'outbox' and 'records' must be arrays" };
  }

  const maxStateBytes = options?.maxStateBytes ?? options?.maxStateChars ?? DEFAULT_MAX_STATE_BYTES;
  const maxActionPayloadBytes = options?.maxActionPayloadBytes ?? DEFAULT_MAX_ACTION_PAYLOAD_BYTES;
  const maxOperationsPerCall = options?.maxOperationsPerCall ?? DEFAULT_MAX_OPERATIONS_PER_CALL;
  const maxIdempotencyPerSurface = options?.maxIdempotencyRecordsPerSurface ?? DEFAULT_MAX_IDEMPOTENCY_RECORDS_PER_SURFACE;
  const maxOutboxEntries = options?.maxOutboxEntries ?? DEFAULT_MAX_OUTBOX_ENTRIES;
  const maxRecentSnapshots = options?.maxRecentSnapshots ?? DEFAULT_RECENT_SNAPSHOT_RING;
  const maxRecentSnapshotBytes = options?.maxRecentSnapshotBytes ?? DEFAULT_RECENT_SNAPSHOT_RING_BYTES;

  if (raw.outbox.length > maxOutboxEntries) {
    return { ok: false, error: `Legacy outbox length (${raw.outbox.length}) exceeds limit (${maxOutboxEntries})` };
  }

  const seenTupleKeys = new Set<string>();
  const seenActionIds = new Set<string>();
  let maxObservedActionNum = 0;

  interface VerifiedActionMeta {
    readonly tupleKey: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly actionId: string;
    readonly identity: SurfaceIdentity;
    readonly sourceRevision: number;
    readonly action: string;
    readonly payloadCanonical: string;
    readonly committedStateRevision: number;
    readonly stateCanonical: string;
  }
  const verifiedActionsByTupleAndActorReq = new Map<string, VerifiedActionMeta>();
  const migratedRecords: SerializedSurfaceRecordV2[] = [];

  for (const rawRec of raw.records) {
    if (!isSafePlainObject(rawRec) || !hasExactKeys(rawRec, LEGACY_V1_RECORD_KEYS)) {
      return { ok: false, error: "Legacy surface record has invalid or unexpected fields" };
    }
    if (typeof rawRec.tupleKey !== "string" || seenTupleKeys.has(rawRec.tupleKey)) {
      return { ok: false, error: `Missing or duplicate surface tupleKey "${String(rawRec.tupleKey)}"` };
    }
    let parsedTuple: unknown;
    try {
      parsedTuple = JSON.parse(rawRec.tupleKey);
    } catch {
      return { ok: false, error: `Malformed surface tupleKey "${rawRec.tupleKey}"` };
    }
    if (
      !Array.isArray(parsedTuple) ||
      parsedTuple.length !== 2 ||
      typeof parsedTuple[0] !== "string" ||
      !parsedTuple[0] ||
      parsedTuple[0].length > 256 ||
      typeof parsedTuple[1] !== "string" ||
      !parsedTuple[1] ||
      parsedTuple[1].length > 256 ||
      JSON.stringify([parsedTuple[0], parsedTuple[1]]) !== rawRec.tupleKey
    ) {
      return { ok: false, error: `Non-canonical or out-of-bounds surface tupleKey "${rawRec.tupleKey}"` };
    }
    const [scopeId, surfaceId] = parsedTuple as [string, string];
    seenTupleKeys.add(rawRec.tupleKey);

    if (
      !isExactSafeNonNegativeInt(rawRec.surfaceGeneration) ||
      rawRec.surfaceGeneration < 1 ||
      !isExactSafeNonNegativeInt(rawRec.stateSchemaVersion) ||
      rawRec.stateSchemaVersion < 1 ||
      !isExactSafeNonNegativeInt(rawRec.revision) ||
      (rawRec.updatedByActor !== null &&
        (typeof rawRec.updatedByActor !== "string" ||
          rawRec.updatedByActor.length === 0 ||
          rawRec.updatedByActor.length > 256)) ||
      !isSafePlainObject(rawRec.state) ||
      !Array.isArray(rawRec.opResults) ||
      !Array.isArray(rawRec.actionReceipts)
    ) {
      return { ok: false, error: `Malformed fields in surface record "${rawRec.tupleKey}"` };
    }

    const cleanRecordState = sanitizeAndCanonicalizeJson(rawRec.state);
    if (!cleanRecordState.ok || cleanRecordState.utf8Bytes > maxStateBytes) {
      return { ok: false, error: `Surface state in "${rawRec.tupleKey}" failed validation or byte limit` };
    }
    if (rawRec.revision === 0 && rawRec.updatedByActor !== null) {
      return { ok: false, error: `Surface "${rawRec.tupleKey}" at revision 0 cannot have non-null updatedByActor` };
    }

    const historicalByRev = new Map<number, { state: JsonObject; canonical: string; utf8Bytes: number }>();
    historicalByRev.set(rawRec.revision, {
      state: cleanRecordState.value as JsonObject,
      canonical: cleanRecordState.canonical,
      utf8Bytes: cleanRecordState.utf8Bytes,
    });

    const migratedOps = new Map<string, CompactOpReceipt>();
    const verifiedOpsByActorOpKey = new Map<
      string,
      {
        readonly identity: SurfaceIdentity;
        readonly sourceRevision: number;
        readonly expectedRevision: number;
        readonly canonicalOps: string;
        readonly sha256: string;
        readonly committedRevision: number;
      }
    >();
    let highestCommitCause: { revision: number; cause: StateCommitCause } | null = null;

    for (const pair of rawRec.opResults) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !isSafePlainObject(pair[1])) {
        return { ok: false, error: `Invalid opResults entry in "${rawRec.tupleKey}"` };
      }
      const [actorOpKey, storedOp] = pair;
      if (migratedOps.has(actorOpKey)) {
        return { ok: false, error: `Duplicate opResults key "${actorOpKey}" in "${rawRec.tupleKey}"` };
      }
      if (!hasExactKeys(storedOp, LEGACY_V1_STORED_ENTRY_KEYS) || typeof storedOp.fingerprint !== "string" || !isSafePlainObject(storedOp.outcome)) {
        return { ok: false, error: `Malformed opResults value for "${actorOpKey}" in "${rawRec.tupleKey}"` };
      }
      let parsedActorOp: unknown;
      try {
        parsedActorOp = JSON.parse(actorOpKey);
      } catch {
        return { ok: false, error: `Invalid actorOpKey "${actorOpKey}" in "${rawRec.tupleKey}"` };
      }
      if (
        !Array.isArray(parsedActorOp) ||
        parsedActorOp.length !== 2 ||
        typeof parsedActorOp[0] !== "string" ||
        !parsedActorOp[0] ||
        parsedActorOp[0].length > 256 ||
        typeof parsedActorOp[1] !== "string" ||
        !parsedActorOp[1] ||
        parsedActorOp[1].length > 256 ||
        JSON.stringify([parsedActorOp[0], parsedActorOp[1]]) !== actorOpKey
      ) {
        return { ok: false, error: `Non-canonical actorOpKey "${actorOpKey}" in "${rawRec.tupleKey}"` };
      }
      const [actorId, operationId] = parsedActorOp as [string, string];

      let fpRaw: unknown;
      try {
        fpRaw = JSON.parse(storedOp.fingerprint);
      } catch {
        return { ok: false, error: `Malformed opResults fingerprint JSON for "${actorOpKey}"` };
      }
      if (!isSafePlainObject(fpRaw) || !hasExactKeys(fpRaw, LEGACY_V1_OP_FINGERPRINT_KEYS)) {
        return { ok: false, error: `Unexpected opResults fingerprint shape for "${actorOpKey}"` };
      }
      if (
        fpRaw.actorId !== actorId ||
        !validateIdentityNumbers(fpRaw.identity) ||
        fpRaw.identity.scopeId !== scopeId ||
        fpRaw.identity.surfaceId !== surfaceId
      ) {
        return { ok: false, error: `opResults fingerprint identity/actor mismatch for "${actorOpKey}"` };
      }
      if (fpRaw.identity.surfaceGeneration !== rawRec.surfaceGeneration) {
        return {
          ok: false,
          error: `opResults "${actorOpKey}" has surfaceGeneration ${fpRaw.identity.surfaceGeneration} != active ${rawRec.surfaceGeneration} (cannot represent without retired generation history)`,
        };
      }
      if (fpRaw.identity.stateSchemaVersion !== rawRec.stateSchemaVersion) {
        return {
          ok: false,
          error: `opResults "${actorOpKey}" has stateSchemaVersion ${fpRaw.identity.stateSchemaVersion} != record ${rawRec.stateSchemaVersion}`,
        };
      }
      if (!isExactSafeNonNegativeInt(fpRaw.sourceRevision) || !isExactSafeNonNegativeInt(fpRaw.expectedRevision)) {
        return { ok: false, error: `Invalid revision numbers in opResults fingerprint for "${actorOpKey}"` };
      }

      const checkedOps = validateAndCanonicalizeOperations(
        fpRaw.operations,
        maxOperationsPerCall,
        Math.max(maxStateBytes * 2, 4_096),
      );
      if (!checkedOps.ok) {
        return { ok: false, error: `Invalid operations in opResults "${actorOpKey}": ${checkedOps.reason}` };
      }
      if (checkedOps.operations.some((op) => op.op === "init")) {
        if (fpRaw.expectedRevision !== 0 || checkedOps.operations.length !== 1) {
          return { ok: false, error: `Invalid 'init' precondition in opResults "${actorOpKey}"` };
        }
      }

      const outcome = storedOp.outcome;
      if (
        outcome.kind !== "accepted" ||
        outcome.operationId !== operationId ||
        !isExactSafeNonNegativeInt(outcome.revision) ||
        outcome.revision !== fpRaw.expectedRevision + 1 ||
        outcome.revision < 1 ||
        outcome.revision > rawRec.revision ||
        !isSafePlainObject(outcome.state)
      ) {
        return { ok: false, error: `Inconsistent opResults outcome for "${actorOpKey}"` };
      }
      if (outcome.identity !== undefined) {
        if (
          !validateIdentityNumbers(outcome.identity) ||
          outcome.identity.scopeId !== scopeId ||
          outcome.identity.surfaceId !== surfaceId ||
          outcome.identity.surfaceGeneration !== rawRec.surfaceGeneration ||
          outcome.identity.stateSchemaVersion !== rawRec.stateSchemaVersion
        ) {
          return { ok: false, error: `Mismatched outcome.identity in opResults "${actorOpKey}"` };
        }
      }
      const cleanOutState = sanitizeAndCanonicalizeJson(outcome.state);
      if (!cleanOutState.ok || cleanOutState.utf8Bytes > maxStateBytes) {
        return { ok: false, error: `Invalid outcome.state in opResults "${actorOpKey}"` };
      }

      const existingAtRev = historicalByRev.get(outcome.revision);
      if (existingAtRev && existingAtRev.canonical !== cleanOutState.canonical) {
        return {
          ok: false,
          error: `Conflicting state snapshots at revision ${outcome.revision} in "${rawRec.tupleKey}"`,
        };
      }
      historicalByRev.set(outcome.revision, {
        state: cleanOutState.value as JsonObject,
        canonical: cleanOutState.canonical,
        utf8Bytes: cleanOutState.utf8Bytes,
      });

      const opDigest = sha256HexSync(
        JSON.stringify([
          FINGERPRINT_VERSION_V1,
          actorId,
          scopeId,
          surfaceId,
          fpRaw.identity.surfaceGeneration,
          fpRaw.identity.stateSchemaVersion,
          fpRaw.sourceRevision,
          fpRaw.expectedRevision,
          checkedOps.canonical,
        ]),
      );
      migratedOps.set(actorOpKey, {
        fingerprintVersion: FINGERPRINT_VERSION_V1,
        sha256: opDigest,
        revision: outcome.revision,
        operationId,
      });
      verifiedOpsByActorOpKey.set(actorOpKey, {
        identity: {
          scopeId,
          surfaceId,
          surfaceGeneration: fpRaw.identity.surfaceGeneration,
          stateSchemaVersion: fpRaw.identity.stateSchemaVersion,
        },
        sourceRevision: fpRaw.sourceRevision,
        expectedRevision: fpRaw.expectedRevision,
        canonicalOps: checkedOps.canonical,
        sha256: opDigest,
        committedRevision: outcome.revision,
      });

      if (!highestCommitCause || outcome.revision > highestCommitCause.revision) {
        highestCommitCause = {
          revision: outcome.revision,
          cause: {
            actorId,
            operationId,
            baseRevision: fpRaw.expectedRevision,
          },
        };
      }
    }

    // Cross-check sequential state transitions wherever baseRevision state is also present
    for (const pair of rawRec.opResults) {
      const [actorOpKey, storedOp] = pair as [string, { fingerprint: string; outcome: { revision: number } }];
      const fp = JSON.parse(storedOp.fingerprint) as { expectedRevision: number; operations: unknown };
      const baseSnap = fp.expectedRevision === 0 ? { state: {} as JsonObject } : historicalByRev.get(fp.expectedRevision);
      const targetSnap = historicalByRev.get(storedOp.outcome.revision);
      if (baseSnap && targetSnap) {
        const checkedOps = validateAndCanonicalizeOperations(
          fp.operations,
          maxOperationsPerCall,
          Math.max(maxStateBytes * 2, 4_096),
        );
        if (checkedOps.ok) {
          const applied = applyValidatedOperations(baseSnap.state, checkedOps.operations, fp.expectedRevision);
          if (!applied.ok || !canonicalJsonEquals(applied.next, targetSnap.state)) {
            return {
              ok: false,
              error: `State transition mismatch for opResults "${actorOpKey}" (${fp.expectedRevision} -> ${storedOp.outcome.revision})`,
            };
          }
        }
      }
    }

    const migratedActions = new Map<string, CompactActionReceipt>();
    for (const pair of rawRec.actionReceipts) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !isSafePlainObject(pair[1])) {
        return { ok: false, error: `Invalid actionReceipts entry in "${rawRec.tupleKey}"` };
      }
      const [actorReqKey, storedAct] = pair;
      if (migratedActions.has(actorReqKey)) {
        return { ok: false, error: `Duplicate actionReceipts key "${actorReqKey}" in "${rawRec.tupleKey}"` };
      }
      if (migratedOps.has(actorReqKey)) {
        return { ok: false, error: `ID collision between opResults and actionReceipts for "${actorReqKey}"` };
      }
      if (!hasExactKeys(storedAct, LEGACY_V1_STORED_ENTRY_KEYS) || typeof storedAct.fingerprint !== "string" || !isSafePlainObject(storedAct.outcome)) {
        return { ok: false, error: `Malformed actionReceipts value for "${actorReqKey}" in "${rawRec.tupleKey}"` };
      }
      let parsedActorReq: unknown;
      try {
        parsedActorReq = JSON.parse(actorReqKey);
      } catch {
        return { ok: false, error: `Invalid actorReqKey "${actorReqKey}" in "${rawRec.tupleKey}"` };
      }
      if (
        !Array.isArray(parsedActorReq) ||
        parsedActorReq.length !== 2 ||
        typeof parsedActorReq[0] !== "string" ||
        !parsedActorReq[0] ||
        parsedActorReq[0].length > 256 ||
        typeof parsedActorReq[1] !== "string" ||
        !parsedActorReq[1] ||
        parsedActorReq[1].length > 256 ||
        JSON.stringify([parsedActorReq[0], parsedActorReq[1]]) !== actorReqKey
      ) {
        return { ok: false, error: `Non-canonical actorReqKey "${actorReqKey}" in "${rawRec.tupleKey}"` };
      }
      const [actorId, requestId] = parsedActorReq as [string, string];

      let fpRaw: unknown;
      try {
        fpRaw = JSON.parse(storedAct.fingerprint);
      } catch {
        return { ok: false, error: `Malformed actionReceipts fingerprint JSON for "${actorReqKey}"` };
      }
      if (!isSafePlainObject(fpRaw) || !hasExactKeys(fpRaw, LEGACY_V1_ACTION_FINGERPRINT_KEYS)) {
        return { ok: false, error: `Unexpected actionReceipts fingerprint shape for "${actorReqKey}"` };
      }
      if (
        fpRaw.actorId !== actorId ||
        !validateIdentityNumbers(fpRaw.identity) ||
        fpRaw.identity.scopeId !== scopeId ||
        fpRaw.identity.surfaceId !== surfaceId
      ) {
        return { ok: false, error: `actionReceipts fingerprint identity/actor mismatch for "${actorReqKey}"` };
      }
      if (fpRaw.identity.surfaceGeneration !== rawRec.surfaceGeneration) {
        return {
          ok: false,
          error: `actionReceipts "${actorReqKey}" has surfaceGeneration ${fpRaw.identity.surfaceGeneration} != active ${rawRec.surfaceGeneration}`,
        };
      }
      if (fpRaw.identity.stateSchemaVersion !== rawRec.stateSchemaVersion) {
        return {
          ok: false,
          error: `actionReceipts "${actorReqKey}" has stateSchemaVersion ${fpRaw.identity.stateSchemaVersion} != record ${rawRec.stateSchemaVersion}`,
        };
      }
      if (
        !isExactSafeNonNegativeInt(fpRaw.sourceRevision) ||
        !isExactSafeNonNegativeInt(fpRaw.expectedStateRevision) ||
        typeof fpRaw.action !== "string" ||
        !fpRaw.action ||
        fpRaw.action.length > 256 ||
        RESERVED_PROTOTYPE_KEYS.has(fpRaw.action)
      ) {
        return { ok: false, error: `Invalid action envelope in actionReceipts "${actorReqKey}"` };
      }

      const cleanPayload = sanitizeAndCanonicalizeJson(fpRaw.payload);
      if (!cleanPayload.ok || cleanPayload.utf8Bytes > maxActionPayloadBytes) {
        return { ok: false, error: `Invalid or oversized payload in actionReceipts "${actorReqKey}"` };
      }

      let checkedSave: { operationId: string; canonical: string } | null = null;
      if (fpRaw.saveOperations !== null && fpRaw.saveOperations !== undefined) {
        if (!isSafePlainObject(fpRaw.saveOperations)) {
          return { ok: false, error: `Invalid saveOperations in actionReceipts "${actorReqKey}"` };
        }
        const saveOpId = fpRaw.saveOperations.operationId;
        if (typeof saveOpId !== "string" || !saveOpId || saveOpId.length > 256 || saveOpId === requestId) {
          return { ok: false, error: `Invalid or conflicting saveOperations.operationId in "${actorReqKey}"` };
        }
        const validatedSaveOps = validateAndCanonicalizeOperations(
          fpRaw.saveOperations.operations,
          maxOperationsPerCall,
          Math.max(maxStateBytes * 2, 4_096),
        );
        if (!validatedSaveOps.ok) {
          return { ok: false, error: `Invalid saveOperations in "${actorReqKey}": ${validatedSaveOps.reason}` };
        }
        const saveActorOpKey = JSON.stringify([actorId, saveOpId]);
        const matchingSaveOp = migratedOps.get(saveActorOpKey);
        const verifiedSaveOp = verifiedOpsByActorOpKey.get(saveActorOpKey);
        const expectedSaveOpDigest = sha256HexSync(
          JSON.stringify([
            FINGERPRINT_VERSION_V1,
            actorId,
            scopeId,
            surfaceId,
            fpRaw.identity.surfaceGeneration,
            fpRaw.identity.stateSchemaVersion,
            fpRaw.sourceRevision,
            fpRaw.expectedStateRevision,
            validatedSaveOps.canonical,
          ]),
        );
        if (
          !matchingSaveOp ||
          !verifiedSaveOp ||
          matchingSaveOp.revision !== fpRaw.expectedStateRevision + 1 ||
          verifiedSaveOp.committedRevision !== fpRaw.expectedStateRevision + 1 ||
          verifiedSaveOp.identity.scopeId !== fpRaw.identity.scopeId ||
          verifiedSaveOp.identity.surfaceId !== fpRaw.identity.surfaceId ||
          verifiedSaveOp.identity.surfaceGeneration !== fpRaw.identity.surfaceGeneration ||
          verifiedSaveOp.identity.stateSchemaVersion !== fpRaw.identity.stateSchemaVersion ||
          verifiedSaveOp.sourceRevision !== fpRaw.sourceRevision ||
          verifiedSaveOp.expectedRevision !== fpRaw.expectedStateRevision ||
          verifiedSaveOp.canonicalOps !== validatedSaveOps.canonical ||
          verifiedSaveOp.sha256 !== expectedSaveOpDigest ||
          matchingSaveOp.sha256 !== expectedSaveOpDigest
        ) {
          return {
            ok: false,
            error: `actionReceipts "${actorReqKey}" saveOperations "${saveOpId}" does not match opResults fingerprint/commit`,
          };
        }
        checkedSave = { operationId: saveOpId, canonical: validatedSaveOps.canonical };
      }

      const outcome = storedAct.outcome;
      const expectedCommittedRev = checkedSave ? fpRaw.expectedStateRevision + 1 : fpRaw.expectedStateRevision;
      if (
        outcome.kind !== "receipt" ||
        outcome.requestId !== requestId ||
        typeof outcome.actionId !== "string" ||
        !outcome.actionId ||
        seenActionIds.has(outcome.actionId) ||
        !isExactSafeNonNegativeInt(outcome.committedStateRevision) ||
        outcome.committedStateRevision !== expectedCommittedRev ||
        outcome.committedStateRevision > rawRec.revision ||
        !isSafePlainObject(outcome.state)
      ) {
        return { ok: false, error: `Inconsistent actionReceipts outcome for "${actorReqKey}"` };
      }
      seenActionIds.add(outcome.actionId);
      const actNumMatch = /^act_(\d+)$/.exec(outcome.actionId);
      if (actNumMatch) {
        maxObservedActionNum = Math.max(maxObservedActionNum, Number(actNumMatch[1]));
      }

      const cleanActState = sanitizeAndCanonicalizeJson(outcome.state);
      if (!cleanActState.ok || cleanActState.utf8Bytes > maxStateBytes) {
        return { ok: false, error: `Invalid outcome.state in actionReceipts "${actorReqKey}"` };
      }
      const existingAtCommit = historicalByRev.get(outcome.committedStateRevision);
      if (existingAtCommit && existingAtCommit.canonical !== cleanActState.canonical) {
        return {
          ok: false,
          error: `Conflicting action outcome state at revision ${outcome.committedStateRevision} in "${rawRec.tupleKey}"`,
        };
      }
      if (outcome.committedStateRevision > 0 && !existingAtCommit) {
        historicalByRev.set(outcome.committedStateRevision, {
          state: cleanActState.value as JsonObject,
          canonical: cleanActState.canonical,
          utf8Bytes: cleanActState.utf8Bytes,
        });
      }

      const actionDigest = sha256HexSync(
        JSON.stringify([
          FINGERPRINT_VERSION_V1,
          actorId,
          scopeId,
          surfaceId,
          fpRaw.identity.surfaceGeneration,
          fpRaw.identity.stateSchemaVersion,
          fpRaw.sourceRevision,
          fpRaw.expectedStateRevision,
          fpRaw.action,
          cleanPayload.canonical,
          checkedSave ? [checkedSave.operationId, checkedSave.canonical] : null,
        ]),
      );

      migratedActions.set(actorReqKey, {
        fingerprintVersion: FINGERPRINT_VERSION_V1,
        sha256: actionDigest,
        actionId: outcome.actionId,
        requestId,
        committedStateRevision: outcome.committedStateRevision,
      });

      verifiedActionsByTupleAndActorReq.set(`${rawRec.tupleKey}::${actorReqKey}`, {
        tupleKey: rawRec.tupleKey,
        actorId,
        requestId,
        actionId: outcome.actionId,
        identity: cloneIdentity(fpRaw.identity),
        sourceRevision: fpRaw.sourceRevision,
        action: fpRaw.action,
        payloadCanonical: cleanPayload.canonical,
        committedStateRevision: outcome.committedStateRevision,
        stateCanonical: cleanActState.canonical,
      });
    }

    if (migratedOps.size + migratedActions.size > maxIdempotencyPerSurface) {
      return {
        ok: false,
        error: `Surface "${rawRec.tupleKey}" idempotency entries (${migratedOps.size + migratedActions.size}) exceed limit (${maxIdempotencyPerSurface})`,
      };
    }

    const sortedHistory = Array.from(historicalByRev.entries())
      .filter(([rev]) => rev > 0)
      .sort(([a], [b]) => a - b);
    const recentSnapshots: RecentRevisionSnapshot[] = [];
    for (const [rev, snap] of sortedHistory.slice(-maxRecentSnapshots)) {
      if (snap.utf8Bytes <= maxRecentSnapshotBytes) {
        recentSnapshots.push({ revision: rev, state: snap.state, utf8Bytes: snap.utf8Bytes });
      }
    }
    let ringBytes = recentSnapshots.reduce((acc, item) => acc + (item.utf8Bytes ?? 0), 0);
    while (recentSnapshots.length > 0 && ringBytes > maxRecentSnapshotBytes) {
      const dropped = recentSnapshots.shift()!;
      ringBytes -= dropped.utf8Bytes ?? 0;
    }

    const inferredLastCause: StateCommitCause | null =
      highestCommitCause &&
      highestCommitCause.revision === rawRec.revision &&
      (rawRec.updatedByActor === null || highestCommitCause.cause.actorId === rawRec.updatedByActor)
        ? highestCommitCause.cause
        : null;

    migratedRecords.push({
      tupleKey: rawRec.tupleKey,
      surfaceGeneration: rawRec.surfaceGeneration,
      stateSchemaVersion: rawRec.stateSchemaVersion,
      revision: rawRec.revision,
      state: cleanRecordState.value as JsonObject,
      updatedByActor: rawRec.updatedByActor as string | null,
      lastCause: inferredLastCause,
      recentSnapshots: recentSnapshots.map(({ revision, state }) => ({ revision, state })),
      opResults: Array.from(migratedOps.entries()),
      actionReceipts: Array.from(migratedActions.entries()),
    });
  }

  const migratedOutbox: OutboxActionRecord[] = [];
  const seenOutboxActionIds = new Set<string>();
  for (const rawOut of raw.outbox) {
    if (!isSafePlainObject(rawOut) || !hasExactKeys(rawOut, LEGACY_V1_OUTBOX_KEYS)) {
      return { ok: false, error: "Legacy outbox entry has invalid or unexpected fields" };
    }
    if (
      typeof rawOut.actionId !== "string" ||
      !rawOut.actionId ||
      seenOutboxActionIds.has(rawOut.actionId) ||
      typeof rawOut.requestId !== "string" ||
      !rawOut.requestId ||
      typeof rawOut.actorId !== "string" ||
      !rawOut.actorId ||
      typeof rawOut.action !== "string" ||
      !rawOut.action ||
      RESERVED_PROTOTYPE_KEYS.has(rawOut.action) ||
      !validateIdentityNumbers(rawOut.identity) ||
      !isExactSafeNonNegativeInt(rawOut.sourceRevision) ||
      !isExactSafeNonNegativeInt(rawOut.committedStateRevision) ||
      !isSafePlainObject(rawOut.stateSnapshot)
    ) {
      return { ok: false, error: "Malformed or duplicate legacy outbox entry" };
    }
    seenOutboxActionIds.add(rawOut.actionId);

    const tupleKey = JSON.stringify([rawOut.identity.scopeId, rawOut.identity.surfaceId]);
    const actorReqKey = JSON.stringify([rawOut.actorId, rawOut.requestId]);
    const matchingReceipt = verifiedActionsByTupleAndActorReq.get(`${tupleKey}::${actorReqKey}`);
    if (!matchingReceipt) {
      return {
        ok: false,
        error: `Legacy outbox entry "${rawOut.actionId}" lacks matching surface actionReceipt`,
      };
    }
    const cleanOutPayload = sanitizeAndCanonicalizeJson(rawOut.payload);
    const cleanOutSnap = sanitizeAndCanonicalizeJson(rawOut.stateSnapshot);
    if (!cleanOutPayload.ok || !cleanOutSnap.ok) {
      return { ok: false, error: `Legacy outbox entry "${rawOut.actionId}" payload/stateSnapshot invalid` };
    }
    if (
      matchingReceipt.actionId !== rawOut.actionId ||
      matchingReceipt.identity.surfaceGeneration !== rawOut.identity.surfaceGeneration ||
      matchingReceipt.identity.stateSchemaVersion !== rawOut.identity.stateSchemaVersion ||
      matchingReceipt.sourceRevision !== rawOut.sourceRevision ||
      matchingReceipt.action !== rawOut.action ||
      matchingReceipt.payloadCanonical !== cleanOutPayload.canonical ||
      matchingReceipt.committedStateRevision !== rawOut.committedStateRevision ||
      matchingReceipt.stateCanonical !== cleanOutSnap.canonical
    ) {
      return {
        ok: false,
        error: `Legacy outbox entry "${rawOut.actionId}" disagrees with stored actionReceipt`,
      };
    }

    migratedOutbox.push({
      actionId: rawOut.actionId,
      requestId: rawOut.requestId,
      actorId: rawOut.actorId,
      identity: cloneIdentity(rawOut.identity),
      sourceRevision: rawOut.sourceRevision,
      action: rawOut.action,
      payload: cleanOutPayload.value,
      committedStateRevision: rawOut.committedStateRevision,
      stateSnapshot: cleanOutSnap.value as JsonObject,
    });
  }

  if (raw.actionSeq < maxObservedActionNum) {
    return {
      ok: false,
      error: `Legacy snapshot actionSeq (${raw.actionSeq}) is behind observed actionId (${maxObservedActionNum})`,
    };
  }

  const v2Snap: SerializedEngineSnapshotV2 = {
    snapshotFormat: SNAPSHOT_FORMAT_V2,
    version: 2,
    actionSeq: raw.actionSeq,
    outbox: migratedOutbox,
    records: migratedRecords,
  };
  const v2Json = JSON.stringify(v2Snap);
  try {
    AuthoritativeStateEngine.fromSnapshot(PERMISSIVE_SNAPSHOT_VALIDATOR, v2Json, options);
  } catch (err) {
    return {
      ok: false,
      error: `Migrated V2 snapshot failed verification: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, snapshotJson: v2Json };
}

/**
 * Canonical host-facing stateless migration entry point (`v27 §33`):
 * converts a pre-V2 `AuthoritativeStateEngine` JSON string into `sprout-engine-snapshot/v2`
 * without performing any I/O or guessing `SourceAuthority` state, returning `{ ok: true, snapshot }`
 * or `{ ok: false, reason }` without throwing on malformed input.
 */
export function migrateLegacyEngineSnapshot(
  legacyEngineText: string,
  options?: AuthoritativeEngineOptions,
): LegacyEngineMigrationResult {
  const res = migrateLegacyV1SnapshotToV2(legacyEngineText, options);
  return res.ok ? { ok: true, snapshot: res.snapshotJson } : { ok: false, reason: res.error };
}
