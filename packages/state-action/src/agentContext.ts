import type { AuthoritativeStateEngine } from "./coordinator";
import { sanitizeAndCanonicalizeJson, utf8ByteLength } from "./coordinator";
import type { JsonObject, StateDenialCode, SurfaceIdentity } from "./types";

const DEFAULT_MAX_ENTRY_BYTES = 16_384;
const DEFAULT_MAX_LIST_BYTES = 32_768;
const DEFAULT_MAX_STATE_BYTES = 8_192;
const DEFAULT_MAX_SOURCE_CHARS = 8_192;
const MAX_OMITTED_SAMPLE_ITEMS = 64;

export interface BuildSurfaceAgentContextParams {
  /**
   * Optional authoritative engine + `actorId`: when provided, reads state via `engine.readSnapshot`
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
   * including all JSON string escapes, keys, omission metadata, and wrapper fields.
   * Never silently increased: if even the minimum required metadata envelope cannot fit, returns `LIMIT_EXCEEDED`.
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
  /** Bounded sample of omitted state keys that fit within `maxBytes`. */
  readonly omittedStateKeys: readonly string[];
  /** Exact total count of omitted state keys (including any key names trimmed from `omittedStateKeys`). */
  readonly omittedStateKeyCount: number;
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
  /**
   * Hard cap on `utf8ByteLength(JSON.stringify(result))` across the entire list envelope.
   * Never silently increased: if even the minimum list envelope cannot fit, returns `LIMIT_EXCEEDED`.
   */
  readonly maxTotalBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface SurfaceAgentContextList {
  readonly untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA";
  readonly ownSurfaceId: string | null;
  readonly surfaces: readonly SurfaceAgentContextEntry[];
  /** Bounded sample of omitted surface IDs that fit within `maxTotalBytes`. */
  readonly omittedSurfaceIds: readonly string[];
  /** Exact total count of omitted surfaces (including any IDs trimmed from `omittedSurfaceIds`). */
  readonly omittedSurfaceCount: number;
  readonly truncated: boolean;
  /** Exact UTF-8 byte length of `JSON.stringify(list)`. */
  readonly serializedBytes: number;
}

export type BuildSurfaceAgentContextListOutcome =
  | { readonly ok: true; readonly list: SurfaceAgentContextList }
  | { readonly ok: false; readonly code: StateDenialCode; readonly message: string };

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
  for (let i = 0; i < 8; i += 1) {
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
 * - Strictly honors `maxBytes` on the **final serialized JSON UTF-8 byte length** (including JSON
 *   escapes, omission metadata, and wrapper fields), bounding `omittedStateKeys` alongside exact
 *   `omittedStateKeyCount` and failing closed with `LIMIT_EXCEEDED` if even the minimum envelope cannot fit.
 */
export function tryBuildSurfaceAgentContext(
  params: BuildSurfaceAgentContextParams,
): BuildSurfaceAgentContextOutcome {
  const maxTotalBytes = params.maxBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  if (typeof maxTotalBytes !== "number" || !Number.isFinite(maxTotalBytes) || maxTotalBytes < 1) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `maxBytes must be a positive finite byte budget (got ${String(params.maxBytes)})`,
    };
  }
  const maxTotalInt = Math.floor(maxTotalBytes);
  if (maxTotalInt < 1) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `maxBytes (${maxTotalBytes}) cannot fit a JSON object`,
    };
  }

  const cleanIdentity = cloneSurfaceIdentity(params.identity);
  const requestedStateCap = params.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES;
  const maxStateBytes = Math.max(2, Math.min(Math.floor(requestedStateCap), maxTotalInt));
  const maxSourceChars = Math.max(0, Math.floor(params.maxSourceChars ?? DEFAULT_MAX_SOURCE_CHARS));

  let stateRevision = params.stateRevision ?? 0;
  let updatedByActor: string | null = params.updatedByActor ?? null;
  let rawState: JsonObject = {};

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

  const makeEntry = (
    stateObj: JsonObject,
    omittedKeysSample: readonly string[],
    omittedKeyCount: number,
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
      omittedStateKeys: omittedKeysSample,
      omittedStateKeyCount: omittedKeyCount,
      source: src,
      sourceTruncated: srcTrunc,
      omittedSourceChars: srcOmitted,
    });

  // Pre-flight check: verify the bare minimum envelope (empty state, empty omitted sample, minimal source) can fit in `maxTotalInt`!
  const totalRawKeys = Object.keys(rawState).length;
  const minSourceValue = fullSource !== null ? "" : null;
  const minimumEnvelope = makeEntry(
    {},
    [],
    totalRawKeys,
    totalRawKeys > 0,
    minSourceValue,
    fullSource !== null && totalSourceCps > 0,
    totalSourceCps,
  );
  if (minimumEnvelope.serializedBytes > maxTotalInt) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `Minimum surface context envelope (${minimumEnvelope.serializedBytes} UTF-8 bytes) exceeds maxBytes (${maxTotalInt})`,
    };
  }

  const charCappedSource = fullSource !== null ? safeCodePointPrefix(fullSource, maxSourceChars) : null;
  const packedState = packStateEntriesWithinBytes(rawState, maxStateBytes);
  const allOmittedSet = new Set<string>(packedState.omittedKeys);
  let mutableState: Record<string, JsonObject[string]> = { ...packedState.state };
  const sortedKeptKeys = Object.keys(mutableState).sort();

  let currentSource = charCappedSource ? charCappedSource.slice : null;
  let omittedSourceChars = charCappedSource ? charCappedSource.omittedChars : 0;
  let sourceTruncated = omittedSourceChars > 0;

  const fitOmittedKeySample = (
    stateObj: JsonObject,
    allOmittedSorted: readonly string[],
    src: string | null,
    srcTrunc: boolean,
    srcOmitted: number,
  ): SurfaceAgentContextEntry => {
    const count = allOmittedSorted.length;
    const stateTrunc = count > 0;
    const cappedCandidates = allOmittedSorted.slice(0, MAX_OMITTED_SAMPLE_ITEMS);
    const fullSampleEntry = makeEntry(stateObj, cappedCandidates, count, stateTrunc, src, srcTrunc, srcOmitted);
    if (fullSampleEntry.serializedBytes <= maxTotalInt || cappedCandidates.length === 0) {
      return fullSampleEntry;
    }
    let lo = 0;
    let hi = cappedCandidates.length - 1;
    let best = makeEntry(stateObj, [], count, stateTrunc, src, srcTrunc, srcOmitted);
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const probe = makeEntry(
        stateObj,
        cappedCandidates.slice(0, mid),
        count,
        stateTrunc,
        src,
        srcTrunc,
        srcOmitted,
      );
      if (probe.serializedBytes <= maxTotalInt) {
        best = probe;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  let allOmittedSorted = Array.from(allOmittedSet).sort();
  let entry = fitOmittedKeySample(
    mutableState,
    allOmittedSorted,
    currentSource,
    sourceTruncated,
    omittedSourceChars,
  );

  // Step 1: If final serialized JSON exceeds `maxTotalInt`, trim `source` first to fit exact byte budget.
  if (entry.serializedBytes > maxTotalInt && currentSource !== null && currentSource.length > 0) {
    const emptySourceEntry = makeEntry(
      mutableState,
      [],
      allOmittedSorted.length,
      allOmittedSorted.length > 0,
      "",
      true,
      totalSourceCps,
    );
    const availableForSourceJson = maxTotalInt - emptySourceEntry.serializedBytes + 2; // +2 for `""`
    const fitted = fitCodePointsToJsonBytes(currentSource, totalSourceCps, availableForSourceJson);
    currentSource = fitted.slice;
    omittedSourceChars = fitted.omittedChars;
    sourceTruncated = sourceTruncated || fitted.truncated;
    entry = fitOmittedKeySample(
      mutableState,
      allOmittedSorted,
      currentSource,
      sourceTruncated,
      omittedSourceChars,
    );
  }

  // Step 2: If still over `maxTotalInt`, drop `state` keys from the tail while bounding `omittedStateKeys` sample!
  while (entry.serializedBytes > maxTotalInt && sortedKeptKeys.length > 0) {
    const droppedKey = sortedKeptKeys.pop()!;
    delete mutableState[droppedKey];
    allOmittedSet.add(droppedKey);
    allOmittedSorted = Array.from(allOmittedSet).sort();
    entry = fitOmittedKeySample(
      mutableState,
      allOmittedSorted,
      currentSource,
      sourceTruncated,
      omittedSourceChars,
    );
  }

  // Final hard invariant check: NEVER return an oversized entry!
  const finalBytes = utf8ByteLength(JSON.stringify(entry));
  if (entry.serializedBytes !== finalBytes || finalBytes > maxTotalInt) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `Serialized surface context entry (${finalBytes} UTF-8 bytes) exceeds maxBytes (${maxTotalInt})`,
    };
  }

  return { ok: true, entry };
}

/**
 * Convenience wrapper returning `SurfaceAgentContextEntry` directly (throwing `RangeError` if
 * authorization, generation, or `maxBytes` rejects — use `tryBuildSurfaceAgentContext` for Result-style handling).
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
  for (let i = 0; i < 8; i += 1) {
    const candidate: SurfaceAgentContextList = { ...base, serializedBytes: guess };
    const measured = utf8ByteLength(JSON.stringify(candidate));
    if (measured === guess) return candidate;
    guess = measured;
  }
  const finalCandidate: SurfaceAgentContextList = { ...base, serializedBytes: guess };
  return { ...finalCandidate, serializedBytes: utf8ByteLength(JSON.stringify(finalCandidate)) };
}

/**
 * Result-style multi-surface agent context builder enforcing an exact total serialized JSON UTF-8 byte cap:
 * - Never silently increases `maxTotalBytes`;
 * - Prioritizes `ownSurfaceId` first;
 * - Bounds `omittedSurfaceIds` alongside exact `omittedSurfaceCount` so omission metadata itself can never
 *   push the final JSON past `maxTotalBytes`;
 * - Fails closed with `LIMIT_EXCEEDED` if even the minimum list envelope cannot fit in `maxTotalBytes`.
 */
export function tryBuildSurfaceAgentContextList(
  params: BuildSurfaceAgentContextListParams,
): BuildSurfaceAgentContextListOutcome {
  const rawMaxTotal = params.maxTotalBytes ?? DEFAULT_MAX_LIST_BYTES;
  if (typeof rawMaxTotal !== "number" || !Number.isFinite(rawMaxTotal) || rawMaxTotal < 1) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `maxTotalBytes must be a positive finite byte budget (got ${String(params.maxTotalBytes)})`,
    };
  }
  const maxTotalBytes = Math.floor(rawMaxTotal);
  const rawMaxEntry = params.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxEntryBytes =
    typeof rawMaxEntry === "number" && Number.isFinite(rawMaxEntry) && rawMaxEntry >= 1
      ? Math.min(Math.floor(rawMaxEntry), maxTotalBytes)
      : maxTotalBytes;
  const ownSurfaceId = params.ownSurfaceId ?? null;

  const ordered = [...params.items].sort((a, b) => {
    const aBound = ownSurfaceId !== null && a.identity.surfaceId === ownSurfaceId ? 0 : 1;
    const bBound = ownSurfaceId !== null && b.identity.surfaceId === ownSurfaceId ? 0 : 1;
    return aBound - bBound;
  });

  // Verify the minimum required list envelope can fit in `maxTotalBytes` before packing!
  const minEmptyList = stabilizeListBytes({
    untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
    ownSurfaceId,
    surfaces: [],
    omittedSurfaceIds: [],
    omittedSurfaceCount: ordered.length,
    truncated: ordered.length > 0,
  });
  if (minEmptyList.serializedBytes > maxTotalBytes) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `Minimum surface context list envelope (${minEmptyList.serializedBytes} UTF-8 bytes) exceeds maxTotalBytes (${maxTotalBytes})`,
    };
  }

  const kept: SurfaceAgentContextEntry[] = [];
  const omittedAllIds: string[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    const remainingAfterCurrent = ordered.length - i - 1;
    const skeletonWithoutCurrent = stabilizeListBytes({
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      ownSurfaceId,
      surfaces: kept,
      omittedSurfaceIds: [],
      omittedSurfaceCount: omittedAllIds.length + 1 + remainingAfterCurrent,
      truncated: true,
    });
    const headroom = maxTotalBytes - skeletonWithoutCurrent.serializedBytes;
    if (headroom < 64) {
      omittedAllIds.push(item.identity.surfaceId);
      continue;
    }
    const built = tryBuildSurfaceAgentContext({
      ...item,
      ownSurfaceId,
      maxBytes: Math.min(maxEntryBytes, headroom),
    });
    if (!built.ok) {
      omittedAllIds.push(item.identity.surfaceId);
      continue;
    }
    const worstCaseRemainingOmitted = omittedAllIds.length + remainingAfterCurrent;
    const candidateSkeleton = stabilizeListBytes({
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      ownSurfaceId,
      surfaces: [...kept, built.entry],
      omittedSurfaceIds: [],
      omittedSurfaceCount: worstCaseRemainingOmitted,
      truncated: worstCaseRemainingOmitted > 0 || built.entry.stateTruncated || built.entry.sourceTruncated,
    });
    if (candidateSkeleton.serializedBytes <= maxTotalBytes) {
      kept.push(built.entry);
    } else {
      omittedAllIds.push(item.identity.surfaceId);
    }
  }

  const omittedCount = omittedAllIds.length;
  const anyTruncated =
    omittedCount > 0 || kept.some((entry) => entry.stateTruncated || entry.sourceTruncated);
  const cappedIdCandidates = omittedAllIds.slice(0, MAX_OMITTED_SAMPLE_ITEMS);

  let list = stabilizeListBytes({
    untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
    ownSurfaceId,
    surfaces: kept,
    omittedSurfaceIds: cappedIdCandidates,
    omittedSurfaceCount: omittedCount,
    truncated: anyTruncated,
  });

  if (list.serializedBytes > maxTotalBytes && cappedIdCandidates.length > 0) {
    let lo = 0;
    let hi = cappedIdCandidates.length - 1;
    let best = stabilizeListBytes({
      untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
      ownSurfaceId,
      surfaces: kept,
      omittedSurfaceIds: [],
      omittedSurfaceCount: omittedCount,
      truncated: anyTruncated,
    });
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const probe = stabilizeListBytes({
        untrustedDataNotice: "UNTRUSTED_GUEST_STATE_DATA",
        ownSurfaceId,
        surfaces: kept,
        omittedSurfaceIds: cappedIdCandidates.slice(0, mid),
        omittedSurfaceCount: omittedCount,
        truncated: anyTruncated,
      });
      if (probe.serializedBytes <= maxTotalBytes) {
        best = probe;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    list = best;
  }

  const finalListBytes = utf8ByteLength(JSON.stringify(list));
  if (list.serializedBytes !== finalListBytes || finalListBytes > maxTotalBytes) {
    return {
      ok: false,
      code: "LIMIT_EXCEEDED",
      message: `Serialized surface context list (${finalListBytes} UTF-8 bytes) exceeds maxTotalBytes (${maxTotalBytes})`,
    };
  }

  return { ok: true, list };
}

/**
 * Builds a multi-surface agent context view within an exact total serialized JSON UTF-8 byte budget,
 * prioritizing `ownSurfaceId` first, bounding `omittedSurfaceIds` alongside exact `omittedSurfaceCount`,
 * and throwing `RangeError` if `maxTotalBytes` cannot fit even the minimum required list envelope.
 */
export function buildSurfaceAgentContextList(params: BuildSurfaceAgentContextListParams): SurfaceAgentContextList {
  const res = tryBuildSurfaceAgentContextList(params);
  if (!res.ok) {
    throw new RangeError(`${res.code}: ${res.message}`);
  }
  return res.list;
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
 * - `"read"` allows reading `boundSurface` (default ONLY when `requestedSurfaceId` is omitted:
 *   `undefined` or `null`) or any surface returned by the host's `lookupInScope` within `scopeId`.
 * - Opaque identifiers are matched verbatim without `.trim()` normalization; an explicitly empty
 *   string (`""`) is rejected rather than silently resolving to `boundSurface`.
 */
export function resolveAgentSurfaceAccess(
  params: ResolveAgentSurfaceAccessParams,
): ResolveAgentSurfaceAccessOutcome {
  const hasExplicitId = params.requestedSurfaceId !== undefined && params.requestedSurfaceId !== null;
  const reqId = hasExplicitId ? params.requestedSurfaceId : null;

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
    if (reqId !== null) {
      if (reqId.length === 0) {
        return {
          ok: false,
          code: "MISSING_SURFACE_ID",
          error: "requestedSurfaceId must not be an empty string",
        };
      }
      if (reqId !== params.boundSurface.surfaceId) {
        return {
          ok: false,
          code: "FORBIDDEN",
          error: `Turn is bound to surface "${params.boundSurface.surfaceId}"; writing "${reqId}" is forbidden`,
        };
      }
    }
    return { ok: true, identity: cloneSurfaceIdentity(params.boundSurface) };
  }

  // `mode === "read"`
  if (reqId === null) {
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

  if (reqId.length === 0) {
    return {
      ok: false,
      code: "MISSING_SURFACE_ID",
      error: "requestedSurfaceId must not be an empty string",
    };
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
