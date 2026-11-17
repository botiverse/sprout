// A data file a server from before the engine's snapshot format V2 wrote: detected,
// migrated as one transaction, or refused with the file kept and the server not ready
// (src/dataFile.ts, src/server.ts). The files are the REAL ones in
// test-fixtures/engine-snapshots, the requests the ones in their ledgers, over real HTTP.
//
// The conversion is the state engine package's own (`migrateLegacyEngineSnapshot`), as
// this server ships it (src/legacyMigration.ts): every scenario below runs with it. Only
// the tests about a conversion that FAILS put something else in its place.
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthoritativeStateEngine } from "@sprout-ui/state-action";
import type { HostAuthorizer } from "@sprout-ui/state-action";
import { afterEach, describe, expect, it } from "vitest";
import { DemoApp } from "../src/app";
import { DataFileError, classifyEngineText, loadDataFile } from "../src/dataFile";
import type { LegacyEngineMigration } from "../src/dataFile";
import { legacyEngineMigration } from "../src/legacyMigration";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider, TurnRequest } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer, ServerOptions } from "../src/server";
import type { ChatAgentMessage, ChatMessage } from "../src/wire";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { cleanDirs, tempDir } from "./helpers";

/** The conversion this server ships: the state engine's, with this host's limits. */
const convert = legacyEngineMigration();

const FIXTURES = fileURLToPath(new URL("../../test-fixtures/engine-snapshots/", import.meta.url));
const FILE = "sprout-demo.json";
const SCOPE = "channel-generative-ui";
type Name = "legacy-quiet" | "legacy-unfinished-action" | "legacy-generate-running";

interface LedgerRequest {
  n: number;
  method: string;
  path: string;
  body?: any;
  status: number;
  response: any;
}
const ledger = (name: Name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.ledger.json`), "utf8")) as { phases: { requests: LedgerRequest[] }[]; restartControl?: { observed: any } };
const requests = (name: Name): LedgerRequest[] => ledger(name).phases.flatMap((phase) => phase.requests);
const request = (name: Name, n: number): LedgerRequest => requests(name).find((entry) => entry.n === n)!;
const fixtureBytes = (name: Name) => readFileSync(join(FIXTURES, `${name}.json`));
/** A data directory that holds the fixture as the old server left it. */
function dataDirOf(name: Name): string {
  const dir = tempDir();
  copyFileSync(join(FIXTURES, `${name}.json`), join(dir, FILE));
  return dir;
}
const onDisk = (dir: string) => {
  const file = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { format: number; engine: string; host: any };
  return { file, engine: JSON.parse(file.engine) as { snapshotFormat?: string; version?: number; actionSeq: number; outbox: { actionId: string }[]; records: { tupleKey: string; revision: number; state: any; opResults: [string, any][]; actionReceipts: [string, any][]; recentSnapshots?: unknown[] }[] }, host: file.host };
};
const backupsIn = (dir: string) => readdirSync(dir).filter((name) => name.includes(".premigration-"));

const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
/** The scripted agent, with every turn it was given written down. */
function countingProvider(): { provider: ModelProvider; turns: TurnRequest[] } {
  const inner = new ScriptedProvider({ chunkSize: 64 });
  const turns: TurnRequest[] = [];
  return { turns, provider: { name: "scripted", model: null, runTurn: (turn, io) => (turns.push(turn), inner.runTurn(turn, io)) } };
}
/** `migrate`: the conversion the server is given; null for none (what main.ts has today). */
async function start(dir: string, options: Partial<ServerOptions> = {}, migrate: LegacyEngineMigration | null = convert) {
  const { provider, turns } = countingProvider();
  const lines: string[] = [];
  const server = createDemoServer({ dataDir: dir, provider, log: (line) => void lines.push(line), ...(migrate ? { migrateLegacyEngineSnapshot: migrate } : {}), ...options });
  servers.push(server);
  const { url } = await server.listen(0);
  const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const get = async (path: string, withToken = true) => {
    const response = await fetch(url + path, withToken ? { headers } : {});
    return { status: response.status, body: (await response.json()) as any };
  };
  const replay = (entry: LedgerRequest) => (entry.method === "GET" ? get(entry.path) : post(entry.path, entry.body));
  const messages = async (): Promise<ChatMessage[]> => (await get(`/api/chat/messages?scopeId=${SCOPE}`)).body.messages;
  const state = async (surfaceId: string) => (await get(`/api/state?viewerId=fixture-a&scopeId=${SCOPE}&surfaceId=${surfaceId}&surfaceGeneration=1&stateSchemaVersion=1`)).body.snapshot as { revision: number; state: Record<string, unknown> };
  return { server, url, turns, lines, post, get, replay, messages, state };
}
const everyone: HostAuthorizer = { canRead: () => true, canWrite: () => true, canEmitAction: () => true };

describe("the state engine's conversion on real legacy data", () => {
  it("the engine part of the live demo's file: converted, loaded strictly, and every stored request is still the old request", () => {
    const legacyText = readFileSync(join(FIXTURES, "premerge-v1.sanitized.json"), "utf8");
    expect(classifyEngineText(legacyText)).toEqual({ kind: "legacy" });
    // Through the host's whole check: an outer file around it (it has no host part of its own).
    const dir = tempDir();
    writeFileSync(join(dir, FILE), JSON.stringify({ format: 1, engine: legacyText, host: { surfaces: [], deliveries: {}, turns: {} } }));
    const text = loadDataFile({ file: join(dir, FILE), importEngine: (snapshot) => AuthoritativeStateEngine.fromSnapshot(everyone, snapshot).exportSnapshot(), migrateLegacyEngineSnapshot: convert })!;
    const engine = AuthoritativeStateEngine.fromSnapshot(everyone, (JSON.parse(text) as { engine: string }).engine);
    const legacy = JSON.parse(legacyText) as { records: { tupleKey: string; revision: number; opResults: [string, { fingerprint: string; outcome: any }][]; actionReceipts: [string, { fingerprint: string; outcome: any }][] }[] };
    let writes = 0;
    let actions = 0;
    for (const record of legacy.records) {
      for (const [, stored] of record.opResults) {
        const sent = JSON.parse(stored.fingerprint);
        // The request, as it was sent: answered with what it was answered with, nothing applied.
        expect(engine.proposeState(sent.actorId, { ...sent, operationId: stored.outcome.operationId })).toEqual(stored.outcome);
        // The same id with another body is refused.
        expect(engine.proposeState(sent.actorId, { ...sent, operationId: stored.outcome.operationId, sourceRevision: sent.sourceRevision + 1 })).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
        writes++;
      }
      for (const [, stored] of record.actionReceipts) {
        const sent = JSON.parse(stored.fingerprint);
        const { saveOperations, ...rest } = sent;
        expect(engine.emitAction(sent.actorId, { ...rest, requestId: stored.outcome.requestId, ...(saveOperations ? { saveOperations } : {}) })).toMatchObject({ kind: "receipt", status: "duplicate", actionId: stored.outcome.actionId, committedStateRevision: stored.outcome.committedStateRevision });
        actions++;
      }
    }
    expect([writes, actions]).toEqual([21, 5]);
    const after = JSON.parse(engine.exportSnapshot()) as { outbox: unknown[]; records: { tupleKey: string; revision: number }[] };
    expect(after.outbox).toEqual([]);
    expect(after.records.map((r) => [r.tupleKey, r.revision])).toEqual(legacy.records.map((r) => [r.tupleKey, r.revision]));
  });
});

describe("detection: what a file is, is read from it first", () => {
  const legacyEngine = () => JSON.parse(JSON.parse(fixtureBytes("legacy-quiet").toString("utf8")).engine) as Record<string, any>;
  const v2Engine = () => JSON.parse((convert(JSON.stringify(legacyEngine())) as { ok: true; snapshot: string }).snapshot) as Record<string, any>;
  const withEngine = (engine: unknown): string => {
    const dir = tempDir();
    const outer = JSON.parse(fixtureBytes("legacy-quiet").toString("utf8"));
    writeFileSync(join(dir, FILE), JSON.stringify({ ...outer, engine: typeof engine === "string" ? engine : JSON.stringify(engine) }));
    return dir;
  };
  /** Starts on the directory; the conversion must not even be asked. */
  const refused = async (dir: string, code: string) => {
    const before = readFileSync(join(dir, FILE));
    let asked = 0;
    const { server } = await start(dir, {}, (text) => (asked++, convert(text)));
    expect(server.notReady).toMatchObject({ code });
    expect(asked).toBe(0);
    expect(readFileSync(join(dir, FILE)).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual([FILE]);
  };

  it("the three legacy fixtures and the live demo's engine are legacy; a V2 text is versioned", () => {
    for (const name of ["legacy-quiet", "legacy-unfinished-action", "legacy-generate-running"] as const) expect(classifyEngineText(JSON.parse(fixtureBytes(name).toString("utf8")).engine)).toEqual({ kind: "legacy" });
    expect(classifyEngineText(JSON.stringify(v2Engine()))).toEqual({ kind: "versioned" });
    expect(classifyEngineText(new AuthoritativeStateEngine(everyone).exportSnapshot())).toEqual({ kind: "versioned" });
    // What an old server wrote before anything happened.
    expect(classifyEngineText('{"actionSeq":0,"outbox":[],"records":[]}')).toEqual({ kind: "legacy" });
  });

  it("a broken, half or unknown V2 is refused by the strict import, and never taken for legacy", async () => {
    const half = v2Engine();
    delete half.version;
    await refused(withEngine(half), "ENGINE_SNAPSHOT_REFUSED");
    const otherHalf = v2Engine();
    delete otherHalf.snapshotFormat;
    await refused(withEngine(otherHalf), "ENGINE_SNAPSHOT_REFUSED");
    await refused(withEngine({ ...v2Engine(), version: 3 }), "ENGINE_SNAPSHOT_REFUSED");
    await refused(withEngine({ ...v2Engine(), snapshotFormat: "sprout-engine-snapshot/v3" }), "ENGINE_SNAPSHOT_REFUSED");
    const broken = v2Engine();
    broken.records[0].opResults[0][1].sha256 = "not a digest";
    await refused(withEngine(broken), "ENGINE_SNAPSHOT_REFUSED");
    // A legacy snapshot that merely SAYS it is V2: the legacy records are not V2 receipts.
    await refused(withEngine({ snapshotFormat: "sprout-engine-snapshot/v2", version: 2, ...legacyEngine() }), "ENGINE_SNAPSHOT_REFUSED");
    // And a legacy one with a version field of any kind is not legacy.
    await refused(withEngine({ ...legacyEngine(), version: 1 }), "ENGINE_SNAPSHOT_REFUSED");
  });

  it("no version and not the whole legacy structure: refused as unknown", async () => {
    const extraRoot = { ...legacyEngine(), cancelledOutbox: [] };
    await refused(withEngine(extraRoot), "ENGINE_FORMAT_UNKNOWN");
    const extraRecord = legacyEngine();
    extraRecord.records[0].lastCause = null;
    await refused(withEngine(extraRecord), "ENGINE_FORMAT_UNKNOWN");
    const missing = legacyEngine();
    delete missing.records[0].updatedByActor;
    await refused(withEngine(missing), "ENGINE_FORMAT_UNKNOWN");
    const otherReceipt = legacyEngine();
    otherReceipt.records[0].opResults[0][1] = { fingerprintVersion: 1, sha256: "0".repeat(64), revision: 1, operationId: "op-init-1" };
    await refused(withEngine(otherReceipt), "ENGINE_FORMAT_UNKNOWN");
    const otherFingerprint = legacyEngine();
    otherFingerprint.records[0].opResults[0][1].fingerprint = JSON.stringify({ v: 2 });
    await refused(withEngine(otherFingerprint), "ENGINE_FORMAT_UNKNOWN");
    const wrongType = legacyEngine();
    wrongType.records[0].revision = "4";
    await refused(withEngine(wrongType), "ENGINE_FORMAT_UNKNOWN");
    const outboxExtra = legacyEngine();
    outboxExtra.outbox[0].cancelledReason = "surface_retired";
    await refused(withEngine(outboxExtra), "ENGINE_FORMAT_UNKNOWN");
    await refused(withEngine("[]"), "ENGINE_FORMAT_UNKNOWN");
    await refused(withEngine("{not json"), "ENGINE_FORMAT_UNKNOWN");
  });

  it("a file that is not this host's at all is refused too, and DemoApp says so by throwing", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, FILE), '{"format":2}');
    await refused(dir, "DATA_FILE_UNREADABLE");
    expect(() => new DemoApp({ dataDir: dir, provider: new ScriptedProvider() })).toThrow(DataFileError);
    expect(() => new DemoApp({ dataDir: dir, provider: new ScriptedProvider() })).toThrow(/cannot be loaded/);
  });
});

describe("a legacy file without a migration, or with one that fails: kept, and the server not ready", () => {
  it("a server that was given no conversion: a legacy file is refused by name, byte for byte kept", async () => {
    const dir = dataDirOf("legacy-quiet");
    const { server, get, post, lines, turns, url } = await start(dir, {}, null);
    expect(server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_UNAVAILABLE" });
    expect(server.notReady!.reason).toContain("migrateLegacyEngineSnapshot");
    expect(() => server.app).toThrow(/not ready/);

    // The operator, with the token: the reason. Everyone and everything else: 503, one stable code.
    const health = await get("/api/health");
    expect(health.status).toBe(503);
    expect(health.body).toEqual({ ok: false, ready: false, provider: "scripted", model: null, notReady: server.notReady });
    for (const entry of requests("legacy-quiet")) {
      const answer = entry.method === "GET" ? await get(entry.path) : await post(entry.path, entry.body);
      expect([entry.n, answer.status, answer.body.error?.code]).toEqual([entry.n, 503, "NOT_READY"]);
    }
    expect((await post("/api/generate", { viewerId: "fixture-a", prompt: "a counter" })).status).toBe(503);
    expect((await post("/api/agent-tool", { tool: "read_state", input: { surfaceId: "ui-1" } })).body.error.code).toBe("NOT_READY");
    // Without the token: no reason, and not the name of any file.
    const anonymous = await get("/api/health", false);
    expect(anonymous.status).toBe(503);
    expect(anonymous.body.error.code).toBe("NOT_READY");
    expect(JSON.stringify(anonymous.body)).not.toContain(dir);
    expect((await get("/", false)).status).toBe(503);
    // A WebSocket is not opened.
    const upgrade = await fetch(`${url}/api/ws`, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } }).then((r) => r.status, () => 0);
    expect(upgrade).not.toBe(101);

    expect(turns).toHaveLength(0);
    expect(lines.filter((line) => line.startsWith("NOT READY"))).toHaveLength(1);
    expect(lines[0]).toContain("LEGACY_MIGRATION_UNAVAILABLE");
    // Nothing was written: the one file, the bytes it had.
    expect(readdirSync(dir)).toEqual([FILE]);
    expect(readFileSync(join(dir, FILE)).equals(fixtureBytes("legacy-quiet"))).toBe(true);
    await server.close();
    expect(readdirSync(dir)).toEqual([FILE]);
  });

  it("a conversion that refuses, throws, or does not carry the file's content writes nothing at all", async () => {
    const good = () => JSON.parse((convert(JSON.parse(fixtureBytes("legacy-quiet").toString("utf8")).engine) as { ok: true; snapshot: string }).snapshot);
    const changed = (change: (snapshot: any) => void): LegacyEngineMigration => () => {
      const snapshot = good();
      change(snapshot);
      return { ok: true, snapshot: JSON.stringify(snapshot) };
    };
    const cases: [string, LegacyEngineMigration, RegExp][] = [
      ["refuses", () => ({ ok: false, reason: "a record it does not know" }), /refused it: a record it does not know/],
      ["throws", () => { throw new Error("boom /secret/path"); }, /threw \(Error\)/],
      ["gives nothing", () => undefined as never, /gave no result/],
      ["gives a legacy text back", (text) => ({ ok: true, snapshot: text }), /names no version/],
      ["gives an empty engine", () => ({ ok: true, snapshot: new AuthoritativeStateEngine(everyone).exportSnapshot() }), /does not hold what the legacy one held/],
      ["gives a V2 the strict import refuses", changed((s) => (s.records[0].opResults[0][1].sha256 = "x")), /the state engine refused the migrated snapshot/],
      ["loses a write's record", changed((s) => s.records[0].opResults.pop()), /write results/],
      ["makes a record up", changed((s) => s.records[0].opResults.push([JSON.stringify(["viewer:fixture-b", "op-stale-1"]), { fingerprintVersion: 1, sha256: "0".repeat(64), revision: 3, operationId: "op-stale-1" }])), /write results/],
      ["moves a write to another revision", changed((s) => (s.records[0].opResults[1][1].revision = 1)), /write results/],
      ["changes the state", changed((s) => (s.records[0].state.note = "another")), /revision, state or last writer/],
      ["changes the revision", changed((s) => (s.records[0].revision = 9)), /revision, state or last writer/],
      ["drops the outbox", changed((s) => (s.outbox = [])), /outbox/],
      ["gives the action another id", changed((s) => ((s.records[0].actionReceipts[0][1].actionId = "act_9"), (s.outbox[0].actionId = "act_9"), (s.actionSeq = 9))), /action counter|outbox|action receipts/],
      ["resets the action counter", changed((s) => (s.actionSeq = 7)), /action counter/],
    ];
    for (const [what, migrate, reason] of cases) {
      const dir = dataDirOf("legacy-quiet");
      const { server, turns } = await start(dir, {}, migrate);
      expect([what, server.notReady?.code]).toEqual([what, "LEGACY_MIGRATION_FAILED"]);
      expect(server.notReady!.reason).toMatch(reason);
      expect(server.notReady!.reason).not.toContain("/secret/path");
      expect(readdirSync(dir)).toEqual([FILE]);
      expect(readFileSync(join(dir, FILE)).equals(fixtureBytes("legacy-quiet"))).toBe(true);
      expect(turns).toHaveLength(0);
    }
  });

  it("a write failure of the migrated file: the original intact, not ready; the next start migrates", async () => {
    const dir = dataDirOf("legacy-unfinished-action");
    const original = fixtureBytes("legacy-unfinished-action");
    let fail = 1;
    const first = await start(dir, { failMigrationWrite: () => fail-- > 0 });
    expect(first.server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_WRITE_FAILED" });
    expect(first.server.notReady!.reason).toContain("the original file is unchanged");
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(true);
    // The backup (the original's bytes, named by their hash) and no temp file.
    const backup = `${FILE}.premigration-${createHash("sha256").update(original).digest("hex").slice(0, 16)}`;
    expect(readdirSync(dir).sort()).toEqual([FILE, backup].sort());
    expect(readFileSync(join(dir, backup)).equals(original)).toBe(true);
    expect((await first.post("/api/action", request("legacy-unfinished-action", 13).body)).body.error.code).toBe("NOT_READY");
    // The accepted action was NOT delivered by a server that is not ready.
    expect(first.turns).toHaveLength(0);
    await first.server.close();
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(true);

    const second = await start(dir, { failMigrationWrite: () => fail-- > 0 });
    expect(second.server.notReady).toBeNull();
    await second.server.app.idle();
    expect(onDisk(dir).engine).toMatchObject({ snapshotFormat: "sprout-engine-snapshot/v2", version: 2 });
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done", attempts: 2 });
    expect(readdirSync(dir).sort()).toEqual([FILE, backup].sort());
    expect(readFileSync(join(dir, backup)).equals(original)).toBe(true);
  });

  it("a backup name that holds other bytes stops the migration before the file is touched", async () => {
    const dir = dataDirOf("legacy-quiet");
    const original = fixtureBytes("legacy-quiet");
    const backup = join(dir, `${FILE}.premigration-${createHash("sha256").update(original).digest("hex").slice(0, 16)}`);
    writeFileSync(backup, "something else");
    const { server } = await start(dir);
    expect(server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_WRITE_FAILED" });
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(true);
    expect(readFileSync(backup, "utf8")).toBe("something else");
    expect(existsSync(join(dir, `${FILE}.migrating.tmp`))).toBe(false);
  });
});

describe("the migration's file steps: each one fails when it did not do what it is for", () => {
  const NAME = "legacy-unfinished-action" as const;
  const original = fixtureBytes(NAME);
  const BACKUP = `${FILE}.premigration-${createHash("sha256").update(original).digest("hex").slice(0, 16)}`;
  const TEMP = `${FILE}.migrating.tmp`;
  const isTemp = (path: string) => path.endsWith(TEMP);
  const isBackup = (path: string) => path.endsWith(BACKUP);
  /** Starts on the fixture with these faults; the original must not have been replaced. */
  const notWritten = async (faults: Faults, reason: RegExp, left: string[]) => {
    const dir = dataDirOf(NAME);
    const fs = faultFs(faults);
    const { server, turns } = await start(dir, { fs });
    expect(server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_WRITE_FAILED" });
    expect(server.notReady!.reason).toMatch(reason);
    expect(server.notReady!.reason).toContain("the original file is unchanged");
    expect(server.notReady!.reason).not.toContain(dir);
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(left.sort());
    if (left.includes(BACKUP)) expect(readFileSync(join(dir, BACKUP)).equals(original)).toBe(true);
    // The rename over the original was never even tried.
    expect(fs.calls.filter((call) => call === `rename ${TEMP} -> ${FILE}`)).toHaveLength(faults.rename ? 1 : 0);
    expect(turns).toHaveLength(0);
    return { dir, fs };
  };

  it("several short writes that succeed in the end: every byte is written, and the migration is whole", async () => {
    const dir = dataDirOf(NAME);
    const fs = faultFs({ write: (_path, nth) => ({ write: nth % 3 === 0 ? 1 : 97 }) });
    const { server, turns } = await start(dir, { fs });
    expect(server.notReady).toBeNull();
    expect(fs.calls.filter((call) => call === `write ${TEMP}`).length).toBeGreaterThan(100);
    expect(fs.calls.filter((call) => call === `write ${BACKUP}`).length).toBeGreaterThan(100);
    expect(readFileSync(join(dir, BACKUP)).equals(original)).toBe(true);
    expect(onDisk(dir).engine).toMatchObject({ snapshotFormat: "sprout-engine-snapshot/v2", version: 2 });
    expect(onDisk(dir).host.surfaces).toEqual(JSON.parse(original.toString("utf8")).host.surfaces);
    // The order of the steps: the temp file is synced and read back BEFORE the rename, the directory after.
    const steps = fs.calls.filter((call) => !call.startsWith("write "));
    expect(steps).toEqual([`fsync ${BACKUP}`, `read ${BACKUP}`, "fsync directory", `fsync ${TEMP}`, `read ${TEMP}`, `rename ${TEMP} -> ${FILE}`, "fsync directory", `read ${FILE}`, ...steps.slice(8)]);
    // The everyday commits after it take the same short writes.
    await server.app.idle();
    expect(turns).toHaveLength(1);
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done", attempts: 2 });
  });

  it("a short write followed by ENOSPC, of the migrated file: the original was not replaced", async () => {
    const { fs } = await notWritten({ write: (path, nth) => (isTemp(path) ? (nth === 1 ? { write: 100 } : (() => { throw fileError("ENOSPC"); })()) : undefined) }, /step "write the migrated file beside the original" \(ENOSPC\)/, [FILE, BACKUP]);
    expect(fs.calls).toContain(`rm ${TEMP}`);
  });

  it("a short write followed by ENOSPC, of the backup: nothing is left but the original", async () => {
    await notWritten({ write: (path, nth) => (isBackup(path) ? (nth === 1 ? { write: 100 } : (() => { throw fileError("ENOSPC"); })()) : undefined) }, /step "write the backup of the original" \(ENOSPC\)/, [FILE]);
  });

  it("a write that makes no progress is a failure, not a loop", async () => {
    await notWritten({ write: (path, nth) => (isTemp(path) && nth > 1 ? { write: 0 } : isTemp(path) ? { write: 10 } : undefined) }, /reported 0 written/, [FILE, BACKUP]);
  });

  it("a write that reports more than it wrote is caught by the read-back BEFORE the rename", async () => {
    // The truncated file exists, complete as far as every return value says.
    await notWritten({ write: (path, _nth, length) => (isTemp(path) ? { write: Math.floor(length / 2), report: length } : undefined) }, /the migrated file \(still beside the original\) is \d+ bytes, not the \d+ that were written/, [FILE, BACKUP]);
    await notWritten({ write: (path, _nth, length) => (isBackup(path) ? { write: Math.floor(length / 2), report: length } : undefined) }, /the backup is \d+ bytes, not the \d+ that were written/, [FILE]);
    // The same size, other bytes.
    await notWritten({ read: (path) => (isTemp(path) ? Buffer.alloc(statSync(path).size, 0x20) : undefined) }, /does not hold the bytes that were written/, [FILE, BACKUP]);
  });

  it("a sync that fails, of a file or of the directory before the rename: not written", async () => {
    await notWritten({ fsync: (path) => { if (isTemp(path)) throw fileError("EIO"); } }, /step "write the migrated file beside the original" \(EIO\)/, [FILE, BACKUP]);
    await notWritten({ fsync: (path) => { if (isBackup(path)) throw fileError("EIO"); } }, /step "write the backup of the original" \(EIO\)/, [FILE]);
    // The directory, for the backup's name: a backup that is not known to be kept is taken away again.
    await notWritten({ fsync: (_path, directory) => { if (directory) throw fileError("EIO"); } }, /step "write the backup of the original" \(EIO\)/, [FILE]);
  });

  it("a rename that fails did not happen", async () => {
    await notWritten({ rename: () => { throw fileError("EIO"); } }, /step "rename the migrated file over the original" \(EIO\)/, [FILE, BACKUP]);
  });

  it("a cleanup that fails while an error is handled does not replace the error", async () => {
    const dir = dataDirOf(NAME);
    const { server } = await start(dir, { fs: faultFs({ write: (path) => (isTemp(path) ? (() => { throw fileError("ENOSPC"); })() : undefined), rm: () => { throw fileError("EACCES"); } }) });
    expect(server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_WRITE_FAILED" });
    expect(server.notReady!.reason).toMatch(/step "write the migrated file beside the original" \(ENOSPC\); the original file is unchanged/);
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(true);
    // The same for a backup that could not be taken away again.
    const other = dataDirOf(NAME);
    const second = await start(other, { fs: faultFs({ fsync: (path) => { if (isBackup(path)) throw fileError("EIO"); }, rm: () => { throw fileError("EACCES"); } }) });
    expect(second.server.notReady!.reason).toMatch(/step "write the backup of the original" \(EIO\)/);
    expect(readFileSync(join(other, FILE)).equals(original)).toBe(true);
  });

  it("the directory sync fails AFTER the rename: replaced and unconfirmed, not ready; a restart reads what is there", async () => {
    const dir = dataDirOf(NAME);
    let directorySyncs = 0;
    const first = await start(dir, { fs: faultFs({ fsync: (_path, directory) => { if (directory && ++directorySyncs === 2) throw fileError("EIO"); } }) });
    expect(first.server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_UNCONFIRMED" });
    const { reason } = first.server.notReady!;
    expect(reason).toMatch(/the migrated file REPLACED the original, and the step "sync the directory after the rename \(is the rename kept\?\)" failed \(EIO\)/);
    expect(reason).toContain(BACKUP);
    expect(reason).toContain("To recover: start the server again");
    expect(reason).not.toContain("unchanged");
    expect(first.lines.filter((line) => line.startsWith("NOT READY (LEGACY_MIGRATION_UNCONFIRMED)"))).toHaveLength(1);
    expect(first.lines[0]).toContain("HAS BEEN REPLACED");
    expect(first.lines.some((line) => line.includes("MIGRATED"))).toBe(false);
    // The file IS the migrated one; the original's bytes are in the backup; no temp file.
    expect(readFileSync(join(dir, FILE)).equals(original)).toBe(false);
    expect(onDisk(dir).engine).toMatchObject({ version: 2 });
    expect(readFileSync(join(dir, BACKUP)).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([FILE, BACKUP].sort());
    // Not ready on an unconfirmed file: the accepted action is NOT delivered, no write is taken.
    expect(first.turns).toHaveLength(0);
    expect((await first.get("/api/health")).body).toMatchObject({ ok: false, ready: false, notReady: { code: "LEGACY_MIGRATION_UNCONFIRMED" } });
    expect((await first.post("/api/action", request(NAME, 13).body)).body.error.code).toBe("NOT_READY");
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "running", attempts: 1 });
    await first.server.close();

    // Recovery 1: started again. The file there is V2: loaded like any other, no migration.
    let asked = 0;
    const second = await start(dir, {}, (text) => (asked++, convert(text)));
    expect(second.server.notReady).toBeNull();
    expect(asked).toBe(0);
    await second.server.app.idle();
    expect(second.turns).toHaveLength(1);
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done", attempts: 2 });
    expect((await second.state("ui-1")).revision).toBe(6);
    await second.server.close();

    // Recovery 2: the backup put back in the file's place. Migrated again, from the start.
    copyFileSync(join(dir, BACKUP), join(dir, FILE));
    const third = await start(dir, {}, (text) => (asked++, convert(text)));
    expect(third.server.notReady).toBeNull();
    expect(asked).toBe(1);
    await third.server.app.idle();
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done", attempts: 2 });
  });

  it("the read-back AFTER the rename differs: replaced and unconfirmed, not ready", async () => {
    const dir = dataDirOf(NAME);
    let renamed = false;
    const fs = faultFs({ rename: () => void (renamed = true), read: (path) => (renamed && path.endsWith(`/${FILE}`) ? Buffer.from("{}") : undefined) });
    const { server, turns, post } = await start(dir, { fs });
    expect(server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_UNCONFIRMED" });
    expect(server.notReady!.reason).toMatch(/REPLACED the original, and the step "read the migrated file back from its place" failed \(the migrated file in its place is 2 bytes, not the \d+ that were written\)/);
    expect(server.notReady!.reason).toContain(BACKUP);
    expect(readFileSync(join(dir, BACKUP)).equals(original)).toBe(true);
    expect(turns).toHaveLength(0);
    expect((await post("/api/state/propose", request(NAME, 12).body)).body.error.code).toBe("NOT_READY");
    // A read that throws, at the same step: the same state.
    const other = dataDirOf(NAME);
    let moved = false;
    const second = await start(other, { fs: faultFs({ rename: () => void (moved = true), read: (path) => { if (moved && path.endsWith(`/${FILE}`)) throw fileError("EIO"); return undefined; } }) });
    expect(second.server.notReady).toMatchObject({ code: "LEGACY_MIGRATION_UNCONFIRMED" });
    expect(second.server.notReady!.reason).toMatch(/"read the migrated file back from its place" failed \(EIO\)/);
  });

  it("a directory that cannot be synced on this filesystem (EINVAL, ENOTSUP) is not a failure", async () => {
    for (const code of ["EINVAL", "ENOTSUP"]) {
      const dir = dataDirOf(NAME);
      const { server } = await start(dir, { fs: faultFs({ fsync: (_path, directory) => { if (directory) throw fileError(code); } }) });
      expect([code, server.notReady]).toEqual([code, null]);
      await server.app.idle();
      expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done" });
    }
  });
});

describe("what the state engine's conversion makes of the fixtures, and where the source authority comes from afterwards", () => {
  it("legacy-quiet: every old state is kept as a recent revision, the last cause is the last stored write, the outbox is the legacy one", async () => {
    const dir = dataDirOf("legacy-quiet");
    const legacy = JSON.parse(JSON.parse(fixtureBytes("legacy-quiet").toString("utf8")).engine) as { outbox: unknown[]; records: { opResults: [string, { outcome: { revision: number; state: unknown } }][] }[] };
    const { server } = await start(dir);
    expect(server.notReady).toBeNull();
    const record = onDisk(dir).engine.records[0] as unknown as { revision: number; lastCause: unknown; recentSnapshots: { revision: number; state: unknown }[]; updatedByActor: string };
    // Revisions 1..4, each with the state the old server answered that write with (and the action's receipt state at 3).
    expect(record.recentSnapshots.map((entry) => entry.revision)).toEqual([1, 2, 3, 4]);
    for (const [, stored] of legacy.records[0]!.opResults) expect(record.recentSnapshots.find((entry) => entry.revision === stored.outcome.revision)!.state).toEqual(stored.outcome.state);
    // Inferred from the stored write that made the record's revision, by the record's last writer; no `source` (the legacy file has none).
    expect(record.lastCause).toEqual({ actorId: "agent:demo", operationId: "agent:demo:act_1:patch:2", baseRevision: 3 });
    expect(record.updatedByActor).toBe("agent:demo");
    // The outbox entry whose delivery is done is carried, not dropped and not delivered (the host's records decide).
    expect(onDisk(dir).engine.outbox).toEqual(legacy.outbox);
    expect(onDisk(dir).host.deliveries.act_1.status).toBe("done");
  });

  it("the authority of a migrated surface is its message's sourceRevision in the host part: new writes are judged against it", async () => {
    const dir = dataDirOf("legacy-quiet");
    const before = JSON.parse(fixtureBytes("legacy-quiet").toString("utf8")).host;
    expect(before.messages[SCOPE].filter((m: ChatAgentMessage) => m.kind === "agent" && m.surface).map((m: ChatAgentMessage) => [m.surface!.surfaceId, m.sourceRevision])).toEqual([["ui-1", 1], ["ui-2", 1]]);
    expect(before.sources).toBeUndefined();
    const { server, post, state } = await start(dir);
    const ui1 = { scopeId: SCOPE, surfaceId: "ui-1", surfaceGeneration: 1, stateSchemaVersion: 1 };
    expect(server.app.sourceRevision(ui1)).toBe(1);
    expect(server.app.sourceRevision({ ...ui1, surfaceId: "ui-2" })).toBe(1);
    const write = (operationId: string, sourceRevision: number) => post("/api/state/propose", { viewerId: "fixture-a", input: { identity: ui1, sourceRevision, expectedRevision: 4, operationId, operations: [{ op: "set", key: "note", value: operationId }] } });
    for (const sourceRevision of [0, 2]) expect((await write(`op-new-${sourceRevision}`, sourceRevision)).body.outcome).toMatchObject({ kind: "denied", code: "STALE_EVENT" });
    expect((await state("ui-1")).revision).toBe(4);
    expect((await write("op-new-1", 1)).body.outcome).toMatchObject({ kind: "accepted", revision: 5 });
    // The agent's old patch was sent with sourceRevision 0 (the old host's constant): its RETRY is still its receipt.
    expect(JSON.stringify(onDisk(dir).engine.records[0]!.opResults.map(([key]) => key))).toContain("agent:demo:act_1:patch:2");
  });

  it("legacy-generate-running: ui-3 (an answer that never got a source) is readable and takes no write", async () => {
    const dir = dataDirOf("legacy-generate-running");
    const { server, post, state } = await start(dir);
    const ui3 = { scopeId: SCOPE, surfaceId: "ui-3", surfaceGeneration: 1, stateSchemaVersion: 1 };
    expect(server.app.sourceRevision(ui3)).toBeNull();
    expect(await state("ui-3")).toMatchObject({ revision: 0, state: {} });
    for (const sourceRevision of [0, 1]) {
      const refused = await post("/api/state/propose", { viewerId: "fixture-a", input: { identity: ui3, sourceRevision, expectedRevision: 0, operationId: `op-ui3-${sourceRevision}`, operations: [{ op: "init", initialState: { a: 1 } }] } });
      expect([refused.status, refused.body.outcome.kind, refused.body.outcome.code]).toEqual([200, "denied", "UNSUPPORTED_CAPABILITY"]);
    }
    const action = await post("/api/action", { viewerId: "fixture-a", input: { identity: ui3, sourceRevision: 1, action: "reply", requestId: "req-ui3", expectedStateRevision: 0, payload: { text: "summarize" } }, gesture: request("legacy-quiet", 8).body.gesture });
    expect(action.body.outcome).toMatchObject({ kind: "denied", code: "UNSUPPORTED_CAPABILITY" });
    expect(await state("ui-3")).toMatchObject({ revision: 0, state: {} });
    expect(onDisk(dir).engine.records.map((r) => r.tupleKey)).toEqual([JSON.stringify([SCOPE, "ui-1"])]);
    expect(onDisk(dir).engine.outbox).toEqual([]);
  });
});

describe("legacy-quiet, migrated: everything that was settled stays settled", () => {
  const NAME = "legacy-quiet" as const;

  it("the whole file moves as one: the host part untouched, the engine part V2, the original kept beside it", async () => {
    const dir = dataDirOf(NAME);
    const original = fixtureBytes(NAME);
    const before = JSON.parse(original.toString("utf8")) as { host: any; engine: string };
    const { server, lines, turns, replay } = await start(dir);
    expect(server.notReady).toBeNull();
    expect((await replay({ n: 0, method: "GET", path: "/api/health", status: 200, response: null })).body).toEqual({ ok: true, provider: "scripted", model: null });

    const backups = backupsIn(dir);
    expect(backups).toEqual([`${FILE}.premigration-${createHash("sha256").update(original).digest("hex").slice(0, 16)}`]);
    expect(readFileSync(join(dir, backups[0]!)).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([FILE, backups[0]!].sort());
    const { file, engine, host } = onDisk(dir);
    expect(file.format).toBe(1);
    expect(host).toEqual(before.host);
    expect(engine).toMatchObject({ snapshotFormat: "sprout-engine-snapshot/v2", version: 2, actionSeq: 1 });
    expect(lines.filter((line) => line.includes("MIGRATED"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("MIGRATED"))).toContain(backups[0]!);

    // What a reader is shown is what the old server showed (requests 10 and 11 of the ledger).
    // The state read adds the field the old server did not have, `committed` (wire.ts,
    // StatePush): true, the migrated file was synced (and is again at start).
    const { committed, ...shown } = (await replay(request(NAME, 10))).body as { committed?: unknown };
    expect([shown, committed]).toEqual([request(NAME, 10).response, true]);
    expect((await replay(request(NAME, 11))).body).toEqual(request(NAME, 11).response);

    // act_1 is still in the outbox of the file and its delivery is done: it is NOT delivered again.
    expect(engine.outbox.map((entry) => entry.actionId)).toEqual(["act_1"]);
    await server.app.idle();
    expect(turns).toHaveLength(0);
    expect(onDisk(dir).host.deliveries.act_1).toEqual(before.host.deliveries.act_1);

    // A second start: a V2 file like any other. Nothing is migrated again, nothing delivered.
    await server.close();
    let asked = 0;
    const again = await start(dir, {}, (text) => (asked++, convert(text)));
    expect(again.server.notReady).toBeNull();
    expect(asked).toBe(0);
    await again.server.app.idle();
    expect(again.turns).toHaveLength(0);
    expect(backupsIn(dir)).toEqual(backups);
    expect((await again.replay(request(NAME, 11))).body).toEqual(request(NAME, 11).response);
  });

  it("an old write sent again is answered with its old outcome and raises no revision", async () => {
    const dir = dataDirOf(NAME);
    const { replay, state } = await start(dir);
    // Every accepted write of the ledger, and the retry the old server itself answered (request 7).
    for (const n of [7, 5, 4, 3, 7]) {
      const answer = await replay(request(NAME, n));
      expect([n, answer.status]).toEqual([n, 200]);
      expect(answer.body).toEqual(request(NAME, n).response);
    }
    expect(await state("ui-1")).toEqual(request(NAME, 10).response.snapshot);
    expect(onDisk(dir).engine.records.map((r) => [r.tupleKey, r.revision, r.opResults.length, r.actionReceipts.length])).toEqual([[JSON.stringify([SCOPE, "ui-1"]), 4, 4, 1]]);
  });

  it("the old action sent again is a duplicate of act_1: no new outbox entry, no turn", async () => {
    const dir = dataDirOf(NAME);
    const { server, replay, turns, messages } = await start(dir);
    for (const n of [9, 8]) {
      const answer = await replay(request(NAME, n));
      expect(answer.status).toBe(200);
      expect(answer.body.outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1", requestId: "act-req-1", committedStateRevision: 3, state: request(NAME, 9).response.outcome.state });
    }
    await server.app.idle();
    expect(turns).toHaveLength(0);
    expect(onDisk(dir).engine.outbox.map((entry) => entry.actionId)).toEqual(["act_1"]);
    expect(onDisk(dir).engine.actionSeq).toBe(1);
    expect(Object.keys(onDisk(dir).host.deliveries)).toEqual(["act_1"]);
    expect((await messages()).map((m) => m.id)).toEqual(request(NAME, 11).response.messages.map((m: ChatMessage) => m.id));
  });

  it("an old id with a changed intent is refused, for a write and for an action", async () => {
    const dir = dataDirOf(NAME);
    const { post, state, turns, server } = await start(dir);
    const write = structuredClone(request(NAME, 5).body);
    write.input.operations[0].value = "another note";
    expect((await post("/api/state/propose", write)).body.outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT", operationId: "op-set-2" });
    const moved = structuredClone(request(NAME, 5).body);
    moved.input.expectedRevision = 4;
    expect((await post("/api/state/propose", moved)).body.outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    const action = structuredClone(request(NAME, 8).body);
    action.input.payload = { text: "restyle" };
    expect((await post("/api/action", action)).body.outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT", requestId: "act-req-1" });
    // An action id is not a write id, and the other way round.
    const crossed = structuredClone(request(NAME, 5).body);
    crossed.input.operationId = "act-req-1";
    crossed.input.expectedRevision = 4;
    expect((await post("/api/state/propose", crossed)).body.outcome).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });
    await server.app.idle();
    expect(turns).toHaveLength(0);
    expect(await state("ui-1")).toEqual(request(NAME, 10).response.snapshot);
  });

  it("the conflicting write that was never stored gains no record, and is still a conflict", async () => {
    const dir = dataDirOf(NAME);
    const stale = request(NAME, 6);
    expect(stale.response.outcome.kind).toBe("conflict");
    const { replay, state } = await start(dir);
    const hasStale = () => JSON.stringify(onDisk(dir).engine.records.map((r) => r.opResults.map(([key]) => key))).includes("op-stale-1") || (onDisk(dir).host.known as string[]).some((key) => key.includes("op-stale-1"));
    expect(hasStale()).toBe(false);
    // Sent again it is judged NOW, as a request never seen: the surface moved on, a conflict.
    const answer = await replay(stale);
    expect(answer.body.outcome).toMatchObject({ kind: "conflict", revision: 4, operationId: "op-stale-1" });
    expect(answer.body.outcome.state).toEqual(request(NAME, 10).response.snapshot.state);
    expect(hasStale()).toBe(false);
    expect((await state("ui-1")).revision).toBe(4);
  });

  it("ui-2 (known to the host, never written) stays uninitialised until someone writes it", async () => {
    const dir = dataDirOf(NAME);
    const { state, post } = await start(dir);
    expect(onDisk(dir).host.surfaces.map((s: { surfaceId: string }) => s.surfaceId)).toEqual(["ui-1", "ui-2"]);
    expect(onDisk(dir).engine.records.map((r) => r.tupleKey)).toEqual([JSON.stringify([SCOPE, "ui-1"])]);
    expect(await state("ui-2")).toMatchObject({ revision: 0, state: {} });
    expect(onDisk(dir).engine.records.map((r) => r.tupleKey)).toEqual([JSON.stringify([SCOPE, "ui-1"])]);
    // Its first write is an init on revision 0, as for a surface that was never there.
    const identity = { scopeId: SCOPE, surfaceId: "ui-2", surfaceGeneration: 1, stateSchemaVersion: 1 };
    const init = await post("/api/state/propose", { viewerId: "fixture-b", input: { identity, sourceRevision: 1, expectedRevision: 0, operationId: "op-ui2-init", operations: [{ op: "init", initialState: { count: 0 } }] } });
    expect(init.body.outcome).toMatchObject({ kind: "accepted", revision: 1, state: { count: 0 } });
    expect((await state("ui-1")).revision).toBe(4);
  });
});

describe("legacy-unfinished-action, migrated: the accepted action is finished, once", () => {
  const NAME = "legacy-unfinished-action" as const;

  it("act_2 resumes, its tool calls are answered from the journal, the state stays at revision 6, it ends done", async () => {
    const dir = dataDirOf(NAME);
    const before = JSON.parse(fixtureBytes(NAME).toString("utf8")).host;
    expect(before.deliveries.act_2).toMatchObject({ status: "running", attempts: 1 });
    expect(before.deliveries.act_2.journal).toHaveLength(2);
    const observed = ledger(NAME).restartControl!.observed;

    const { server, turns, state, messages, replay } = await start(dir);
    expect(server.notReady).toBeNull();
    // The migrated file, before the turn ended, still says what the legacy one said.
    await server.app.idle();
    // Delivered again, once, and only act_2 (act_1 is done).
    expect(turns.map((turn) => [turn.kind, turn.action?.name, turn.surfaceId])).toEqual([["action", "reply", "ui-1"]]);
    const after = onDisk(dir);
    expect(after.host.deliveries.act_2).toMatchObject({ status: observed["delivery after"].status, attempts: observed["delivery after"].attempts });
    // The journal is the old run's, to the letter: both calls were answered from it, none was made.
    expect(after.host.deliveries.act_2.journal).toEqual(before.deliveries.act_2.journal);
    expect(after.host.deliveries.act_1).toEqual(before.deliveries.act_1);
    // No extra revision: the patch the first run saved is not applied a second time.
    expect(await state("ui-1")).toMatchObject(observed["state after"]);
    expect(after.engine.records[0]).toMatchObject({ revision: 6 });
    expect(after.engine.records[0]!.opResults).toHaveLength(6);
    const reply = (await messages()).find((m) => m.id === "r_act_2") as ChatAgentMessage;
    expect(reply).toMatchObject({ status: "done", text: observed["reply message after"].text, tools: observed["reply message after"].tools });
    expect((await messages()).map((m) => `${m.id} ${m.kind}${m.kind === "agent" ? ` ${m.status}` : ""}`)).toEqual(observed["messages after"]);
    expect(after.host.turns[SCOPE].filter((turn: { turnId: string }) => turn.turnId === "act_2").map((turn: { status: string }) => turn.status)).toEqual(observed["turn entries for the action"]);

    // The same action sent again: a duplicate of act_2, and nothing runs.
    const again = await replay(request(NAME, 13));
    expect(again.body.outcome).toMatchObject(observed["the same action sent again afterwards"]);
    await server.app.idle();
    expect(turns).toHaveLength(1);
    expect((await state("ui-1")).revision).toBe(6);
    expect(onDisk(dir).engine.actionSeq).toBe(2);
    // And the writes of before it are still the old requests.
    expect((await replay(request(NAME, 12))).body).toEqual(request(NAME, 12).response);
  });

  it("a restart in the middle of the resumed turn finishes it on the next start, still without a new revision", async () => {
    const dir = dataDirOf(NAME);
    // Not delivered at this start (as if the process died right after the migration was written).
    const first = await start(dir, { holdDeliveries: true });
    expect(first.server.notReady).toBeNull();
    expect(onDisk(dir).engine).toMatchObject({ version: 2 });
    expect(onDisk(dir).engine.outbox.map((entry) => entry.actionId)).toEqual(["act_2"]);
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "running", attempts: 1 });
    await first.server.kill();

    const second = await start(dir);
    await second.server.app.idle();
    expect(second.turns).toHaveLength(1);
    expect(onDisk(dir).host.deliveries.act_2).toMatchObject({ status: "done", attempts: 2 });
    expect((await second.state("ui-1")).revision).toBe(6);
  });
});

describe("legacy-generate-running, migrated: the interrupted answer ends failed and is not written again", () => {
  const NAME = "legacy-generate-running" as const;

  it("a_3 ends failed by the host's rule; the same message sent again is a duplicate; nothing is generated", async () => {
    const dir = dataDirOf(NAME);
    const before = JSON.parse(fixtureBytes(NAME).toString("utf8")).host;
    const old = before.messages[SCOPE].find((m: ChatMessage) => m.id === "a_3");
    expect(old).toMatchObject({ status: "running", text: "", version: 1 });
    const observed = ledger(NAME).restartControl!.observed;

    const { server, turns, messages, replay, state } = await start(dir);
    expect(server.notReady).toBeNull();
    await server.app.idle();
    const failed = (await messages()).find((m) => m.id === "a_3") as ChatAgentMessage;
    expect(failed).toMatchObject({ status: "failed", error: "the server restarted while this answer was being written", text: "", version: 2, sourceRevision: 0 });
    expect(failed.source).toBeUndefined();
    expect(JSON.stringify(observed)).toContain("the server restarted while this answer was being written");
    // In the file too, with the engine part V2.
    expect(onDisk(dir).host.messages[SCOPE].find((m: ChatMessage) => m.id === "a_3")).toMatchObject({ status: "failed", version: 2 });
    expect(onDisk(dir).engine).toMatchObject({ version: 2 });

    const again = await replay(request(NAME, 12));
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, userMessage: { id: "u_3", clientMessageId: "m-fixture-0003" }, agentMessage: { id: "a_3", status: "failed" } });
    await server.app.idle();
    expect(turns).toHaveLength(0);
    expect(onDisk(dir).host.generateSeq).toBe(3);
    expect((await messages()).map((m) => m.id)).toEqual(before.messages[SCOPE].map((m: ChatMessage) => m.id));
    // ui-3 (the failed answer's surface) has no state; ui-1 is where it was.
    expect(onDisk(dir).engine.records.map((r) => r.tupleKey)).toEqual([JSON.stringify([SCOPE, "ui-1"])]);
    expect((await state("ui-1")).revision).toBe(4);
  });
});
