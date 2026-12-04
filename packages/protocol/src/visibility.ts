import { MAX_RECENT_ENTRIES, PROTOCOL_VERSION } from "./constants.js";
import { getLockedStates } from "./schema.js";
import type {
  PerUserStateSpec,
  ReadRule,
  SharedSchema,
  SharedSnapshot,
  StoredCounterState,
  StoredFieldState,
  StoredListState,
  StoredPerUserState,
  StoredSetState,
  StoredStageState,
  ViewerContext,
  ViewerPerUserEntry,
  ViewerPerUserState,
  ViewerSnapshot,
  ViewerStateValue,
} from "./types.js";

/**
 * Returns `true` when the Sprout contains viewer-specific state (`perUser` `mine`
 * or any `read` rule other than `"all"`), meaning a single shared static snapshot
 * MUST NOT be cached or served across different recipients.
 */
export function hasPersonalizedVisibility(schema: SharedSchema): boolean {
  for (const spec of Object.values(schema)) {
    if (spec.kind === "perUser") return true;
    if (spec.kind !== "stage") {
      const read: ReadRule = spec.read ?? "all";
      if (read !== "all") return true;
    }
  }
  return false;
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

  const myKey = anonymous ? viewer.viewerAnonKeys?.[stateName] : viewer.viewerId;
  const myEntry = myKey && Object.hasOwn(stored.entries, myKey) ? stored.entries[myKey] : undefined;
  const mine = myEntry ? myEntry.value : null;

  const entryPairs = Object.entries(stored.entries);
  const total = entryPairs.length;

  // Determine whether aggregate counts & individual entries are visible to this viewer.
  const canSeeCounts =
    aggregate === "count" &&
    (read === "all" || read === "own" || read === "author" || (read === "afterClose" && isLocked));

  const canSeeEntries =
    entriesMode !== "none" &&
    (read === "all" ||
      (read === "author" && viewer.isAuthor) ||
      (read === "afterClose" && isLocked));

  let counts: Record<string, number> | undefined;
  if (canSeeCounts) {
    counts = {};
    for (const [, entry] of entryPairs) {
      const bucket = String(entry.value);
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
  }

  let entries: ViewerPerUserEntry[] | undefined;
  if (canSeeEntries) {
    const sorted = entryPairs
      .map(([key, entry]): ViewerPerUserEntry =>
        anonymous
          ? { value: entry.value, seq: entry.seq, updatedAt: entry.updatedAt }
          : { userId: key, value: entry.value, seq: entry.seq, updatedAt: entry.updatedAt },
      )
      .sort((a, b) => b.seq - a.seq);

    entries = entriesMode === "recent" ? sorted.slice(0, MAX_RECENT_ENTRIES) : sorted;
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
  const lockedStates = getLockedStates(schema, snapshot);
  const lockedSet = new Set(lockedStates);
  const states: Record<string, ViewerStateValue> = {};

  for (const [key, spec] of Object.entries(schema)) {
    const stored = snapshot.states[key];
    if (!stored || stored.kind !== spec.kind) continue;

    switch (spec.kind) {
      case "perUser":
        states[key] = projectPerUserState(
          key,
          spec,
          stored as StoredPerUserState,
          lockedSet.has(key),
          viewer,
        );
        break;

      case "field": {
        const s = stored as StoredFieldState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        states[key] = visible
          ? { kind: "field", value: s.value, seq: s.seq, updatedBy: s.updatedBy }
          : { kind: "field", value: null, seq: s.seq, updatedBy: null, redacted: true };
        break;
      }

      case "set": {
        const s = stored as StoredSetState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        states[key] = visible
          ? { kind: "set", items: [...s.items], seq: s.seq }
          : { kind: "set", items: [], seq: s.seq, redacted: true };
        break;
      }

      case "list": {
        const s = stored as StoredListState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        states[key] = visible
          ? { kind: "list", items: [...s.items], seq: s.seq }
          : { kind: "list", items: [], seq: s.seq, redacted: true };
        break;
      }

      case "counter": {
        const s = stored as StoredCounterState;
        const visible = canReadNonPerUser(spec.read ?? "all", lockedSet.has(key), viewer.isAuthor);
        states[key] = visible
          ? { kind: "counter", value: s.value, seq: s.seq }
          : { kind: "counter", value: 0, seq: s.seq, redacted: true };
        break;
      }

      case "stage": {
        const s = stored as StoredStageState;
        states[key] = {
          kind: "stage",
          current: s.current,
          seq: s.seq,
          updatedBy: s.updatedBy,
        };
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
