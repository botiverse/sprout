import { AuthoritativeStateEngine, sanitizeAndCanonicalizeJson, utf8ByteLength } from "./coordinator";
import type { JsonObject, StateDenialCode, SurfaceIdentity } from "./types";

const DEFAULT_MAX_ENTRY_BYTES = 16_384;
const DEFAULT_MAX_LIST_BYTES = 32_768;
const DEFAULT_MAX_STATE_BYTES = 8_192;
const DEFAULT_MAX_SOURCE_CHARS = 8_192;

export interface BuildSurfaceAgentContextParams {
  /**
   * Optional authoritative engine + `actorId`: when provided, reads state via `engine.readAgentStateView`
   * so `HostAuthorizer.canRead` and generation checks remain authoritative (`readOnly` never grants access).
   */
  readonly engine?: AuthoritativeStateEngine;
  readonly actorId?: string;
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly messageSeq?: number;
  /** Surface ID bound as the writable target of the current turn (informational label only; never grants permission). */
  readonly ownSurfaceId?: string | null;
  readonly source?: string | null;
  /** Pre-authorized snapshot fields when reading without an in-memory `AuthoritativeStateEngine` instance. */
  readonly stateRevision?: number;
  readonly state?: JsonObject | null;
  readonly updatedByActor?: string | null;
  /**
   * Hard cap on the **final serialized JSON UTF-8 byte length** (`utf8ByteLength(JSON.stringify(entry))`)
   * including all JSON string escapes, keys, and wrapper metadata.
   */
  readonly maxBytes?: number;
  readonly maxStateBytes?: number;
  readonly maxSourceChars?: number;
}

export interface SurfaceAgentContextEntry {
  readonly identity: SurfaceIdentity;
  readonly sourceRevision: number;
  readonly stateRevision: number;
  readonly updatedByActor: string | null;
  readonly messageSeq?: number;
  /** Informational turn-target tag (`true` when `identity.surfaceId === ownSurfaceId`); enforcement lives in `resolveAgentSurfaceAccess` & `AuthoritativeStateEngine`. */
  readonly isBoundTarget: boolean;
  readonly readOnly: boolean;
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly state: JsonObject;
  readonly stateTruncated: boolean;
  readonly omittedStateKeys: readonly string[];
  readonly source: string | null;
  readonly sourceTruncated: boolean;
  readonly omittedSourceChars: number;
  /** Exact UTF-8 byte length of `JSON.stringify(entry)`. */
  readonly serializedBytes: number;
}

export type BuildSurfaceAgentContextOutcome =
  | { readonly ok: true; readonly entry: SurfaceAgentContextEntry }
  | { readonly ok: false; readonly code: StateDenialCode; readonly message: string };

export interface BuildSurfaceAgentContextListParams {
  readonly items: readonly Omit<BuildSurfaceAgentContextParams, "ownSurfaceId">[];
  readonly ownSurfaceId?: string | null;
  /** Hard cap on `utf8ByteLength(JSON.stringify(result))` across the entire list envelope. */
  readonly maxTotalBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface SurfaceAgentContextList {
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly ownSurfaceId: string | null;
  readonly surfaces: readonly SurfaceAgentContextEntry[];
  readonly omittedSurfaceIds: readonly string[];
  readonly truncated: boolean;
  /** Exact UTF-8 byte length of `JSON.stringify(list)`. */
  readonly serializedBytes: number;
}

function cloneSurfaceIdentity(identity: SurfaceIdentity): SurfaceIdentity {
  return {
    scopeId: identity.scopeId,
    surfaceId: identity.surfaceId,
    surfaceGeneration: identity.surfaceGeneration,
    stateSchemaVersion: identity.stateSchemaVersion,
  };
}

function safeCodePointPrefix(text: string, maxChars: number): { slice: string; omittedChars: number } {
  if (maxChars <= 0) {
    return { slice: "", omittedChars: Array.from(text).length };
  }
  const cps = Array.from(text);
  if (cps.length <= maxChars) {
    return { slice: text, omittedChars: 0 };
  }
  return {
    slice: cps.slice(0, maxChars).join(""),
    omittedChars: cps.length - maxChars,
  };
}

function fitCodePointsToJsonBytes(
  text: string,
  totalCodePoints: number,
  maxJsonStringBytes: number,
): { slice: string; omittedChars: number; truncated: boolean } {
  if (maxJsonStringBytes <= 2) {
    return { slice: "", omittedChars: totalCodePoints, truncated: totalCodePoints > 0 };
  }
  if (utf8ByteLength(JSON.stringify(text)) <= maxJsonStringBytes) {
    return { slice: text, omittedChars: 0, truncated: false };
  }
  const cps = Array.from(text);
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = cps.slice(0, mid).join("");
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxJsonStringBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return {
    slice: cps.slice(0, lo).join(""),
    omittedChars: totalCodePoints - lo,
    truncated: true,
  };
}

function packStateEntriesWithinBytes(
  fullState: JsonObject,
  maxStateJsonBytes: number,
): { state: JsonObject; omittedKeys: string[]; truncated: boolean } {
  const keys = Object.keys(fullState).sort();
  if (keys.length === 0) {
    return { state: {}, omittedKeys: [], truncated: false };
  }
  const kept: Record<string, JsonObject[string]> = {};
  const omitted: string[] = [];
  let currentBytes = 2; // "{}"
  let keptCount = 0;

  for (const key of keys) {
    const val = fullState[key]!;
    const entryCost =
      (keptCount > 0 ? 1 : 0) +
      utf8ByteLength(JSON.stringify(key)) +
      1 +
      utf8ByteLength(JSON.stringify(val));
    if (currentBytes + entryCost <= maxStateJsonBytes) {
      kept[key] = val;
      currentBytes += entryCost;
      keptCount += 1;
    } else {
      omitted.push(key);
    }
  }

  return {
    state: kept,
    omittedKeys: omitted,
    truncated: omitted.length > 0,
  };
}

function stabilizeEntryBytes(base: Omit<SurfaceAgentContextEntry, "serializedBytes">): SurfaceAgentContextEntry {
  let guess = 0;
  for (let i = 0; i < 4; i += 1) {
    const candidate: SurfaceAgentContextEntry = { ...base, serializedBytes: guess };
    const measured = utf8ByteLength(JSON.stringify(candidate));
    if (measured === guess) return candidate;
    guess = measured;
  }
  const finalCandidate: SurfaceAgentContextEntry = { ...base, serializedBytes: guess };
  return { ...finalCandidate, serializedBytes: utf8ByteLength(JSON.stringify(finalCandidate)) };
}

/**
 * Formats a pure, host-policy-free agent context entry for one surface:
 * - Contains NO chat-history or prompt-wording policy;
 * - Enforces `HostAuthorizer.canRead` when `engine` + `actorId` are supplied;
 * - Counts budgets on the **final serialized JSON UTF-8 byte length** (including JSON escapes
 *   and wrapper metadata) and explicitly records `stateTruncated` / `omittedStateKeys` / `sourceTruncated`.
 */
export function tryBuildSurfaceAgentContext(
  params: BuildSurfaceAgentContextParams,
): BuildSurfaceAgentContextOutcome {
  const cleanIdentity = cloneSurfaceIdentity(params.identity);
  const maxTotalBytes = Math.max(512, params.maxBytes ?? DEFAULT_MAX_ENTRY_BYTES);
  const maxStateBytes = Math.max(2, Math.min(params.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES, maxTotalBytes));
  const maxSourceChars = Math.max(0, params.maxSourceChars ?? DEFAULT_MAX_SOURCE_CHARS);

  let stateRevision = params.stateRevision ?? 0;
  let updatedByActor: string | null = params.updatedByActor ?? null;
  let rawState: JsonObject = {};
  let preOmittedKeys: string[] = [];

  if (params.engine !== undefined) {
    if (!params.actorId) {
      return { ok: false, code: "FORBIDDEN", message: "actorId is required when reading from AuthoritativeStateEngine" };
    }
    const snap = params.engine.readSnapshot(params.actorId, cleanIdentity);
    if ("code" in snap) {
      return { ok: false, code: snap.code, message: snap.message };
    }
    stateRevision = snap.revision;
    updatedByActor = snap.updatedByActor;
    rawState = snap.state;
  } else if (params.state !== undefined && params.state !== null) {
    const sanitized = sanitizeAndCanonicalizeJson(params.state);
    if (!sanitized.ok || typeof sanitized.value !== "object" || sanitized.value === null || Array.isArray(sanitized.value)) {
      return { ok: false, code: "INVALID_JSON_VALUE", message: "Surface state must be a valid JSON object" };
    }
    rawState = sanitized.value as JsonObject;
  }

  const isBoundTarget = Boolean(params.ownSurfaceId && params.ownSurfaceId === cleanIdentity.surfaceId);
  const fullSource = typeof params.source === "string" ? params.source : null;
  const totalSourceCps = fullSource !== null ? Array.from(fullSource).length : 0;
  const charCappedSource = fullSource !== null ? safeCodePointPrefix(fullSource, maxSourceChars) : null;

  let packedState = packStateEntriesWithinBytes(rawState, maxStateBytes);
  preOmittedKeys = packedState.omittedKeys;
  let currentSource = charCappedSource ? charCappedSource.slice : null;
  let omittedSourceChars = charCappedSource ? charCappedSource.omittedChars : 0;
  let sourceTruncated = omittedSourceChars > 0;

  const makeEntry = (
    stateObj: JsonObject,
    omittedKeys: readonly string[],
    stateTrunc: boolean,
    src: string | null,
    srcTrunc: boolean,
    srcOmitted: number,
  ): SurfaceAgentContextEntry =>
    stabilizeEntryBytes({
      identity: cleanIdentity,
      sourceRevision: params.sourceRevision,
      stateRevision,
      updatedByActor,
      ...(params.messageSeq !== undefined ? { messageSeq: params.messageSeq } : {}),
      isBoundTarget,
      readOnly: !isBoundTarget,
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      state: stateObj,
      stateTruncated: stateTrunc,
      omittedStateKeys: omittedKeys,
      source: src,
      sourceTruncated: srcTrunc,
      omittedSourceChars: srcOmitted,
    });

  let entry = makeEntry(
    packedState.state,
    preOmittedKeys,
    packedState.truncated,
    currentSource,
    sourceTruncated,
    omittedSourceChars,
  );

  // Step 1: If final serialized JSON exceeds `maxTotalBytes`, trim `source` first to fit exact byte budget.
  if (entry.serializedBytes > maxTotalBytes && currentSource !== null && currentSource.length > 0) {
    const emptySourceEntry = makeEntry(
      packedState.state,
      preOmittedKeys,
      packedState.truncated,
      "",
      true,
      totalSourceCps,
    );
    const availableForSourceJson = maxTotalBytes - emptySourceEntry.serializedBytes + 2; // +2 for `""`
    const fitted = fitCodePointsToJsonBytes(currentSource, totalSourceCps, availableForSourceJson);
    currentSource = fitted.slice;
    omittedSourceChars = fitted.omittedChars;
    sourceTruncated = sourceTruncated || fitted.truncated;
    entry = makeEntry(
      packedState.state,
      preOmittedKeys,
      packedState.truncated,
      currentSource,
      sourceTruncated,
      omittedSourceChars,
    );
  }

  // Step 2: If still over `maxTotalBytes`, drop `state` keys from the tail while recording `omittedStateKeys`
  // (and account for the byte growth of `omittedStateKeys` itself!).
  if (entry.serializedBytes > maxTotalBytes) {
    const sortedKeptKeys = Object.keys(packedState.state).sort();
    const mutableState: Record<string, JsonObject[string]> = { ...packedState.state };
    const omittedSet = new Set<string>(preOmittedKeys);

    while (entry.serializedBytes > maxTotalBytes && sortedKeptKeys.length > 0) {
      const droppedKey = sortedKeptKeys.pop()!;
      delete mutableState[droppedKey];
      omittedSet.add(droppedKey);
      const nextOmitted = Array.from(omittedSet).sort();
      entry = makeEntry(mutableState, nextOmitted, true, currentSource, sourceTruncated, omittedSourceChars);
    }
  }

  return { ok: true, entry };
}

/**
 * Convenience wrapper returning `SurfaceAgentContextEntry` directly (throwing `RangeError` if
 * `engine` authorization/generation rejects — use `tryBuildSurfaceAgentContext` for Result-style handling).
 */
export function buildSurfaceAgentContext(params: BuildSurfaceAgentContextParams): SurfaceAgentContextEntry {
  const res = tryBuildSurfaceAgentContext(params);
  if (!res.ok) {
    throw new RangeError(`${res.code}: ${res.message}`);
  }
  return res.entry;
}

function stabilizeListBytes(base: Omit<SurfaceAgentContextList, "serializedBytes">): SurfaceAgentContextList {
  let guess = 0;
  for (let i = 0; i < 4; i += 1) {
    const candidate: SurfaceAgentContextList = { ...base, serializedBytes: guess };
    const measured = utf8ByteLength(JSON.stringify(candidate));
    if (measured === guess) return candidate;
    guess = measured;
  }
  const finalCandidate: SurfaceAgentContextList = { ...base, serializedBytes: guess };
  return { ...finalCandidate, serializedBytes: utf8ByteLength(JSON.stringify(finalCandidate)) };
}

/**
 * Builds a multi-surface agent context view within an exact total serialized JSON UTF-8 byte budget,
 * prioritizing `ownSurfaceId` first and recording any omitted surface IDs in `omittedSurfaceIds`.
 */
export function buildSurfaceAgentContextList(params: BuildSurfaceAgentContextListParams): SurfaceAgentContextList {
  const maxTotalBytes = Math.max(512, params.maxTotalBytes ?? DEFAULT_MAX_LIST_BYTES);
  const maxEntryBytes = Math.min(params.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES, maxTotalBytes - 128);
  const ownSurfaceId = params.ownSurfaceId ?? null;

  const ordered = [...params.items].sort((a, b) => {
    const aBound = ownSurfaceId !== null && a.identity.surfaceId === ownSurfaceId ? 0 : 1;
    const bBound = ownSurfaceId !== null && b.identity.surfaceId === ownSurfaceId ? 0 : 1;
    return aBound - bBound;
  });

  const kept: SurfaceAgentContextEntry[] = [];
  const omittedIds: string[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    const remainingIds = ordered.slice(i + 1).map((x) => x.identity.surfaceId);
    const probeEmpty = stabilizeListBytes({
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      ownSurfaceId,
      surfaces: kept,
      omittedSurfaceIds: [...omittedIds, item.identity.surfaceId, ...remainingIds],
      truncated: true,
    });
    const headroom = maxTotalBytes - probeEmpty.serializedBytes;
    if (headroom < 512) {
      omittedIds.push(item.identity.surfaceId);
      continue;
    }
    const built = tryBuildSurfaceAgentContext({
      ...item,
      ownSurfaceId,
      maxBytes: Math.min(maxEntryBytes, headroom),
    });
    if (!built.ok) {
      omittedIds.push(item.identity.surfaceId);
      continue;
    }
    const candidateList = stabilizeListBytes({
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      ownSurfaceId,
      surfaces: [...kept, built.entry],
      omittedSurfaceIds: omittedIds,
      truncated: omittedIds.length > 0 || built.entry.stateTruncated || built.entry.sourceTruncated,
    });
    if (candidateList.serializedBytes <= maxTotalBytes) {
      kept.push(built.entry);
    } else {
      omittedIds.push(item.identity.surfaceId);
    }
  }

  return stabilizeListBytes({
    untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
    ownSurfaceId,
    surfaces: kept,
    omittedSurfaceIds: omittedIds,
    truncated:
      omittedIds.length > 0 || kept.some((entry) => entry.stateTruncated || entry.sourceTruncated),
  });
}

// ---- Pure Scope & Turn-Bound Access Resolver for Agent Tools ----

export interface ResolveAgentSurfaceAccessParams {
  readonly mode: "read" | "write";
  readonly scopeId?: string;
  readonly requestedSurfaceId?: string | null;
  readonly boundSurface: SurfaceIdentity | null;
  readonly lookupInScope: (surfaceId: string) => SurfaceIdentity | null | undefined;
}

export type ResolveAgentSurfaceAccessOutcome =
  | { readonly ok: true; readonly identity: SurfaceIdentity }
  | {
      readonly ok: false;
      readonly code: "FORBIDDEN" | "SURFACE_NOT_FOUND" | "MISSING_SURFACE_ID";
      readonly error: string;
    };

/**
 * Pure scope/target access guard for agent surface tools:
 * - `"write"` is permitted ONLY on `boundSurface` (and within `scopeId` when given); an agent turn
 *   cannot mutate unbound surfaces in the channel merely by naming their ID.
 * - `"read"` allows reading `boundSurface` (default when `requestedSurfaceId` is omitted) or any
 *   surface returned by the host's `lookupInScope` within the same `scopeId`.
 */
export function resolveAgentSurfaceAccess(
  params: ResolveAgentSurfaceAccessParams,
): ResolveAgentSurfaceAccessOutcome {
  const reqId = typeof params.requestedSurfaceId === "string" ? params.requestedSurfaceId.trim() : "";

  if (params.mode === "write") {
    if (!params.boundSurface) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: "No writable surface is bound to this agent turn",
      };
    }
    if (params.scopeId !== undefined && params.boundSurface.scopeId !== params.scopeId) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Bound surface "${params.boundSurface.surfaceId}" belongs to a different scope`,
      };
    }
    if (reqId.length > 0 && reqId !== params.boundSurface.surfaceId) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Turn is bound to surface "${params.boundSurface.surfaceId}"; writing "${reqId}" is forbidden`,
      };
    }
    return { ok: true, identity: cloneSurfaceIdentity(params.boundSurface) };
  }

  // `mode === "read"`
  if (!reqId) {
    if (!params.boundSurface) {
      return {
        ok: false,
        code: "MISSING_SURFACE_ID",
        error: "surfaceId is required when no surface is bound to the current turn",
      };
    }
    if (params.scopeId !== undefined && params.boundSurface.scopeId !== params.scopeId) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Bound surface "${params.boundSurface.surfaceId}" belongs to a different scope`,
      };
    }
    return { ok: true, identity: cloneSurfaceIdentity(params.boundSurface) };
  }

  if (params.boundSurface && params.boundSurface.surfaceId === reqId) {
    if (params.scopeId !== undefined && params.boundSurface.scopeId !== params.scopeId) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Surface "${reqId}" belongs to a different scope`,
      };
    }
    return { ok: true, identity: cloneSurfaceIdentity(params.boundSurface) };
  }

  const found = params.lookupInScope(reqId);
  if (!found) {
    return {
      ok: false,
      code: "SURFACE_NOT_FOUND",
      error: `Surface "${reqId}" was not found in scope`,
    };
  }
  if (params.scopeId !== undefined && found.scopeId !== params.scopeId) {
    return {
      ok: false,
      code: "FORBIDDEN",
      error: `Surface "${reqId}" belongs to scope "${found.scopeId}", outside authorized scope "${params.scopeId}"`,
    };
  }
  return { ok: true, identity: cloneSurfaceIdentity(found) };
}
