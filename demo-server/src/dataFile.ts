/**
 * Reading the durable file at start, and the ONE migration it may need.
 *
 * The file is `{ format: 1, engine: "<the state engine's own snapshot, as JSON text>",
 * host: { ... } }`. The engine was rewritten: its snapshot now says what it is
 * (`snapshotFormat`, `version`: "V2"), and its strict import refuses everything else. A
 * server from before that wrote the engine part WITHOUT those two fields ("legacy":
 * `{ actionSeq, outbox, records: [{ tupleKey, ..., opResults: [[key, { fingerprint,
 * outcome }]], actionReceipts }] }`).
 *
 * WHAT A START DOES WITH A FILE, decided by looking at it FIRST (never "try, and when the
 * import throws, try something else"):
 *
 *   engine has `snapshotFormat` or `version` (either one)  -> it claims a version: the
 *       strict V2 import decides. A broken V2, half a pair, another version: REFUSED.
 *   engine has neither, and is the legacy structure, whole -> MIGRATED (below).
 *       "Whole": exactly the legacy keys at every level this file names, each of the
 *       legacy type. One unknown key, one missing, one of another type: not legacy.
 *   anything else                                          -> REFUSED.
 *
 * THE MIGRATION is of the whole file, as one transaction:
 *
 *   1. in memory, nothing written yet: the engine text is converted by the function the
 *      host was given (`migrateLegacyEngineSnapshot`; the state engine's package owns the
 *      conversion, this file does not know the formats' insides);
 *   2. the result is loaded with the strict V2 import, and compared with the legacy text
 *      for what a conversion must CARRY and may not make up or lose: the same surfaces
 *      with the same generation, schema version, revision, state and last writer, the same
 *      idempotency keys (write results, action receipts) with the same revisions and
 *      action ids, the same outbox in the same order, the same action counter;
 *   3. BACKUP. The original file is copied, byte for byte, to
 *      `sprout-demo.json.premigration-<first 16 hex of its sha256>` (0600; every byte
 *      written, fsynced, read back and compared; the directory synced). One that is there
 *      already must be the same bytes;
 *   4. TEMP. The new file, `{ format: 1, engine: <the V2 text the strict import accepted,
 *      as it exports it again>, host: <the host part, untouched> }`, is written BESIDE the
 *      original (every byte, fsync) and read back and compared, size and content, BEFORE
 *      anything is done with it;
 *   5. RENAME over the original;
 *   6. CONFIRM: the directory is synced, and the file is read back and compared again.
 *
 * The host part is not looked into and not changed: the message log, the deliveries with
 * their journals, the turns, the surfaces, the counters and the log's identity are the
 * same values after as before. Only after step 6 does the server go on: it loads the new
 * file like any other, delivers again what was accepted and not finished, and takes writes.
 *
 * ANY FAILURE, at any step, is a DataFileError: no engine is started (an EMPTY one least
 * of all), and the server does not become ready (server.ts: it stays up, answers 503
 * NOT_READY, and says why at /api/health). What is true of the FILE depends on the step,
 * and the error says which (`DataFileError.fileReplaced`, and the reason's words):
 *
 *   steps 1, 2          nothing was written at all. The original is unchanged.
 *   steps 3, 4, 5       LEGACY_MIGRATION_WRITE_FAILED. The original is unchanged (a rename
 *                       that fails did not happen). No temp file stays. A backup this run
 *                       made stays only when it was complete and synced; a backup that
 *                       could not be finished is removed again.
 *   step 6              LEGACY_MIGRATION_UNCONFIRMED. THE ORIGINAL HAS BEEN REPLACED by the
 *                       migrated file, and it is not known that the disk will keep that
 *                       (the directory sync failed), or that the file is what was written
 *                       (the read-back differs). The original's bytes are in the backup,
 *                       which was verified before. The server does NOT go on with a file
 *                       it could not confirm: no delivery is resumed, no write is taken.
 *                       RECOVERY, by the operator: start the server again. It reads the
 *                       file that is really there: a V2 file is loaded like any other (the
 *                       migration is over), a legacy one (the rename did not last) is
 *                       migrated again, a damaged one is refused. Or: stop it and put the
 *                       backup back (see ROLLBACK), which undoes the migration.
 *
 * Cleaning up after an error (removing the temp file, looking at what is on disk) cannot
 * change which error is reported: a cleanup that fails is passed over.
 *
 * ROLLBACK. A server from before the engine's rewrite must NEVER read a migrated file: it
 * does not check the format, would load V2 records as if they were its own and answer
 * retried requests wrongly. To go back: stop the server, put the WHOLE backup that
 * belongs to this file in its place (`premigration-<hash>` names the bytes it holds;
 * the migration's log line names the file), then start the old server. Everything written
 * after the migration is lost by that; there is no way to carry it back.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileErrorText, fsyncDirectory, nodeFs, removeQuietly, verifyFile, writeFileSynced } from "./durableFile";
import type { DurableFs } from "./durableFile";

/** The conversion, owned by the state engine's package. It must not throw for a text it does not understand: it says so. */
export type LegacyEngineMigration = (legacyEngineText: string) => { ok: true; snapshot: string } | { ok: false; reason: string };

export type DataFileErrorCode =
  /** Not this host's file at all (not JSON, not format 1, no engine text, no host part). */
  | "DATA_FILE_UNREADABLE"
  /** The engine part claims a version and the strict import refuses it. */
  | "ENGINE_SNAPSHOT_REFUSED"
  /** The engine part claims no version and is not the legacy structure either. */
  | "ENGINE_FORMAT_UNKNOWN"
  /** A legacy file, and this server was not given the conversion. */
  | "LEGACY_MIGRATION_UNAVAILABLE"
  /** The conversion said no, threw, or gave something that is not the legacy file's content in V2. */
  | "LEGACY_MIGRATION_FAILED"
  /** The backup or the new file could not be written, or not renamed. The original is unchanged. */
  | "LEGACY_MIGRATION_WRITE_FAILED"
  /** The migrated file REPLACED the original and could not be confirmed (directory sync, read-back). */
  | "LEGACY_MIGRATION_UNCONFIRMED";

/**
 * The file is there and this server cannot go on with it. Nothing was started in its
 * place. `fileReplaced` false: the file is byte for byte what it was. true (only
 * LEGACY_MIGRATION_UNCONFIRMED): the migrated file is in its place, unconfirmed, and the
 * original's bytes are in the backup the reason names.
 */
export class DataFileError extends Error {
  override name = "DataFileError";
  constructor(
    readonly code: DataFileErrorCode,
    /** For an operator: what is wrong, and at which step. No content of the file. */
    readonly reason: string,
    readonly file: string,
    readonly fileReplaced = false,
  ) {
    super(`${file} cannot be loaded (${reason}); ${fileReplaced ? "the file HAS BEEN REPLACED by its migrated form, which could not be confirmed" : "it was left as it is"}, and nothing was started in its place`);
  }
}

// ---- detection -------------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
function parsed(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
const isIdentity = (value: unknown): boolean => isObject(value) && hasExactly(value, ["scopeId", "surfaceId", "surfaceGeneration", "stateSchemaVersion"]) && typeof value.scopeId === "string" && typeof value.surfaceId === "string" && isCount(value.surfaceGeneration) && isCount(value.stateSchemaVersion);
const isKeyOf = (text: unknown, length: number): boolean => {
  const key = parsed(text);
  return Array.isArray(key) && key.length === length && key.every((part) => typeof part === "string" && part !== "");
};

const LEGACY_ROOT = ["actionSeq", "outbox", "records"];
const LEGACY_RECORD = ["tupleKey", "surfaceGeneration", "stateSchemaVersion", "revision", "state", "updatedByActor", "opResults", "actionReceipts"];
const LEGACY_OUTBOX = ["actionId", "requestId", "actorId", "identity", "sourceRevision", "action", "payload", "committedStateRevision", "stateSnapshot"];
const LEGACY_OP_FINGERPRINT = ["actorId", "identity", "sourceRevision", "expectedRevision", "operations"];
const LEGACY_ACTION_FINGERPRINT = ["actorId", "identity", "sourceRevision", "action", "expectedStateRevision", "payload", "saveOperations"];

/** null when `root` is the legacy engine snapshot, whole; else the first thing that is not. */
function notLegacy(root: Record<string, unknown>): string | null {
  if (!hasExactly(root, LEGACY_ROOT)) return "its keys are not exactly actionSeq, outbox, records";
  if (!isCount(root.actionSeq) || !Array.isArray(root.outbox) || !Array.isArray(root.records)) return "actionSeq, outbox or records is not of the legacy type";
  for (const [index, entry] of root.outbox.entries()) {
    const where = `outbox entry ${index + 1}`;
    if (!isObject(entry) || !hasExactly(entry, LEGACY_OUTBOX)) return `${where} does not have exactly the legacy keys`;
    if (typeof entry.actionId !== "string" || typeof entry.requestId !== "string" || typeof entry.actorId !== "string" || typeof entry.action !== "string" || !isIdentity(entry.identity) || !isCount(entry.sourceRevision) || !isCount(entry.committedStateRevision) || !isObject(entry.stateSnapshot)) return `${where} has a field that is not of the legacy type`;
  }
  for (const [index, record] of root.records.entries()) {
    const where = `record ${index + 1}`;
    if (!isObject(record) || !hasExactly(record, LEGACY_RECORD)) return `${where} does not have exactly the legacy keys`;
    if (!isKeyOf(record.tupleKey, 2) || !isCount(record.surfaceGeneration) || !isCount(record.stateSchemaVersion) || !isCount(record.revision) || !isObject(record.state) || (record.updatedByActor !== null && typeof record.updatedByActor !== "string") || !Array.isArray(record.opResults) || !Array.isArray(record.actionReceipts)) return `${where} has a field that is not of the legacy type`;
    for (const [list, fingerprintKeys, what] of [[record.opResults, LEGACY_OP_FINGERPRINT, "write result"], [record.actionReceipts, LEGACY_ACTION_FINGERPRINT, "action receipt"]] as const) {
      for (const [at, pair] of (list as unknown[]).entries()) {
        const here = `${where}, ${what} ${at + 1}`;
        if (!Array.isArray(pair) || pair.length !== 2 || !isKeyOf(pair[0], 2)) return `${here} is not a [key, value] pair of the legacy kind`;
        const stored: unknown = pair[1];
        // The mark of the legacy engine: the request's whole fingerprint as text, and the outcome it got.
        if (!isObject(stored) || !hasExactly(stored, ["fingerprint", "outcome"]) || !isObject(stored.outcome) || typeof stored.outcome.kind !== "string") return `${here} is not { fingerprint, outcome }`;
        const fingerprint = parsed(stored.fingerprint);
        if (!isObject(fingerprint) || !hasExactly(fingerprint, fingerprintKeys)) return `${here} has a fingerprint that is not the legacy one`;
      }
    }
  }
  return null;
}

export type EngineTextKind =
  /** It says what it is: only the strict import may judge it. */
  | { kind: "versioned" }
  | { kind: "legacy" }
  | { kind: "unknown"; why: string };

/** What an engine text IS, from its structure alone. Nothing is loaded and nothing is tried. */
export function classifyEngineText(text: string): EngineTextKind {
  const root = parsed(text);
  if (!isObject(root)) return { kind: "unknown", why: "the engine part is not a JSON object" };
  // Either field alone is already a claim: half a pair is a broken V2, never a legacy file.
  if (Object.prototype.hasOwnProperty.call(root, "snapshotFormat") || Object.prototype.hasOwnProperty.call(root, "version")) return { kind: "versioned" };
  const why = notLegacy(root);
  return why === null ? { kind: "legacy" } : { kind: "unknown", why: `the engine part names no version and is not the legacy snapshot: ${why}` };
}

// ---- what a conversion must carry ---------------------------------------------------------------

/** JSON with every object's keys in order: two values are the same data when their texts are equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

interface Carried {
  actionSeq: unknown;
  outbox: string[];
  /** tupleKey -> the record's own facts and its idempotency keys with what each stands for. */
  records: Map<string, { facts: string; writes: Map<string, string>; actions: Map<string, string> }>;
}
/** The facts both formats hold, read from either (`legacy`: the outcome sits in `.outcome`). */
function carried(root: Record<string, unknown>, legacy: boolean): Carried {
  const records: Carried["records"] = new Map();
  for (const record of root.records as Record<string, unknown>[]) {
    const pairs = (list: unknown, facts: (stored: Record<string, unknown>) => unknown) => new Map((list as [string, Record<string, unknown>][]).map(([key, stored]) => [key, canonical(facts(legacy ? (stored.outcome as Record<string, unknown>) : stored))]));
    records.set(record.tupleKey as string, {
      facts: canonical([record.surfaceGeneration, record.stateSchemaVersion, record.revision, record.state, record.updatedByActor]),
      writes: pairs(record.opResults, (stored) => [stored.revision, stored.operationId]),
      actions: pairs(record.actionReceipts, (stored) => [stored.actionId, stored.requestId, stored.committedStateRevision]),
    });
  }
  return { actionSeq: root.actionSeq, outbox: (root.outbox as unknown[]).map(canonical), records };
}
/** null when `v2` holds exactly what `legacy` held; else what differs (no content, only where). */
function notCarried(legacy: Carried, v2: Carried): string | null {
  if (legacy.actionSeq !== v2.actionSeq) return "the action counter differs";
  if (legacy.outbox.length !== v2.outbox.length || legacy.outbox.some((entry, index) => entry !== v2.outbox[index])) return "the outbox is not the same entries in the same order";
  if (legacy.records.size !== v2.records.size) return `the legacy file has ${legacy.records.size} surface records, the converted one ${v2.records.size}`;
  let at = 0;
  for (const [key, before] of legacy.records) {
    at++;
    const after = v2.records.get(key);
    if (!after) return `surface record ${at} is missing`;
    if (before.facts !== after.facts) return `surface record ${at}: generation, schema version, revision, state or last writer differs`;
    for (const [what, a, b] of [["write results", before.writes, after.writes], ["action receipts", before.actions, after.actions]] as const) {
      if (a.size !== b.size) return `surface record ${at}: ${a.size} ${what} became ${b.size}`;
      for (const [id, facts] of a) if (b.get(id) !== facts) return `surface record ${at}: one of the ${what} is missing or stands for another revision or action`;
    }
  }
  return null;
}

// ---- the load ---------------------------------------------------------------------------------------

export interface LoadOptions {
  /** The durable file. */
  file: string;
  /** The strict V2 import (the host's own authorizer and limits). Throws when it refuses. Returns the engine's own export of what it loaded. */
  importEngine: (snapshot: string) => string;
  migrateLegacyEngineSnapshot?: LegacyEngineMigration;
  log?: (line: string) => void;
  /** Tests: return true to make the write of the migrated file fail (after its temp file was written, before the rename). */
  failMigrationWrite?: () => boolean;
  /** Tests: file calls to use in place of node's while the backup and the migrated file are written. */
  fs?: Partial<DurableFs>;
}

/**
 * The file's text as the server goes on with it: null when there is no file (a new data
 * directory), the file's own text when its engine part is V2, the NEW text after a legacy
 * file was migrated (it is on disk then). Throws DataFileError for everything else.
 */
export function loadDataFile(options: LoadOptions): string | null {
  const { file } = options;
  if (!existsSync(file)) return null;
  const refuse = (code: DataFileErrorCode, reason: string): never => {
    throw new DataFileError(code, reason, file);
  };
  let original: Buffer;
  try {
    original = readFileSync(file);
  } catch {
    return refuse("DATA_FILE_UNREADABLE", "the file could not be read");
  }
  const text = original.toString("utf8");
  const outer = parsed(text);
  if (!isObject(outer) || outer.format !== 1 || typeof outer.engine !== "string" || !isObject(outer.host) || !Array.isArray(outer.host.surfaces) || !isObject(outer.host.deliveries) || !isObject(outer.host.turns)) {
    return refuse("DATA_FILE_UNREADABLE", "not a sprout-demo state file of format 1");
  }
  const engineText = outer.engine;
  const kind = classifyEngineText(engineText);
  if (kind.kind === "unknown") return refuse("ENGINE_FORMAT_UNKNOWN", kind.why);
  if (kind.kind === "versioned") {
    try {
      options.importEngine(engineText);
    } catch (error) {
      // The import's own words say which rule, never the content. No other format is tried.
      return refuse("ENGINE_SNAPSHOT_REFUSED", `the state engine refused its snapshot: ${error instanceof Error ? error.message.slice(0, 200) : "invalid"}`);
    }
    return text;
  }

  // ---- a legacy file: the migration -----------------------------------------------------------
  const migrate = options.migrateLegacyEngineSnapshot;
  if (!migrate) {
    return refuse("LEGACY_MIGRATION_UNAVAILABLE", "the file was written by a server from before the state engine's snapshot format V2, and this server has no migration for it (migrateLegacyEngineSnapshot is not there). Start a server that has the migration, or put the old server back");
  }
  // 1. Converted, in memory.
  let converted: ReturnType<LegacyEngineMigration>;
  try {
    converted = migrate(engineText);
  } catch (error) {
    return refuse("LEGACY_MIGRATION_FAILED", `the migration of the legacy engine snapshot threw (${error instanceof Error ? error.name : "error"})`);
  }
  if (!isObject(converted) || (converted.ok !== true && converted.ok !== false)) return refuse("LEGACY_MIGRATION_FAILED", "the migration of the legacy engine snapshot gave no result");
  if (!converted.ok) return refuse("LEGACY_MIGRATION_FAILED", `the migration of the legacy engine snapshot refused it: ${String(converted.reason).slice(0, 300)}`);
  if (typeof converted.snapshot !== "string") return refuse("LEGACY_MIGRATION_FAILED", "the migration of the legacy engine snapshot gave no snapshot text");
  // 2. Loaded by the strict import, and compared with what it came from.
  if (classifyEngineText(converted.snapshot).kind !== "versioned") return refuse("LEGACY_MIGRATION_FAILED", "the migrated engine snapshot names no version");
  let exported: string;
  try {
    exported = options.importEngine(converted.snapshot);
  } catch (error) {
    return refuse("LEGACY_MIGRATION_FAILED", `the state engine refused the migrated snapshot: ${error instanceof Error ? error.message.slice(0, 200) : "invalid"}`);
  }
  const lost = notCarried(carried(JSON.parse(engineText) as Record<string, unknown>, true), carried(JSON.parse(exported) as Record<string, unknown>, false));
  if (lost !== null) return refuse("LEGACY_MIGRATION_FAILED", `the migrated engine snapshot does not hold what the legacy one held: ${lost}`);

  const fs: DurableFs = { ...nodeFs, ...options.fs };
  const directory = dirname(file);
  const sha = createHash("sha256").update(original).digest("hex");
  const backup = `${file}.premigration-${sha.slice(0, 16)}`;
  const temp = `${file}.migrating.tmp`;
  const next = Buffer.from(JSON.stringify({ format: 1, engine: exported, host: outer.host }), "utf8");
  /** Is the file still the original? Asked while an error is handled: a read that fails says "not known". */
  const originalIs = (): string => {
    try {
      return readFileSync(file).equals(original) ? "the original file is unchanged" : "THE FILE IS NOT THE ORIGINAL (unexpected at this step)";
    } catch {
      return "whether the original file is unchanged could not be read";
    }
  };
  const notWritten = (step: string, error: unknown): never => refuse("LEGACY_MIGRATION_WRITE_FAILED", `the migration stopped at the step "${step}" (${fileErrorText(error)}); ${originalIs()}`);

  // 3. BACKUP: the original's bytes, under the name of their hash.
  let madeBackup = false;
  try {
    if (!existsSync(backup)) {
      madeBackup = true;
      writeFileSynced(fs, backup, original, "wx");
    }
    verifyFile(fs, backup, original, "the backup");
    fsyncDirectory(fs, directory);
  } catch (error) {
    // A backup of ours that is not known to be whole and kept would stand in the way of
    // the next start (its name promises the original's bytes). One that was there stays.
    if (madeBackup) removeQuietly(fs, backup);
    return notWritten(madeBackup ? "write the backup of the original" : "check the backup of the original that is already there", error);
  }
  // 4. TEMP: beside the original, whole and read back BEFORE it replaces anything.
  try {
    writeFileSynced(fs, temp, next, "w");
    verifyFile(fs, temp, next, "the migrated file (still beside the original)");
    if (options.failMigrationWrite?.()) throw new Error("write failure (test)");
  } catch (error) {
    removeQuietly(fs, temp);
    return notWritten("write the migrated file beside the original", error);
  }
  // 5. RENAME over the original. A rename that throws did not happen.
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    removeQuietly(fs, temp);
    return notWritten("rename the migrated file over the original", error);
  }
  // 6. CONFIRM. From here the file IS the migrated one: an error is about that file.
  const unconfirmed = (step: string, error: unknown): never => {
    throw new DataFileError(
      "LEGACY_MIGRATION_UNCONFIRMED",
      `the migrated file REPLACED the original, and the step "${step}" failed (${fileErrorText(error)}): the result is not confirmed and this server does not go on with it. The original's bytes are in ${backup} (sha256 ${sha}). To recover: start the server again (it reads the file that is really there: a V2 file is loaded, a legacy one migrated again, a damaged one refused), or stop it and put that backup back in the file's place`,
      file,
      true,
    );
  };
  try {
    fsyncDirectory(fs, directory);
  } catch (error) {
    return unconfirmed("sync the directory after the rename (is the rename kept?)", error);
  }
  try {
    verifyFile(fs, file, next, "the migrated file in its place");
  } catch (error) {
    return unconfirmed("read the migrated file back from its place", error);
  }
  options.log?.(`data file MIGRATED from the legacy engine snapshot to V2 (${(JSON.parse(engineText) as { records: unknown[] }).records.length} surface records). The file as it was: ${backup} (sha256 ${sha}). A server from before the migration must never read the new file: to go back, stop this server and put that whole backup in its place.`);
  return next.toString("utf8");
}
