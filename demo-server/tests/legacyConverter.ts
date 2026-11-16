// TEST-ONLY. A reference conversion of the LEGACY engine snapshot to the V2 one, so that the
// host's migration (src/dataFile.ts) can be run on the real legacy fixtures before the
// state engine's package ships its own. It is NOT shipped (src/ does not import it) and it
// is not the library's conversion: the real one belongs to packages/state-action.
//
// It CARRIES: every surface record with its generation, schema version, revision, state and
// last writer; every stored write and action as a V2 receipt under the same key; the outbox
// and the action counter as they are. Nothing is executed again. Two things are derived:
//
//   - a receipt's `sha256`, the digest the V2 submit path compares a retried request with.
//     The legacy record holds the request itself (`fingerprint`, JSON text), so the digest
//     is computed from it. The digest's LAYOUT is private to the engine (coordinator.ts,
//     proposeStateInternal / emitAction): it is written out again below, with the package's
//     exported `sanitizeAndCanonicalizeJson` and `sha256HexSync` for the parts that are
//     exported. tests/legacyMigration.test.ts pins this copy to the real engine: the same
//     requests through a fresh V2 engine must store exactly these digests;
//   - `recentSnapshots`: the legacy engine kept the whole state each accepted write left
//     behind (`outcome.state`). Those are carried as the V2 engine's recent revisions, so a
//     retried old write is answered with the state it was answered with then.
//
// It refuses (ok: false) what the fixtures give it no way to check: a stored write that is
// not `accepted`, a stored action that is not a `receipt`, a key that does not belong to
// its request, an operation kind it does not know.
import { sanitizeAndCanonicalizeJson, sha256HexSync } from "@sprout-ui/state-action";
import type { LegacyEngineMigration } from "../src/dataFile";

const SNAPSHOT_FORMAT_V2 = "sprout-engine-snapshot/v2";
const FINGERPRINT_VERSION = 1;

interface Identity {
  scopeId: string;
  surfaceId: string;
  surfaceGeneration: number;
  stateSchemaVersion: number;
}
class Unsupported extends Error {}
const no = (why: string): never => {
  throw new Unsupported(why);
};
function canonicalJson(value: unknown): string {
  const checked = sanitizeAndCanonicalizeJson(value);
  return checked.ok ? checked.canonical : no(`a value the engine does not take (${checked.reason})`);
}
/** As validateAndCanonicalizeOperations builds it: one fixed text per operation, in order. */
export function operationsCanonical(operations: unknown): string {
  if (!Array.isArray(operations) || operations.length === 0) return no("operations is not a non-empty list");
  return `[${operations
    .map((operation: { op?: unknown; key?: unknown; value?: unknown; initialState?: unknown }) => {
      if (operation?.op === "init") return `{"initialState":${canonicalJson(operation.initialState)},"op":"init"}`;
      if (operation?.op === "set" && typeof operation.key === "string") return `{"key":${JSON.stringify(operation.key)},"op":"set","value":${canonicalJson(operation.value)}}`;
      if (operation?.op === "delete" && typeof operation.key === "string") return `{"key":${JSON.stringify(operation.key)},"op":"delete"}`;
      return no(`an operation of a kind this conversion does not know (${String(operation?.op)})`);
    })
    .join(",")}]`;
}
/** The digest of a write, as proposeStateInternal makes it. */
export function operationDigest(request: { actorId: string; identity: Identity; sourceRevision: number; expectedRevision: number; operations: unknown }): string {
  const { identity } = request;
  return sha256HexSync(JSON.stringify([FINGERPRINT_VERSION, request.actorId, identity.scopeId, identity.surfaceId, identity.surfaceGeneration, identity.stateSchemaVersion, request.sourceRevision, request.expectedRevision, operationsCanonical(request.operations)]));
}
/** The digest of an action, as emitAction makes it. */
export function actionDigest(request: { actorId: string; identity: Identity; sourceRevision: number; expectedStateRevision: number; action: string; payload: unknown; saveOperations: { operationId: string; operations: unknown } | null | undefined }): string {
  const { identity } = request;
  const save = request.saveOperations ? [request.saveOperations.operationId, operationsCanonical(request.saveOperations.operations)] : null;
  return sha256HexSync(JSON.stringify([FINGERPRINT_VERSION, request.actorId, identity.scopeId, identity.surfaceId, identity.surfaceGeneration, identity.stateSchemaVersion, request.sourceRevision, request.expectedStateRevision, request.action, canonicalJson(request.payload), save]));
}

interface LegacyStored {
  fingerprint: string;
  outcome: Record<string, unknown>;
}
interface LegacyRecord {
  tupleKey: string;
  surfaceGeneration: number;
  stateSchemaVersion: number;
  revision: number;
  state: Record<string, unknown>;
  updatedByActor: string | null;
  opResults: [string, LegacyStored][];
  actionReceipts: [string, LegacyStored][];
}

export const referenceLegacyConversion: LegacyEngineMigration = (legacyText) => {
  try {
    const legacy = JSON.parse(legacyText) as { actionSeq: number; outbox: unknown[]; records: LegacyRecord[] };
    if ("snapshotFormat" in legacy || "version" in legacy) return no("the text names a version: it is not a legacy snapshot");
    const records = legacy.records.map((record) => {
      const [scopeId, surfaceId] = JSON.parse(record.tupleKey) as [string, string];
      /** The request a stored entry holds, checked to be a request for THIS record under THIS key. */
      const request = <T extends { actorId: string; identity: Identity }>(key: string, stored: LegacyStored, id: unknown): T => {
        const parsed = JSON.parse(stored.fingerprint) as T;
        if (parsed.identity.scopeId !== scopeId || parsed.identity.surfaceId !== surfaceId || parsed.identity.surfaceGeneration !== record.surfaceGeneration) return no("a stored request of another surface or generation");
        if (typeof id !== "string" || JSON.stringify([parsed.actorId, id]) !== key) return no("a stored request under a key that is not its own");
        return parsed;
      };
      const recent = new Map<number, unknown>();
      const opResults = record.opResults.map(([key, stored]) => {
        const { outcome } = stored;
        if (outcome.kind !== "accepted" || typeof outcome.revision !== "number" || outcome.revision > record.revision) return no("a stored write that is not an accepted one of this record");
        recent.set(outcome.revision, outcome.state);
        return [key, { fingerprintVersion: FINGERPRINT_VERSION, sha256: operationDigest(request(key, stored, outcome.operationId)), revision: outcome.revision, operationId: outcome.operationId }] as const;
      });
      const actionReceipts = record.actionReceipts.map(([key, stored]) => {
        const { outcome } = stored;
        if (outcome.kind !== "receipt" || typeof outcome.actionId !== "string" || typeof outcome.committedStateRevision !== "number") return no("a stored action that is not a receipt");
        return [key, { fingerprintVersion: FINGERPRINT_VERSION, sha256: actionDigest(request(key, stored, outcome.requestId)), actionId: outcome.actionId, requestId: outcome.requestId, committedStateRevision: outcome.committedStateRevision }] as const;
      });
      return {
        tupleKey: record.tupleKey,
        surfaceGeneration: record.surfaceGeneration,
        stateSchemaVersion: record.stateSchemaVersion,
        revision: record.revision,
        state: record.state,
        updatedByActor: record.updatedByActor,
        // Not in the legacy file, and not made up: who caused the last revision stays unknown.
        lastCause: null,
        recentSnapshots: [...recent].sort(([a], [b]) => a - b).map(([revision, state]) => ({ revision, state })),
        opResults,
        actionReceipts,
      };
    });
    return { ok: true, snapshot: JSON.stringify({ snapshotFormat: SNAPSHOT_FORMAT_V2, version: 2, actionSeq: legacy.actionSeq, outbox: legacy.outbox, records }) };
  } catch (error) {
    return { ok: false, reason: error instanceof Unsupported ? error.message : "the text is not a legacy engine snapshot this reference conversion can read" };
  }
};
