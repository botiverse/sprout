import { MAX_RECENT_ENTRIES, PROTOCOL_VERSION } from "./constants.js";
import { getLockedStates } from "./schema.js";
import type {
  PerUserStateSpec,
  ReadRule,
  SharedOpLogEntry,
  SharedSchema,
  SharedSnapshot,
  StoredCounterState,
  StoredFieldState,
  StoredListState,
  StoredPerUserState,
  StoredSetState,
  StoredStageState,
  ViewerContext,
  ViewerOpEvent,
  ViewerPerUserEntry,
  ViewerPerUserState,
  ViewerSnapshot,
  ViewerStateValue,
} from "./types.js";
import {
  compareCodePoints,
  formatCanonicalPrimitive,
  isPlainObject,
  setOwnProp,
} from "./value.js";

/**
 * Returns `true` when the Sprout contains viewer-specific state (`perUser` `mine`
 * or any `read` rule other than `"all"`), meaning a single shared static snapshot
 * MUST NOT be cached or served across different recipients.
 */
export function hasPersonalizedVisibility(schema: SharedSchema): boolean {
  if (!isPlainObject(schema)) return false;
  for (const spec of Object.values(schema)) {
    if (!isPlainObject(spec)) continue;
    if (spec.kind === "perUser") return true;
    if (spec.kind !== "stage") {
      const read: ReadRule = spec.read ?? "all";
      if (read !== "all") return true;
    }
  }
  return false;
}

export interface HostTransparencySummary {
  /** `"all"` when every member-writable interactive state is anonymous; `"mixed"` when some record identity; `"none"` otherwise (Issue #35). */
  readonly anonymityScope: "all" | "mixed" | "none";
  readonly anonymousStates: readonly string[];
  readonly nonAnonymousStates: readonly string[];
  readonly hasAfterClose: boolean;
  readonly hasOwnOnly: boolean;
  readonly hasAuthorOnly: boolean;
}

/**
 * Single-source-of-truth host transparency analyzer (fixes Issue #35: an unused decoy
 * anonymous `perUser` state can never spoof card-wide anonymity when another member-writable
 * or `perUser` state records user identities).
 */
export function deriveHostTransparency(schema: SharedSchema): HostTransparencySummary {
  const anonymousStates: string[] = [];
  const nonAnonymousStates: string[] = [];
  let hasMemberWritableNonAnon = false;
  let hasAfterClose = false;
  let hasOwnOnly = false;
  let hasAuthorOnly = false;

  if (isPlainObject(schema)) {
    for (const key of Object.keys(schema).sort(compareCodePoints)) {
      const spec = schema[key];
      if (!isPlainObject(spec) || spec.kind === "stage") continue;
      const read: ReadRule = spec.read ?? "all";
      if (read === "afterClose") hasAfterClose = true;
      else if (read === "own") hasOwnOnly = true;
      else if (read === "author") hasAuthorOnly = true;

      if (spec.kind === "perUser") {
        if (spec.anonymous === true) {
          anonymousStates.push(key);
        } else {
          nonAnonymousStates.push(key);
          hasMemberWritableNonAnon = true;
        }
      } else {
        nonAnonymousStates.push(key);
        if (spec.write !== "author" && spec.write !== "agent") {
          hasMemberWritableNonAnon = true;
        }
      }
    }
  }

  const anonymityScope: "all" | "mixed" | "none" =
    anonymousStates.length === 0
      ? "none"
      : !hasMemberWritableNonAnon
        ? "all"
        : "mixed";

  return {
    anonymityScope,
    anonymousStates,
    nonAnonymousStates,
    hasAfterClose,
    hasOwnOnly,
    hasAuthorOnly,
  };
}

/**
 * Precomputes canonical per-value counts for a `perUser` state once per op so servers can
 * pass `precomputedCounts` to `projectEventForViewer` across M channel recipients in O(N + M)
 * instead of O(M * N) (Issue #30).
 */
export function buildPerUserCounts(stored: StoredPerUserState): Record<string, number> {
  const countsMap = new Map<string, number>();
  for (const [, entry] of Object.entries(stored.entries)) {
    const bucket = formatCanonicalPrimitive(entry.value);
    countsMap.set(bucket, (countsMap.get(bucket) ?? 0) + 1);
  }
  const counts: Record<string, number> = {};
  for (const k of Array.from(countsMap.keys()).sort(compareCodePoints)) {
    setOwnProp(counts, k, countsMap.get(k)!);
  }
  return counts;
}

function projectPerUserState(
  stateName: string,
  spec: PerUserStateSpec,
  stored: StoredPerUserState,
  isLocked: boolean,
  viewer: ViewerContext,
): ViewerPerUserState {
  const read: ReadRule = spec.read ?? "all";
  const anonymous = spec.anonymous === true;
  const aggregate = spec.aggregate ?? "none";
  const entriesMode = spec.entries ?? "none";

  const myKey =
    anonymous
      ? viewer.viewerAnonKeys && Object.hasOwn(viewer.viewerAnonKeys, stateName)
        ? viewer.viewerAnonKeys[stateName]
        : undefined
      : viewer.viewerId;
  const myEntry = myKey && Object.hasOwn(stored.entries, myKey) ? stored.entries[myKey] : undefined;
  const mine = myEntry ? myEntry.value : null;

  const entryPairs = Object.entries(stored.entries);
  const total = entryPairs.length;

  // P1-13: `read: "own"` hides other users' submissions AND aggregate counts (preventing
  // free-text/choice leakage via `counts`). `read: "author"` exposes aggregate counts when
  // `aggregate: "count"` while hiding individual entries from non-authors.
  const canSeeCounts =
    aggregate === "count" &&
    (read === "all" || read === "author" || (read === "afterClose" && isLocked));

  const canSeeEntries =
    entriesMode !== "none" &&
    (read === "all" ||
      (read === "author" && viewer.isAuthor) ||
      (read === "afterClose" && isLocked));

  const counts = canSeeCounts ? buildPerUserCounts(stored) : undefined;

  let entries: ViewerPerUserEntry[] | undefined;
  if (canSeeEntries) {
    if (anonymous) {
      // Strip userId, seq, and updatedAt completely; sort by canonical value in Unicode
      // code-point order so chronological submission order cannot be correlated with timeline.
      const slice =
        entriesMode === "recent"
          ? entryPairs
              .slice()
              .sort(([, a], [, b]) => b.seq - a.seq)
              .slice(0, MAX_RECENT_ENTRIES)
          : entryPairs;

      entries = slice
        .map(([, entry]): ViewerPerUserEntry => ({ value: entry.value }))
        .sort((a, b) =>
          compareCodePoints(formatCanonicalPrimitive(a.value), formatCanonicalPrimitive(b.value)),
        );
    } else {
      const sorted = entryPairs
        .map(([key, entry]): ViewerPerUserEntry => ({
          userId: key,
          value: entry.value,
          seq: entry.seq,
          updatedAt: entry.updatedAt,
        }))
        .sort(
          (a, b) => (b.seq ?? 0) - (a.seq ?? 0) || compareCodePoints(a.userId ?? "", b.userId ?? ""),
        );

      entries = entriesMode === "recent" ? sorted.slice(0, MAX_RECENT_ENTRIES) : sorted;
    }
  }

  return {
    kind: "perUser",
    mine,
    total,
    ...(counts !== undefined ? { counts } : {}),
    ...(entries !== undefined ? { entries } : {}),
    seq: stored.seq,
  };
}

function canReadNonPerUser(read: ReadRule, isLocked: boolean, isAuthor: boolean): boolean {
  if (read === "all") return true;
  if (read === "author") return isAuthor;
  if (read === "afterClose") return isLocked;
  // `own` on a shared non-perUser state only exposes to the author; others see redacted.
  return isAuthor;
}

/**
 * Server-side visibility filter. Produces the exact `ViewerSnapshot` that
 * `viewer` is authorized to receive. Clients MUST NEVER be trusted to hide data.
 */
export function projectSnapshotForViewer(
  schema: SharedSchema,
  snapshot: SharedSnapshot,
  viewer: ViewerContext,
): ViewerSnapshot {
  if (!isPlainObject(schema) || !isPlainObject(snapshot) || !isPlainObject(snapshot.states) || !isPlainObject(viewer)) {
    return {
      protocolVersion: PROTOCOL_VERSION,
      seq: 0,
      lockedStates: [],
      states: {},
    };
  }
  const lockedStates = getLockedStates(schema, snapshot);
  const lockedSet = new Set(lockedStates);
  const states: Record<string, ViewerStateValue> = {};

  for (const key of Object.keys(schema).sort(compareCodePoints)) {
    const spec = schema[key]!;
    const stored = Object.hasOwn(snapshot.states, key) ? snapshot.states[key] : undefined;
    if (!stored || stored.kind !== spec.kind) continue;

    switch (spec.kind) {
      case "perUser":
        setOwnProp(
          states,
          key,
          projectPerUserState(
            key,
            spec,
            stored as StoredPerUserState,
            lockedSet.has(key),
            viewer,
          ),
        );
        break;

      case "field": {
        const s = stored as StoredFieldState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        setOwnProp(
          states,
          key,
          visible
            ? { kind: "field", value: s.value, seq: s.seq, updatedBy: s.updatedBy }
            : { kind: "field", value: null, seq: s.seq, updatedBy: null, redacted: true },
        );
        break;
      }

      case "set": {
        const s = stored as StoredSetState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        setOwnProp(
          states,
          key,
          visible
            ? { kind: "set", items: [...s.items], seq: s.seq }
            : { kind: "set", items: [], seq: s.seq, redacted: true },
        );
        break;
      }

      case "list": {
        const s = stored as StoredListState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        setOwnProp(
          states,
          key,
          visible
            ? { kind: "list", items: [...s.items], seq: s.seq }
            : { kind: "list", items: [], seq: s.seq, redacted: true },
        );
        break;
      }

      case "counter": {
        const s = stored as StoredCounterState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        setOwnProp(
          states,
          key,
          visible
            ? { kind: "counter", value: s.value, seq: s.seq }
            : { kind: "counter", value: 0, seq: s.seq, redacted: true },
        );
        break;
      }

      case "stage": {
        const s = stored as StoredStageState;
        setOwnProp(states, key, {
          kind: "stage",
          current: s.current,
          seq: s.seq,
          updatedBy: s.updatedBy,
        });
        break;
      }
    }
  }

  return {
    protocolVersion: PROTOCOL_VERSION,
    seq: snapshot.seq,
    lockedStates,
    states,
  };
}

/**
 * Per-recipient server broadcast filter for committed `SharedOpLogEntry` events.
 *
 * Privacy invariants:
 * - Hidden (`own` / `author` / `afterClose` open / `entries: "none"`) states never leak op payloads.
 * - `anonymous: true` states NEVER broadcast individual `op` events to other viewers (even when
 *   `entries !== "none"`): non-self viewers receive ONLY `summary` (`total` + optional `counts`),
 *   so live broadcasts never defeat snapshot value-sorting anonymization.
 *   Note: when `anonymous: true` is paired with `read: "all"` and `aggregate: "count"`, live
 *   count deltas still reflect real-time tallies; pair with `read: "afterClose"` for blind voting
 *   resistant to real-time observation.
 *
 * @param eventActorKey Server-only opaque dedup key for anonymous `perUser` ops (used only to
 *   recognize the sender for `self_confirmed`; never included in the returned event).
 */
export function projectEventForViewer(
  schema: SharedSchema,
  snapshotAfter: SharedSnapshot,
  event: SharedOpLogEntry,
  viewer: ViewerContext,
  eventActorKey?: string,
  precomputedCounts?: Readonly<Record<string, number>>,
): ViewerOpEvent {
  if (
    !isPlainObject(schema) ||
    !isPlainObject(snapshotAfter) ||
    !isPlainObject(event) ||
    !isPlainObject(viewer) ||
    typeof event.state !== "string" ||
    !Object.hasOwn(schema, event.state)
  ) {
    return {
      kind: "redacted",
      seq: isPlainObject(event) && typeof event.seq === "number" ? event.seq : 0,
      state: isPlainObject(event) && typeof event.state === "string" ? event.state : "",
    };
  }

  const spec = schema[event.state]!;
  const lockedSet = new Set(getLockedStates(schema, snapshotAfter));
  const isLocked = lockedSet.has(event.state);

  if (spec.kind === "stage") {
    return {
      kind: "op",
      seq: event.seq,
      opId: event.opId,
      timestamp: event.timestamp,
      state: event.state,
      actorId: event.actorId,
      op: event.op,
    };
  }

  if (spec.kind !== "perUser") {
    const visible = canReadNonPerUser(spec.read ?? "all", isLocked, viewer.isAuthor);
    if (!visible) {
      return { kind: "redacted", seq: event.seq, state: event.state };
    }
    return {
      kind: "op",
      seq: event.seq,
      opId: event.opId,
      timestamp: event.timestamp,
      state: event.state,
      actorId: event.actorId,
      op: event.op,
      ...(event.generatedItemId !== undefined ? { generatedItemId: event.generatedItemId } : {}),
      ...(event.rebalanced === true ? { rebalanced: true } : {}),
    };
  }

  // `perUser` event projection:
  const stored = Object.hasOwn(snapshotAfter.states, event.state)
    ? (snapshotAfter.states[event.state] as StoredPerUserState | undefined)
    : undefined;
  const total = stored ? Object.keys(stored.entries).length : 0;
  const read: ReadRule = spec.read ?? "all";
  const anonymous = spec.anonymous === true;
  const aggregate = spec.aggregate ?? "none";
  const entriesMode = spec.entries ?? "none";

  const viewerAnonKey =
    anonymous && viewer.viewerAnonKeys && Object.hasOwn(viewer.viewerAnonKeys, event.state)
      ? viewer.viewerAnonKeys[event.state]
      : undefined;
  const isSelf = anonymous
    ? Boolean(eventActorKey && viewerAnonKey && eventActorKey === viewerAnonKey)
    : event.actorId !== null && event.actorId === viewer.viewerId;

  const canSeeCounts =
    aggregate === "count" &&
    (read === "all" || read === "author" || (read === "afterClose" && isLocked));
  const counts =
    canSeeCounts && stored
      ? precomputedCounts !== undefined
        ? { ...precomputedCounts }
        : buildPerUserCounts(stored)
      : undefined;

  if (isSelf) {
    return {
      kind: "self_confirmed",
      seq: event.seq,
      opId: event.opId,
      state: event.state,
      op: event.op,
      total,
      ...(counts !== undefined ? { counts } : {}),
    };
  }

  // Anonymous states NEVER emit individual `op` events to other viewers.
  if (!anonymous) {
    const canSeeIndividualOps =
      entriesMode !== "none" &&
      (read === "all" ||
        (read === "author" && viewer.isAuthor) ||
        (read === "afterClose" && isLocked));
    if (canSeeIndividualOps) {
      return {
        kind: "op",
        seq: event.seq,
        opId: event.opId,
        timestamp: event.timestamp,
        state: event.state,
        actorId: event.actorId,
        op: event.op,
      };
    }
  }

  // Anonymous or restricted (`own` / `afterClose` open / non-author `author` / `entries: "none"`):
  // emit ONLY aggregate summary (never the actor's op or individual submission payload).
  return {
    kind: "summary",
    seq: event.seq,
    state: event.state,
    total,
    ...(counts !== undefined ? { counts } : {}),
  };
}
