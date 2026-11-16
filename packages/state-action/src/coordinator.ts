import type {
  AgentStateReadResult,
  EmitActionInput,
  EmitActionOutcome,
  HostAuthorizer,
  JsonObject,
  JsonValue,
  OutboxActionRecord,
  ProposeStateInput,
  ProposeStateOutcome,
  StateOperation,
  SurfaceDiagnostic,
  SurfaceDiagnosticPhase,
  SurfaceIdentity,
  UserActivationToken,
} from "./types";

const DEFAULT_MAX_STATE_BYTES = 65_536;
const DEFAULT_MAX_ACTION_PAYLOAD_BYTES = 16_384;
const DEFAULT_MAX_OPERATIONS_PER_CALL = 64;
const MAX_JSON_DEPTH = 32;
const DEFAULT_MAX_PENDING_OPS = 32;
const DEFAULT_MAX_ORPHANED_OPS = 64;
const DEFAULT_ACTIVATION_TTL_MS = 5_000;
const MAX_DIAGNOSTIC_CODE_POINTS = 300;
const RESERVED_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let MODULE_SESSION_SEQ = 0;

function generateSessionInstanceId(): string {
  const maybeCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (maybeCrypto && typeof maybeCrypto.randomUUID === "function") {
    return maybeCrypto.randomUUID();
  }
  const randA = Math.floor(Math.random() * 0x1_0000_0000).toString(36);
  const randB = Math.floor(Math.random() * 0x1_0000_0000).toString(36);
  return `sess_${Date.now().toString(36)}_${(++MODULE_SESSION_SEQ).toString(36)}_${randA}${randB}`;
}

const ISSUED_TOKENS = new WeakSet<UserActivationToken>();
const CONSUMED_TOKENS = new WeakSet<UserActivationToken>();

/** Pure ES2022 UTF-8 byte counter (no DOM/Node globals required). */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function sliceCodePoints(text: string, maxCodePoints: number): string {
  const cps = Array.from(text);
  return cps.length <= maxCodePoints ? text : cps.slice(0, maxCodePoints).join("");
}

function isExactSafeNonNegativeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function hasReservedOrDeepKey(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (!value || typeof value !== "object") return false;
  if (depth > MAX_JSON_DEPTH || seen.has(value)) return true;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some((entry) => hasReservedOrDeepKey(entry, depth + 1, seen));
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (RESERVED_PROTOTYPE_KEYS.has(key)) return true;
      if (hasReservedOrDeepKey((value as Record<string, unknown>)[key], depth + 1, seen)) return true;
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function makeDiagnostic(
  code: SurfaceDiagnostic["code"],
  phase: SurfaceDiagnosticPhase,
  message: string,
  surfaceId: string,
): SurfaceDiagnostic {
  return {
    code,
    phase,
    origin: "host",
    message: sliceCodePoints(message, MAX_DIAGNOSTIC_CODE_POINTS),
    surfaceId,
  };
}

/**
 * Trusted host renderer helper: mints an unforgeable single-use UserActivationToken when a real
 * pointer/keyboard gesture occurs on `identity` (`scopeId`, `surfaceId`, `surfaceGeneration`) at
 * `(sourceRevision, runtimeEpoch, frameRevision)` (v6 §15 Item 4 & Cody 0bfc12c0).
 */
export function mintUserActivationToken(params: {
  identity?: SurfaceIdentity;
  scopeId?: string;
  surfaceId?: string;
  surfaceGeneration?: number;
  sessionInstanceId?: string;
  sourceRevision?: number;
  runtimeEpoch: number;
  frameRevision: number;
  allowedAction?: string;
  nowMs?: number;
}): UserActivationToken {
  const scopeId = params.identity?.scopeId ?? params.scopeId ?? "";
  const surfaceId = params.identity?.surfaceId ?? params.surfaceId ?? "";
  const surfaceGeneration = params.identity?.surfaceGeneration ?? params.surfaceGeneration ?? 0;
  const sessionInstanceId = params.sessionInstanceId ?? "";
  const sourceRevision = params.sourceRevision ?? 1;

  if (!scopeId || !surfaceId || !sessionInstanceId || !isExactSafeNonNegativeInt(surfaceGeneration) || surfaceGeneration < 1) {
    throw new RangeError(
      "mintUserActivationToken requires complete SurfaceIdentity (scopeId, surfaceId, surfaceGeneration >= 1) and sessionInstanceId",
    );
  }
  if (
    !isExactSafeNonNegativeInt(sourceRevision) ||
    !isExactSafeNonNegativeInt(params.runtimeEpoch) ||
    !isExactSafeNonNegativeInt(params.frameRevision)
  ) {
    throw new RangeError("sourceRevision, runtimeEpoch, and frameRevision must be exact non-negative safe integers");
  }
  const issuedAtMs = params.nowMs ?? Date.now();
  if (typeof issuedAtMs !== "number" || !Number.isFinite(issuedAtMs)) {
    throw new RangeError("issuedAtMs must be a finite number");
  }
  const token = Object.freeze({
    scopeId,
    surfaceId,
    surfaceGeneration,
    sessionInstanceId,
    sourceRevision,
    runtimeEpoch: params.runtimeEpoch,
    frameRevision: params.frameRevision,
    allowedAction: params.allowedAction,
    issuedAtMs,
  }) as UserActivationToken;
  ISSUED_TOKENS.add(token);
  return token;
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
  if (!token || typeof token !== "object" || !ISSUED_TOKENS.has(token as UserActivationToken)) {
    return { ok: false, code: "USER_ACTIVATION_REQUIRED", message: "Action requires an authentic host user gesture" };
  }
  const t = token as UserActivationToken;
  if (CONSUMED_TOKENS.has(t)) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token has already been consumed and cannot be replayed" };
  }
  if (t.scopeId !== expected.identity.scopeId || t.surfaceId !== expected.identity.surfaceId) {
    return { ok: false, code: "STALE_ACTIVATION_TOKEN", message: "Gesture token belongs to a different scope or surface" };
  }
  if (t.surfaceGeneration !== expected.identity.surfaceGeneration) {
    return { ok: false, code: "GENERATION_MISMATCH", message: "Gesture token belongs to a retired surface generation" };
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

function cloneJsonObject(value: JsonObject): JsonObject {
  const serialized = JSON.stringify(value);
  return JSON.parse(serialized) as JsonObject;
}

function sanitizeJsonValue(value: unknown): { ok: true; value: JsonValue; utf8Bytes: number } | { ok: false } {
  try {
    if (hasReservedOrDeepKey(value)) return { ok: false };
    const normalized = value === undefined ? null : value;
    const text = JSON.stringify(normalized, (k, v) => {
      if (k && RESERVED_PROTOTYPE_KEYS.has(k)) {
        throw new TypeError("Reserved prototype key");
      }
      if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
        throw new TypeError("Non-JSON value");
      }
      if (typeof v === "number" && !Number.isFinite(v)) {
        throw new TypeError("Non-finite number");
      }
      return v as unknown;
    });
    if (typeof text !== "string") return { ok: false };
    const parsed = JSON.parse(text, (k, v: unknown) => {
      if (k && RESERVED_PROTOTYPE_KEYS.has(k)) {
        throw new TypeError("Reserved prototype key");
      }
      return v;
    }) as JsonValue;
    return { ok: true, value: parsed, utf8Bytes: utf8ByteLength(text) };
  } catch {
    return { ok: false };
  }
}

function applyOperations(
  base: JsonObject,
  ops: readonly StateOperation[],
  options?: { currentRevision?: number; maxOps?: number },
): { ok: true; next: JsonObject } | { ok: false; reason: string } {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, reason: "State operations list must be a non-empty array" };
  }
  const maxOps = options?.maxOps ?? DEFAULT_MAX_OPERATIONS_PER_CALL;
  if (ops.length > maxOps) {
    return { ok: false, reason: `State operations count (${ops.length}) exceeds limit (${maxOps})` };
  }
  const draft: Record<string, JsonValue> = Object.assign(Object.create(null) as Record<string, JsonValue>, base);
  for (const rawOp of ops) {
    if (!rawOp || typeof rawOp !== "object") {
      return { ok: false, reason: "Malformed state operation entry" };
    }
    if (rawOp.op === "init") {
      // R7: `init` is strictly create-if-absent at revision 0 and cannot be mixed with other operations or applied to initialized state!
      if ((options?.currentRevision ?? 0) !== 0 || ops.length !== 1) {
        return { ok: false, reason: "Operation 'init' is only valid as sole create-if-absent operation at revision 0" };
      }
      if (!rawOp.initialState || typeof rawOp.initialState !== "object" || Array.isArray(rawOp.initialState)) {
        return { ok: false, reason: "Operation 'init' requires an initialState object" };
      }
      if (hasReservedOrDeepKey(rawOp.initialState)) {
        return { ok: false, reason: "Reserved or overly deep key in initialState" };
      }
      for (const [k, v] of Object.entries(rawOp.initialState)) {
        if (!k || RESERVED_PROTOTYPE_KEYS.has(k)) {
          return { ok: false, reason: `Disallowed state key "${k}"` };
        }
        const clean = sanitizeJsonValue(v);
        if (!clean.ok) return { ok: false, reason: `Invalid JSON in init key "${k}"` };
        draft[k] = clean.value;
      }
    } else if (rawOp.op === "set") {
      if (typeof rawOp.key !== "string" || !rawOp.key || RESERVED_PROTOTYPE_KEYS.has(rawOp.key)) {
        return { ok: false, reason: `Disallowed shared state key "${String((rawOp as { key?: unknown }).key ?? "")}"` };
      }
      const clean = sanitizeJsonValue(rawOp.value);
      if (!clean.ok) return { ok: false, reason: `Invalid JSON for key "${rawOp.key}"` };
      draft[rawOp.key] = clean.value;
    } else {
      return { ok: false, reason: `Unknown state operation kind "${String((rawOp as { op?: unknown }).op ?? "")}"` };
    }
  }
  return { ok: true, next: JSON.parse(JSON.stringify(draft)) as JsonObject };
}

function validateIdentityNumbers(identity: SurfaceIdentity): boolean {
  return (
    Boolean(identity.scopeId) &&
    Boolean(identity.surfaceId) &&
    isExactSafeNonNegativeInt(identity.surfaceGeneration) &&
    identity.surfaceGeneration >= 1 &&
    isExactSafeNonNegativeInt(identity.stateSchemaVersion) &&
    identity.stateSchemaVersion >= 1
  );
}

export interface PendingOverlayEntry {
  readonly operationId: string;
  readonly baseRevision: number;
  readonly operations: readonly StateOperation[];
}

export interface ClientStateSessionOptions {
  readonly identity: SurfaceIdentity | null;
  readonly duplicateSurfaceId?: boolean;
  readonly maxPendingOperations?: number;
  /** UTF-8 byte budget for serialized shared state (default 65,536 bytes, v5 §14 Decision 15). */
  readonly maxStateChars?: number;
  readonly maxStateBytes?: number;
  /**
   * Non-repeatable per-mount session instance ID (v6 §15 Item 5).
   * Prevents `<surfaceId>/<n>` request/operation ID collisions across reloads/remounts.
   */
  readonly sessionInstanceId?: string;
  /** Optional host-supplied cross-mount non-colliding ID generator (v6 §15 Item 5). */
  readonly idGenerator?: (kind: "init" | "op" | "req", seq: number) => string;
  /** Whether a persistent authoritative host store is connected (default true; false = local-only, v6 §15 Item 5). */
  readonly persistentHostAvailable?: boolean;
}

/**
 * Client-side state/action coordinator owned by a `Surface` session (v6 §4, §6, §14, §15):
 * - Blocks all external state writes and action emissions until `markSourceFinished()` succeeds.
 * - Generates non-colliding `sessionInstanceId + monotonic seq` IDs across reloads/remounts (never `surfaceId/n`).
 * - Restricts each surface to at most ONE outbound state write in flight while holding bounded local pending overlays:
 *   - `accepted` matching the exact head dependency chain advances baseline, keeps valid queued overlays, and promotes the next outbound write.
 *   - Concurrent authoritative snapshots (`applyAuthoritativePush`) NEVER auto-apply stale queued `next` values; they discard overlays into `getDiscardedDrafts()`, emit `STATE_CONFLICT`, and track orphaned in-flight IDs so late receipts converge monotonically without resurrecting old overlays.
 */
export class ClientStateSession {
  private readonly identity: SurfaceIdentity | null;
  private readonly duplicateId: boolean;
  private readonly maxPending: number;
  private readonly maxStateBytes: number;
  readonly sessionInstanceId: string;
  private readonly idGenerator: ((kind: "init" | "op" | "req", seq: number) => string) | null;
  private readonly persistentHostAvailable: boolean;
  private sourceFinished = false;
  private sourceRevision = 1;
  private runtimeEpoch = 1;
  private frameRevision = 0;
  private confirmedRevision = 0;
  private hasServerSnapshot = false;
  private confirmedState: JsonObject = {};
  private inFlight: PendingOverlayEntry | null = null;
  private queued: PendingOverlayEntry[] = [];
  private readonly orphanedInFlightIds = new Map<string, number>();
  private discardedDrafts: PendingOverlayEntry[] = [];
  private opCounter = 0;
  private reqCounter = 0;
  private readonly diagnostics: SurfaceDiagnostic[] = [];

  constructor(options: ClientStateSessionOptions) {
    this.identity = options.identity;
    this.duplicateId = options.duplicateSurfaceId ?? false;
    this.maxPending = options.maxPendingOperations ?? DEFAULT_MAX_PENDING_OPS;
    this.maxStateBytes = options.maxStateBytes ?? options.maxStateChars ?? DEFAULT_MAX_STATE_BYTES;
    this.sessionInstanceId = options.sessionInstanceId && options.sessionInstanceId.length > 0
      ? options.sessionInstanceId
      : generateSessionInstanceId();
    this.idGenerator = options.idGenerator ?? null;
    this.persistentHostAvailable = options.persistentHostAvailable ?? true;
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
    }
  }

  private mintId(kind: "init" | "op" | "save" | "req"): string {
    const seq = kind === "req" ? ++this.reqCounter : ++this.opCounter;
    if (this.idGenerator) {
      const custom = this.idGenerator(kind === "save" ? "op" : kind, seq);
      if (!custom) {
        throw new Error("Host idGenerator returned an empty ID");
      }
      return kind === "save" ? `${custom}:save` : custom;
    }
    return `${this.sessionInstanceId}:${kind}:${seq}`;
  }

  /** Mints a single-use gesture token bound to this exact session instance, surface identity, and committed frame. */
  mintActivationToken(params?: { allowedAction?: string; nowMs?: number }): UserActivationToken {
    if (!this.identity) {
      throw new RangeError("Cannot mint gesture token on a session without SurfaceIdentity");
    }
    return mintUserActivationToken({
      identity: this.identity,
      sessionInstanceId: this.sessionInstanceId,
      sourceRevision: this.sourceRevision,
      runtimeEpoch: this.runtimeEpoch,
      frameRevision: this.frameRevision,
      allowedAction: params?.allowedAction,
      nowMs: params?.nowMs,
    });
  }

  nextRequestId(): string {
    return this.mintId("req");
  }

  get canUseExternalCapabilities(): boolean {
    return (
      this.persistentHostAvailable &&
      Boolean(this.identity && validateIdentityNumbers(this.identity)) &&
      !this.duplicateId &&
      this.sourceFinished
    );
  }

  get currentStateRevision(): number {
    return this.confirmedRevision;
  }

  get pendingCount(): number {
    return (this.inFlight ? 1 : 0) + this.queued.length;
  }

  get hasInFlightWrite(): boolean {
    return this.inFlight !== null;
  }

  getDiscardedDrafts(): readonly PendingOverlayEntry[] {
    return this.discardedDrafts;
  }

  currentOutboundProposal(): ProposeStateInput | null {
    if (!this.inFlight || !this.identity) return null;
    return {
      identity: this.identity,
      sourceRevision: this.sourceRevision,
      expectedRevision: this.inFlight.baseRevision,
      operationId: this.inFlight.operationId,
      operations: this.inFlight.operations,
    };
  }

  drainDiagnostics(): SurfaceDiagnostic[] {
    return this.diagnostics.splice(0, this.diagnostics.length);
  }

  advanceFrame(params: { sourceRevision: number; runtimeEpoch: number; frameRevision: number }): void {
    if (
      !isExactSafeNonNegativeInt(params.sourceRevision) ||
      !isExactSafeNonNegativeInt(params.runtimeEpoch) ||
      !isExactSafeNonNegativeInt(params.frameRevision)
    ) {
      throw new RangeError("Frame revisions/epochs must be exact safe non-negative integers");
    }
    this.sourceRevision = params.sourceRevision;
    this.runtimeEpoch = params.runtimeEpoch;
    this.frameRevision = params.frameRevision;
  }

  markSourceStreaming(sourceRevision: number): void {
    if (!isExactSafeNonNegativeInt(sourceRevision)) {
      throw new RangeError("sourceRevision must be an exact safe non-negative integer");
    }
    this.sourceRevision = sourceRevision;
    this.sourceFinished = false;
  }

  markSourceFinished(sourceRevision: number): void {
    if (!isExactSafeNonNegativeInt(sourceRevision)) {
      throw new RangeError("sourceRevision must be an exact safe non-negative integer");
    }
    this.sourceRevision = sourceRevision;
    this.sourceFinished = true;
  }

  private allPendingEntries(): PendingOverlayEntry[] {
    return this.inFlight ? [this.inFlight, ...this.queued] : [...this.queued];
  }

  effectiveState(): JsonObject {
    let current = this.confirmedState;
    for (const entry of this.allPendingEntries()) {
      const applied = applyOperations(current, entry.operations);
      if (applied.ok) current = applied.next;
    }
    return cloneJsonObject(current);
  }

  buildCreateIfAbsentProposal(suggestedDefaults: JsonObject, operationId?: string): ProposeStateInput | null {
    if (
      !this.canUseExternalCapabilities ||
      !this.identity ||
      this.confirmedRevision !== 0 ||
      this.hasServerSnapshot ||
      this.pendingCount > 0
    ) {
      return null;
    }
    if (hasReservedOrDeepKey(suggestedDefaults)) return null;
    if (Object.keys(suggestedDefaults).length === 0) return null;
    const opId = operationId ?? this.mintId("init");
    const ops: readonly StateOperation[] = [{ op: "init", initialState: cloneJsonObject(suggestedDefaults) }];
    this.inFlight = { operationId: opId, baseRevision: 0, operations: ops };
    return {
      identity: this.identity,
      sourceRevision: this.sourceRevision,
      expectedRevision: 0,
      operationId: opId,
      operations: ops,
    };
  }

  proposeSet(
    key: string,
    value: unknown,
    operationId?: string,
  ):
    | {
        ok: true;
        proposal: ProposeStateInput;
        /** Non-null ONLY when no other state write is currently in flight on this surface (v6 §15 Item 6). */
        outboundProposal: ProposeStateInput | null;
        optimisticState: JsonObject;
      }
    | { ok: false; diagnostic: SurfaceDiagnostic } {
    const surfaceId = this.identity?.surfaceId ?? "";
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
    if (!this.sourceFinished) {
      const diagnostic = makeDiagnostic("PREVIEW_NOT_FINISHED", "state", "Shared state writes are disabled until finishSource succeeds", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (!key || RESERVED_PROTOTYPE_KEYS.has(key)) {
      const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "state", `Disallowed state key "${key}"`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (this.pendingCount >= this.maxPending) {
      const diagnostic = makeDiagnostic("PENDING_QUEUE_FULL", "state", `Pending state queue reached limit (${this.maxPending})`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    const clean = sanitizeJsonValue(value);
    if (!clean.ok) {
      const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "state", `Value for "${key}" is not valid safe JSON`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const op: StateOperation = { op: "set", key, value: clean.value };
    const candidate = applyOperations(this.effectiveState(), [op]);
    if (!candidate.ok || utf8ByteLength(JSON.stringify(candidate.next)) > this.maxStateBytes) {
      const diagnostic = makeDiagnostic("PAYLOAD_TOO_LARGE", "state", `Shared state exceeds ${this.maxStateBytes} UTF-8 bytes`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const expectedRevision = this.confirmedRevision + this.pendingCount;
    const opId = operationId ?? this.mintId("op");
    const entry: PendingOverlayEntry = { operationId: opId, baseRevision: expectedRevision, operations: [op] };
    const proposal: ProposeStateInput = {
      identity: this.identity,
      sourceRevision: this.sourceRevision,
      expectedRevision,
      operationId: opId,
      operations: [op],
    };

    let outboundProposal: ProposeStateInput | null = null;
    if (this.inFlight === null) {
      this.inFlight = entry;
      outboundProposal = proposal;
    } else {
      this.queued.push(entry);
    }

    return {
      ok: true,
      optimisticState: candidate.next,
      proposal,
      outboundProposal,
    };
  }

  private recordOrphanedInFlight(entry: PendingOverlayEntry): void {
    if (this.orphanedInFlightIds.size >= DEFAULT_MAX_ORPHANED_OPS) {
      const firstKey = this.orphanedInFlightIds.keys().next().value;
      if (firstKey !== undefined) this.orphanedInFlightIds.delete(firstKey);
    }
    this.orphanedInFlightIds.set(entry.operationId, entry.baseRevision);
  }

  private matchesSessionIdentity(other?: SurfaceIdentity): boolean {
    if (!other) return true;
    if (!this.identity) return false;
    return (
      other.scopeId === this.identity.scopeId &&
      other.surfaceId === this.identity.surfaceId &&
      other.surfaceGeneration === this.identity.surfaceGeneration &&
      other.stateSchemaVersion === this.identity.stateSchemaVersion
    );
  }

  applyServerOutcome(outcome: ProposeStateOutcome): JsonObject {
    const surfaceId = this.identity?.surfaceId ?? "";

    if (!this.matchesSessionIdentity(outcome.identity)) {
      this.diagnostics.push(
        makeDiagnostic(
          outcome.identity && this.identity && outcome.identity.surfaceGeneration !== this.identity.surfaceGeneration
            ? "GENERATION_MISMATCH"
            : "STALE_RECEIPT",
          "state",
          "Ignored state outcome belonging to a different surface identity or generation",
          surfaceId,
        ),
      );
      return this.effectiveState();
    }

    // Late receipt for an outbound write that was already superseded by a concurrent snapshot (v6 §15 Item 6):
    // converge strictly by monotonic revision and NEVER resurrect discarded overlays!
    if (this.orphanedInFlightIds.has(outcome.operationId)) {
      this.orphanedInFlightIds.delete(outcome.operationId);
      if (
        (outcome.kind === "accepted" || outcome.kind === "conflict") &&
        isExactSafeNonNegativeInt(outcome.revision) &&
        outcome.revision > this.confirmedRevision
      ) {
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasServerSnapshot = true;
      } else if ((outcome.kind === "accepted" || outcome.kind === "conflict") && outcome.revision <= this.confirmedRevision) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored stale late receipt at revision ${outcome.revision}`, surfaceId),
        );
      }
      return this.effectiveState();
    }

    if (outcome.kind === "accepted") {
      const head = this.inFlight;
      if (
        !head ||
        head.operationId !== outcome.operationId ||
        !isExactSafeNonNegativeInt(outcome.revision) ||
        outcome.revision <= this.confirmedRevision
      ) {
        this.diagnostics.push(
          makeDiagnostic(
            "STALE_RECEIPT",
            "state",
            `Ignored stale or unmatched accepted receipt "${outcome.operationId}" at revision ${outcome.revision}`,
            surfaceId,
          ),
        );
        return this.effectiveState();
      }
      let provesSameChain = false;
      if (outcome.revision === head.baseRevision + 1) {
        const expectedApplied = applyOperations(this.confirmedState, head.operations);
        if (expectedApplied.ok && JSON.stringify(expectedApplied.next) === JSON.stringify(outcome.state)) {
          provesSameChain = true;
        }
      }

      this.confirmedRevision = outcome.revision;
      this.confirmedState = cloneJsonObject(outcome.state);
      this.hasServerSnapshot = true;
      this.inFlight = null;

      if (provesSameChain) {
        const nextHead = this.queued.shift() ?? null;
        if (nextHead) {
          this.inFlight = {
            operationId: nextHead.operationId,
            baseRevision: this.confirmedRevision,
            operations: nextHead.operations,
          };
        }
      } else if (this.queued.length > 0) {
        this.discardedDrafts = [...this.queued];
        this.queued = [];
        this.diagnostics.push(
          makeDiagnostic(
            "STATE_CONFLICT",
            "state",
            `Accepted snapshot at revision ${outcome.revision} broke queued dependency chain; discarded dependent overlays`,
            surfaceId,
          ),
        );
      }
      return this.effectiveState();
    }

    if (outcome.kind === "conflict") {
      if (this.inFlight?.operationId !== outcome.operationId) {
        if (isExactSafeNonNegativeInt(outcome.revision) && outcome.revision > this.confirmedRevision) {
          return this.applyAuthoritativePush(outcome.revision, outcome.state, outcome.identity);
        }
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored stale conflict receipt "${outcome.operationId}"`, surfaceId),
        );
        return this.effectiveState();
      }
      const wasCreateIfAbsentInit =
        this.inFlight.baseRevision === 0 &&
        this.inFlight.operations.length === 1 &&
        this.inFlight.operations[0]?.op === "init" &&
        this.queued.length === 0;

      if (isExactSafeNonNegativeInt(outcome.revision) && outcome.revision > this.confirmedRevision) {
        this.confirmedRevision = outcome.revision;
        this.confirmedState = cloneJsonObject(outcome.state);
        this.hasServerSnapshot = true;
      }
      const allPending = this.allPendingEntries();
      if (!wasCreateIfAbsentInit) {
        this.discardedDrafts = allPending;
        this.diagnostics.push(
          makeDiagnostic("STATE_CONFLICT", "state", `State conflict at revision ${outcome.revision}; restored authoritative state`, surfaceId),
        );
      }
      this.inFlight = null;
      this.queued = [];
      return this.effectiveState();
    }

    // Denied: drop the denied operation and every subsequent operation that depended on it
    if (this.inFlight?.operationId === outcome.operationId) {
      this.discardedDrafts = this.allPendingEntries();
      this.inFlight = null;
      this.queued = [];
    } else {
      const idx = this.queued.findIndex((p) => p.operationId === outcome.operationId);
      if (idx >= 0) {
        this.discardedDrafts = this.queued.slice(idx);
        this.queued = this.queued.slice(0, idx);
      } else {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored unmatched denial for "${outcome.operationId}"`, surfaceId),
        );
        return this.effectiveState();
      }
    }
    this.diagnostics.push(makeDiagnostic(outcome.code, "state", outcome.message, surfaceId));
    return this.effectiveState();
  }

  applyAuthoritativePush(revision: number, state: JsonObject, snapshotIdentity?: SurfaceIdentity): JsonObject {
    const surfaceId = this.identity?.surfaceId ?? "";
    if (!this.matchesSessionIdentity(snapshotIdentity)) {
      this.diagnostics.push(
        makeDiagnostic("STALE_RECEIPT", "state", "Ignored snapshot for mismatched surface identity", surfaceId),
      );
      return this.effectiveState();
    }
    if (!isExactSafeNonNegativeInt(revision) || (this.hasServerSnapshot && revision <= this.confirmedRevision)) {
      if (isExactSafeNonNegativeInt(revision) && (revision < this.confirmedRevision || (this.hasServerSnapshot && revision === this.confirmedRevision))) {
        this.diagnostics.push(
          makeDiagnostic("STALE_RECEIPT", "state", `Ignored older/duplicate snapshot rev ${revision} (current ${this.confirmedRevision})`, surfaceId),
        );
      }
      return this.effectiveState();
    }
    this.confirmedRevision = revision;
    this.confirmedState = cloneJsonObject(state);
    this.hasServerSnapshot = true;

    const allPending = this.allPendingEntries();
    if (allPending.length > 0) {
      if (this.inFlight) {
        this.recordOrphanedInFlight(this.inFlight);
      }
      this.discardedDrafts = allPending;
      this.inFlight = null;
      this.queued = [];
      this.diagnostics.push(
        makeDiagnostic(
          "STATE_CONFLICT",
          "state",
          `External state update (rev ${revision}) superseded pending local edits`,
          surfaceId,
        ),
      );
    }
    return this.effectiveState();
  }

  prepareAction(params: {
    action: string;
    payload: unknown;
    requestId?: string;
    activationToken: unknown;
    nowMs?: number;
  }): { ok: true; request: EmitActionInput } | { ok: false; diagnostic: SurfaceDiagnostic } {
    const surfaceId = this.identity?.surfaceId ?? "";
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
    const gesture = verifyUserActivationToken(params.activationToken, {
      identity: this.identity,
      sessionInstanceId: this.sessionInstanceId,
      sourceRevision: this.sourceRevision,
      runtimeEpoch: this.runtimeEpoch,
      frameRevision: this.frameRevision,
      action: params.action,
      nowMs: params.nowMs,
    });
    if (!gesture.ok) {
      const diagnostic = makeDiagnostic(gesture.code, "action", gesture.message, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    const cleanPayload = sanitizeJsonValue(params.payload);
    if (!cleanPayload.ok) {
      const diagnostic = makeDiagnostic("INVALID_JSON_VALUE", "action", "Action payload must be safe JSON", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }
    if (cleanPayload.utf8Bytes > DEFAULT_MAX_ACTION_PAYLOAD_BYTES) {
      const diagnostic = makeDiagnostic("PAYLOAD_TOO_LARGE", "action", `Action payload exceeds ${DEFAULT_MAX_ACTION_PAYLOAD_BYTES} UTF-8 bytes`, surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    const reqId = params.requestId ?? this.mintId("req");
    if (!reqId) {
      const diagnostic = makeDiagnostic("MISSING_ID_GENERATOR", "action", "Action requestId must be non-empty", surfaceId);
      this.diagnostics.push(diagnostic);
      return { ok: false, diagnostic };
    }

    // R3: Never reuse an already-minted `proposeSet` operationId for a merged `save-and-submit` batch!
    const pendingEntries = this.allPendingEntries();
    const saveOperations =
      pendingEntries.length > 0
        ? {
            operationId: this.mintId("save"),
            operations: pendingEntries.flatMap((p) => p.operations),
          }
        : undefined;

    return {
      ok: true,
      request: {
        identity: this.identity,
        sourceRevision: this.sourceRevision,
        action: params.action,
        requestId: reqId,
        expectedStateRevision: this.confirmedRevision,
        payload: cleanPayload.value,
        saveOperations,
      },
    };
  }
}

interface StoredOpRecord {
  readonly fingerprint: string;
  readonly outcome: ProposeStateOutcome;
}

interface StoredActionReceipt {
  readonly fingerprint: string;
  readonly outcome: EmitActionOutcome;
}

interface StoredSurfaceRecord {
  surfaceGeneration: number;
  stateSchemaVersion: number;
  revision: number;
  state: JsonObject;
  updatedByActor: string | null;
  opResults: Map<string, StoredOpRecord>;
  actionReceipts: Map<string, StoredActionReceipt>;
}

export interface AuthoritativeEngineOptions {
  readonly maxStateChars?: number;
  readonly maxStateBytes?: number;
  readonly maxActionPayloadBytes?: number;
  readonly maxOperationsPerCall?: number;
  readonly allowedActions?: ReadonlySet<string>;
}

interface SerializedEngineSnapshot {
  readonly actionSeq: number;
  readonly outbox: readonly OutboxActionRecord[];
  readonly records: ReadonlyArray<{
    readonly tupleKey: string;
    readonly surfaceGeneration: number;
    readonly stateSchemaVersion: number;
    readonly revision: number;
    readonly state: JsonObject;
    readonly updatedByActor: string | null;
    readonly opResults: ReadonlyArray<readonly [string, StoredOpRecord]>;
    readonly actionReceipts: ReadonlyArray<readonly [string, StoredActionReceipt]>;
  }>;
}

export class AuthoritativeStateEngine {
  private readonly records = new Map<string, StoredSurfaceRecord>();
  private readonly outbox: OutboxActionRecord[] = [];
  private readonly maxStateBytes: number;
  private readonly maxActionPayloadBytes: number;
  private readonly maxOperationsPerCall: number;
  private readonly allowedActions: ReadonlySet<string> | null;
  private actionSeq = 0;

  constructor(
    private readonly authorizer: HostAuthorizer,
    options?: AuthoritativeEngineOptions,
  ) {
    this.maxStateBytes = options?.maxStateBytes ?? options?.maxStateChars ?? DEFAULT_MAX_STATE_BYTES;
    this.maxActionPayloadBytes = options?.maxActionPayloadBytes ?? DEFAULT_MAX_ACTION_PAYLOAD_BYTES;
    this.maxOperationsPerCall = options?.maxOperationsPerCall ?? DEFAULT_MAX_OPERATIONS_PER_CALL;
    this.allowedActions = options?.allowedActions ?? null;
  }

  /** Serializes authoritative state, CAS revisions, idempotency records, and action outbox for durable transactional persistence (R7). */
  exportSnapshot(): string {
    const snap: SerializedEngineSnapshot = {
      actionSeq: this.actionSeq,
      outbox: this.outbox,
      records: Array.from(this.records.entries()).map(([tupleKey, rec]) => ({
        tupleKey,
        surfaceGeneration: rec.surfaceGeneration,
        stateSchemaVersion: rec.stateSchemaVersion,
        revision: rec.revision,
        state: rec.state,
        updatedByActor: rec.updatedByActor,
        opResults: Array.from(rec.opResults.entries()),
        actionReceipts: Array.from(rec.actionReceipts.entries()),
      })),
    };
    return JSON.stringify(snap);
  }

  static fromSnapshot(
    authorizer: HostAuthorizer,
    snapshotJson: string,
    options?: AuthoritativeEngineOptions,
  ): AuthoritativeStateEngine {
    const engine = new AuthoritativeStateEngine(authorizer, options);
    const parsed = JSON.parse(snapshotJson) as SerializedEngineSnapshot;
    engine.actionSeq = parsed.actionSeq;
    for (const item of parsed.outbox) {
      engine.outbox.push(item);
    }
    for (const r of parsed.records) {
      engine.records.set(r.tupleKey, {
        surfaceGeneration: r.surfaceGeneration,
        stateSchemaVersion: r.stateSchemaVersion,
        revision: r.revision,
        state: cloneJsonObject(r.state),
        updatedByActor: r.updatedByActor,
        opResults: new Map(r.opResults),
        actionReceipts: new Map(r.actionReceipts),
      });
    }
    return engine;
  }

  /** Injective JSON tuple key — never collides when `scopeId` or `surfaceId` contains `"::"` or arbitrary delimiters. */
  private keyOf(scopeId: string, surfaceId: string): string {
    return JSON.stringify([scopeId, surfaceId]);
  }

  /** Actor-bound idempotency key (`[actorId, requestOrOpId]`, R3). */
  private actorRequestKey(actorId: string, id: string): string {
    return JSON.stringify([actorId, id]);
  }

  getOutbox(): readonly OutboxActionRecord[] {
    return this.outbox;
  }

  retireSurface(scopeId: string, surfaceId: string): { nextGeneration: number } {
    const key = this.keyOf(scopeId, surfaceId);
    const existing = this.records.get(key);
    const nextGeneration = (existing?.surfaceGeneration ?? 1) + 1;
    this.records.set(key, {
      surfaceGeneration: nextGeneration,
      stateSchemaVersion: existing?.stateSchemaVersion ?? 1,
      revision: 0,
      state: {},
      updatedByActor: null,
      opResults: new Map(),
      actionReceipts: new Map(),
    });
    return { nextGeneration };
  }

  proposeState(actorId: string, input: ProposeStateInput): ProposeStateOutcome {
    if (
      !validateIdentityNumbers(input.identity) ||
      !isExactSafeNonNegativeInt(input.sourceRevision) ||
      !isExactSafeNonNegativeInt(input.expectedRevision) ||
      !input.operationId
    ) {
      return {
        kind: "denied",
        code: "INVALID_JSON_VALUE",
        message: "Revision and generation fields must be exact safe integers",
        operationId: input.operationId || "",
      };
    }
    if (!this.authorizer.canWrite(actorId, input.identity)) {
      return { kind: "denied", code: "FORBIDDEN", message: "Actor lacks write permission for surface", operationId: input.operationId };
    }
    const key = this.keyOf(input.identity.scopeId, input.identity.surfaceId);
    let record = this.records.get(key);
    if (!record) {
      record = {
        surfaceGeneration: input.identity.surfaceGeneration,
        stateSchemaVersion: input.identity.stateSchemaVersion,
        revision: 0,
        state: {},
        updatedByActor: null,
        opResults: new Map(),
        actionReceipts: new Map(),
      };
      this.records.set(key, record);
    }

    if (record.surfaceGeneration !== input.identity.surfaceGeneration) {
      return {
        kind: "denied",
        code: "GENERATION_MISMATCH",
        message: `Surface generation ${input.identity.surfaceGeneration} does not match active generation ${record.surfaceGeneration}`,
        operationId: input.operationId,
      };
    }
    if (record.revision > 0 && record.stateSchemaVersion !== input.identity.stateSchemaVersion) {
      return {
        kind: "denied",
        code: "SCHEMA_MISMATCH",
        message: "State schema version mismatch",
        operationId: input.operationId,
      };
    }

    const actorOpKey = this.actorRequestKey(actorId, input.operationId);
    // R3: Disallow mixing an action requestId with a state operationId!
    if (record.actionReceipts.has(actorOpKey)) {
      return {
        kind: "denied",
        identity: input.identity,
        code: "REQUEST_ID_CONFLICT",
        message: `ID "${input.operationId}" was already used as an action requestId`,
        operationId: input.operationId,
      };
    }

    const opFingerprint = JSON.stringify({
      actorId,
      identity: input.identity,
      sourceRevision: input.sourceRevision,
      expectedRevision: input.expectedRevision,
      operations: input.operations,
    });
    const prior = record.opResults.get(actorOpKey);
    if (prior) {
      if (prior.fingerprint !== opFingerprint) {
        return {
          kind: "denied",
          identity: input.identity,
          code: "REQUEST_ID_CONFLICT",
          message: `Operation ID "${input.operationId}" cannot be reused with a different request body`,
          operationId: input.operationId,
        };
      }
      return prior.outcome;
    }

    if (!Array.isArray(input.operations) || input.operations.length === 0) {
      return {
        kind: "denied",
        identity: input.identity,
        code: "INVALID_JSON_VALUE",
        message: "operations must be a non-empty array",
        operationId: input.operationId,
      };
    }
    if (input.operations.length > this.maxOperationsPerCall) {
      return {
        kind: "denied",
        identity: input.identity,
        code: "LIMIT_EXCEEDED",
        message: `operations count (${input.operations.length}) exceeds limit (${this.maxOperationsPerCall})`,
        operationId: input.operationId,
      };
    }
    // Validate `init` precondition BEFORE CAS revision check so `init` with expectedRevision > 0 is denied as invalid rather than a normal conflict!
    if (input.operations.some((o) => o && typeof o === "object" && (o as { op?: unknown }).op === "init")) {
      if (input.expectedRevision !== 0 || input.operations.length !== 1) {
        return {
          kind: "denied",
          identity: input.identity,
          code: "INVALID_JSON_VALUE",
          message: "Operation 'init' requires expectedRevision === 0 and sole operation",
          operationId: input.operationId,
        };
      }
    }

    if (record.revision !== input.expectedRevision) {
      return {
        kind: "conflict",
        identity: input.identity,
        revision: record.revision,
        state: cloneJsonObject(record.state),
        operationId: input.operationId,
      };
    }

    const applied = applyOperations(record.state, input.operations, {
      currentRevision: record.revision,
      maxOps: this.maxOperationsPerCall,
    });
    if (!applied.ok) {
      return { kind: "denied", identity: input.identity, code: "INVALID_JSON_VALUE", message: applied.reason, operationId: input.operationId };
    }
    if (utf8ByteLength(JSON.stringify(applied.next)) > this.maxStateBytes) {
      return { kind: "denied", identity: input.identity, code: "PAYLOAD_TOO_LARGE", message: "State exceeds maximum UTF-8 byte budget", operationId: input.operationId };
    }

    record.revision += 1;
    record.stateSchemaVersion = input.identity.stateSchemaVersion;
    record.state = applied.next;
    record.updatedByActor = actorId;
    const outcome: ProposeStateOutcome = {
      kind: "accepted",
      identity: input.identity,
      revision: record.revision,
      state: cloneJsonObject(record.state),
      operationId: input.operationId,
    };
    record.opResults.set(actorOpKey, { fingerprint: opFingerprint, outcome });
    return outcome;
  }

  emitAction(actorId: string, input: EmitActionInput): EmitActionOutcome {
    if (
      !validateIdentityNumbers(input.identity) ||
      !isExactSafeNonNegativeInt(input.sourceRevision) ||
      !isExactSafeNonNegativeInt(input.expectedStateRevision) ||
      !input.action ||
      RESERVED_PROTOTYPE_KEYS.has(input.action)
    ) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "INVALID_JSON_VALUE",
        message: "Invalid action envelope numbers or reserved action name",
      };
    }
    if (this.allowedActions && !this.allowedActions.has(input.action)) {
      return {
        kind: "denied",
        requestId: input.requestId || "",
        code: "UNKNOWN_ACTION",
        message: `Action "${input.action}" is not declared in allowedActions`,
      };
    }
    const cleanPayload = sanitizeJsonValue(input.payload);
    if (!cleanPayload.ok) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "INVALID_JSON_VALUE",
        message: "Action payload contains non-JSON, overly deep, or reserved prototype keys",
      };
    }
    if (cleanPayload.utf8Bytes > this.maxActionPayloadBytes) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "PAYLOAD_TOO_LARGE",
        message: `Action payload (${cleanPayload.utf8Bytes} bytes) exceeds limit (${this.maxActionPayloadBytes} bytes)`,
      };
    }
    if (!this.authorizer.canEmitAction(actorId, input.identity, input.action)) {
      return { kind: "denied", requestId: input.requestId, code: "FORBIDDEN", message: "Actor cannot emit action" };
    }
    const key = this.keyOf(input.identity.scopeId, input.identity.surfaceId);
    let record = this.records.get(key);
    if (!record) {
      record = {
        surfaceGeneration: input.identity.surfaceGeneration,
        stateSchemaVersion: input.identity.stateSchemaVersion,
        revision: 0,
        state: {},
        updatedByActor: null,
        opResults: new Map(),
        actionReceipts: new Map(),
      };
      this.records.set(key, record);
    }

    if (record.surfaceGeneration !== input.identity.surfaceGeneration) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "GENERATION_MISMATCH",
        message: "Stale surface generation",
      };
    }
    // R7: Verify stateSchemaVersion EVEN WHEN `saveOperations` is omitted!
    if (record.revision > 0 && record.stateSchemaVersion !== input.identity.stateSchemaVersion) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "SCHEMA_MISMATCH",
        message: "State schema version mismatch on emitAction",
      };
    }

    if (!input.requestId) {
      return {
        kind: "denied",
        requestId: "",
        code: "MISSING_ID_GENERATOR",
        message: "Action requestId is required",
      };
    }
    if (input.saveOperations && input.saveOperations.operationId === input.requestId) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "REQUEST_ID_CONFLICT",
        message: "Action requestId and saveOperations.operationId must be distinct",
      };
    }

    const actorReqKey = this.actorRequestKey(actorId, input.requestId);
    if (record.opResults.has(actorReqKey)) {
      return {
        kind: "denied",
        requestId: input.requestId,
        code: "REQUEST_ID_CONFLICT",
        message: `ID "${input.requestId}" was already used as a state operationId`,
      };
    }

    const actionFingerprint = JSON.stringify({
      actorId,
      identity: input.identity,
      sourceRevision: input.sourceRevision,
      action: input.action,
      expectedStateRevision: input.expectedStateRevision,
      payload: cleanPayload.value,
      saveOperations: input.saveOperations ?? null,
    });
    const priorReceipt = record.actionReceipts.get(actorReqKey);
    if (priorReceipt) {
      if (priorReceipt.fingerprint !== actionFingerprint) {
        return {
          kind: "denied",
          requestId: input.requestId,
          code: "REQUEST_ID_CONFLICT",
          message: `Request ID "${input.requestId}" cannot be reused with a different action body`,
        };
      }
      if (priorReceipt.outcome.kind === "receipt") {
        return { ...priorReceipt.outcome, status: "duplicate" };
      }
      return priorReceipt.outcome;
    }

    if (record.revision !== input.expectedStateRevision) {
      return {
        kind: "conflict",
        requestId: input.requestId,
        currentStateRevision: record.revision,
        state: cloneJsonObject(record.state),
      };
    }

    if (input.saveOperations) {
      const saveOutcome = this.proposeState(actorId, {
        identity: input.identity,
        sourceRevision: input.sourceRevision,
        expectedRevision: input.expectedStateRevision,
        operationId: input.saveOperations.operationId,
        operations: input.saveOperations.operations,
      });
      if (saveOutcome.kind === "conflict") {
        return {
          kind: "conflict",
          requestId: input.requestId,
          currentStateRevision: saveOutcome.revision,
          state: saveOutcome.state,
        };
      }
      if (saveOutcome.kind === "denied") {
        return {
          kind: "denied",
          requestId: input.requestId,
          code: saveOutcome.code,
          message: saveOutcome.message,
        };
      }
    }

    const actionId = `act_${++this.actionSeq}`;
    const snapshot = cloneJsonObject(record.state);
    this.outbox.push({
      actionId,
      requestId: input.requestId,
      actorId,
      identity: input.identity,
      sourceRevision: input.sourceRevision,
      action: input.action,
      payload: cleanPayload.value,
      committedStateRevision: record.revision,
      stateSnapshot: snapshot,
    });

    const receipt: EmitActionOutcome = {
      kind: "receipt",
      actionId,
      requestId: input.requestId,
      committedStateRevision: record.revision,
      state: snapshot,
      status: "queued",
    };
    record.actionReceipts.set(actorReqKey, { fingerprint: actionFingerprint, outcome: receipt });
    return receipt;
  }

  readStateForAgent(
    agentActorId: string,
    identity: SurfaceIdentity,
    options?: { cursor?: string | null; maxChars?: number; maxBytes?: number },
  ): AgentStateReadResult | { kind: "denied"; code: "FORBIDDEN" | "GENERATION_MISMATCH" } {
    if (!this.authorizer.canRead(agentActorId, identity)) {
      return { kind: "denied", code: "FORBIDDEN" };
    }
    const record = this.records.get(this.keyOf(identity.scopeId, identity.surfaceId));
    if (!record) {
      return {
        identity,
        revision: 0,
        updatedByActor: null,
        untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
        entries: {},
        truncated: false,
        nextCursor: null,
        totalKeys: 0,
      };
    }
    if (record.surfaceGeneration !== identity.surfaceGeneration) {
      return { kind: "denied", code: "GENERATION_MISMATCH" };
    }

    const keys = Object.keys(record.state).sort();
    const startIdx = options?.cursor ? Math.max(0, keys.indexOf(options.cursor)) : 0;
    const budget = options?.maxBytes ?? options?.maxChars ?? 2_000;
    const page: Record<string, JsonValue> = {};
    let used = 2;
    let nextCursor: string | null = null;

    for (let i = startIdx; i < keys.length; i += 1) {
      const k = keys[i]!;
      const v = record.state[k]!;
      const entryBytes = utf8ByteLength(JSON.stringify({ [k]: v }));
      if (Object.keys(page).length > 0 && used + entryBytes > budget) {
        nextCursor = k;
        break;
      }
      page[k] = cloneJsonObject({ w: v }).w!;
      used += entryBytes;
    }

    return {
      identity,
      revision: record.revision,
      updatedByActor: record.updatedByActor,
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      entries: page,
      truncated: nextCursor !== null,
      nextCursor,
      totalKeys: keys.length,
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
    if (!params.updates || typeof params.updates !== "object" || Array.isArray(params.updates) || hasReservedOrDeepKey(params.updates)) {
      return {
        kind: "denied",
        code: "INVALID_JSON_VALUE",
        message: "Reserved prototype key in agent patch updates",
        operationId: params.operationId,
      };
    }
    const operations: StateOperation[] = Object.entries(params.updates).map(([key, value]) => ({
      op: "set",
      key,
      value,
    }));
    return this.proposeState(agentActorId, {
      identity: params.identity,
      sourceRevision: params.sourceRevision,
      expectedRevision: params.expectedRevision,
      operationId: params.operationId,
      operations,
    });
  }
}
