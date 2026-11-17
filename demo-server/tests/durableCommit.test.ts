// The everyday durable commit (app.ts, persist) and the file steps it is made of
// (durableFile.ts), with a file layer that writes short, fails, or lies (faultFs.ts).
//
// A commit that fails BEFORE its rename was not applied: memory is put back, the host goes
// on. One that fails AFTER it is unconfirmed: the host halts, and the file that is really
// there decides at the next start.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurabilityError, HaltedError, UnconfirmedError } from "../src/app";
import { DurableStepError, fsyncDirectory, nodeFs, verifyFile, writeAll, writeFileSynced } from "../src/durableFile";
import { ScriptedProvider } from "../src/provider";
import type { ModelProvider, TurnRequest } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { SOURCES_AT_1, A, GESTURE, act, cleanDirs, ident, init, makeApp, set, tempDir } from "./helpers";

const FILE = "sprout-demo.json";
const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});
const onDisk = (dir: string) => {
  const file = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { engine: string; host: { deliveries: Record<string, { status: string; attempts: number }>; known: string[] } };
  return { host: file.host, engine: JSON.parse(file.engine) as { outbox: { actionId: string }[]; records: { revision: number; state: Record<string, unknown> }[] } };
};
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
};

describe("the file steps", () => {
  it("writeAll writes every byte through short writes, and fails on a write that makes no progress", () => {
    const dir = tempDir();
    const bytes = Buffer.from("0123456789".repeat(100));
    writeFileSynced(faultFs({ write: (_path, nth) => ({ write: nth }) }), join(dir, "a"), bytes, "wx");
    expect(readFileSync(join(dir, "a")).equals(bytes)).toBe(true);
    expect(() => writeFileSynced(faultFs({ write: () => ({ write: 0 }) }), join(dir, "b"), bytes, "wx")).toThrow(DurableStepError);
    // A count that cannot be: more than was asked for, or not a number.
    const fd = nodeFs.openSync(join(dir, "c"), "w", 0o600);
    expect(() => writeAll({ ...nodeFs, writeSync: () => bytes.length + 1 }, fd, bytes)).toThrow(/reported 1001 written/);
    expect(() => writeAll({ ...nodeFs, writeSync: () => Number.NaN }, fd, bytes)).toThrow(DurableStepError);
    nodeFs.closeSync(fd);
    // "wx" does not write over a file that is there.
    expect(() => writeFileSynced(nodeFs, join(dir, "a"), bytes, "wx")).toThrow(/EEXIST/);
    // The error of the write is the one reported when the close fails too.
    expect(thrown(() => writeFileSynced({ ...nodeFs, writeSync: () => { throw fileError("ENOSPC"); }, closeSync: (fd2) => { nodeFs.closeSync(fd2); throw fileError("EIO"); } }, join(dir, "d"), bytes, "w"))).toMatchObject({ code: "ENOSPC" });
  });

  it("verifyFile tells a file of another size or other bytes", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a"), "abcdef");
    verifyFile(nodeFs, join(dir, "a"), Buffer.from("abcdef"), "the file");
    expect(() => verifyFile(nodeFs, join(dir, "a"), Buffer.from("abcdefgh"), "the file")).toThrow("the file is 6 bytes, not the 8 that were written");
    expect(() => verifyFile(nodeFs, join(dir, "a"), Buffer.from("abcdeX"), "the file")).toThrow("the file does not hold the bytes that were written");
    expect(() => verifyFile(nodeFs, join(dir, "missing"), Buffer.from("a"), "the file")).toThrow(/ENOENT/);
  });

  it("fsyncDirectory fails closed: only 'no such thing here' is passed over", () => {
    const dir = tempDir();
    fsyncDirectory(nodeFs, dir);
    const failing = (code: string) => faultFs({ fsync: () => { throw fileError(code); } });
    for (const code of ["EIO", "ENOSPC", "EBADF", "EROFS", "EACCES", "EPERM"]) expect([code, (thrown(() => fsyncDirectory(failing(code), dir, "linux")) as { code?: string } | null)?.code]).toEqual([code, code]);
    for (const code of ["EINVAL", "ENOTSUP"]) expect([code, thrown(() => fsyncDirectory(failing(code), dir, "linux"))]).toEqual([code, null]);
    // A directory that cannot even be opened is an error here...
    expect(thrown(() => fsyncDirectory(nodeFs, join(dir, "missing"), "linux"))).toMatchObject({ code: "ENOENT" });
    expect(thrown(() => fsyncDirectory({ ...nodeFs, openSync: () => { throw fileError("EMFILE"); } }, dir, "darwin"))).toMatchObject({ code: "EMFILE" });
    // ...and what Windows always answers, there.
    expect(thrown(() => fsyncDirectory({ ...nodeFs, openSync: () => { throw fileError("EPERM"); } }, dir, "win32"))).toBeNull();
    expect(thrown(() => fsyncDirectory(failing("EPERM"), dir, "win32"))).toBeNull();
    // What it returns: true ONLY when the directory was really synced; a tolerated "not supported" (EINVAL / ENOTSUP, win32) is false (app.ts: never `committed`).
    expect(fsyncDirectory(nodeFs, dir, "linux")).toBe(true);
    for (const code of ["EINVAL", "ENOTSUP"]) expect([code, fsyncDirectory(failing(code), dir, "linux")]).toEqual([code, false]);
    expect(fsyncDirectory(failing("EPERM"), dir, "win32")).toBe(false);
    expect(fsyncDirectory({ ...nodeFs, openSync: () => { throw fileError("EPERM"); } }, dir, "win32")).toBe(false);
  });
});

describe("the everyday commit", () => {
  const surface = ident("todos", "scope-1");

  it("takes short writes that succeed in the end", () => {
    const dir = tempDir();
    const fs = faultFs({ write: (_path, nth) => ({ write: nth % 2 ? 5 : 1 }) });
    const app = makeApp(dir, { fs });
    expect(app.propose(A, init(surface, "op-1", { note: "x".repeat(500) }))).toMatchObject({ kind: "accepted", revision: 1 });
    expect(fs.calls.filter((call) => call === `write ${FILE}.tmp`).length).toBeGreaterThan(50);
    expect(existsSync(join(dir, `${FILE}.tmp`))).toBe(false);
    // The file is whole: another host reads it.
    expect(makeApp(dir).read(A, surface)).toMatchObject({ revision: 1, state: { note: "x".repeat(500) } });
  });

  it("failing BEFORE the rename (a short write, then ENOSPC): not applied, rolled back, still serving", () => {
    const dir = tempDir();
    const faults: Faults = {};
    const lines: string[] = [];
    const app = makeApp(dir, { fs: faultFs(faults), log: (line) => void lines.push(line) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    const before = readFileSync(join(dir, FILE));

    faults.write = (_path, nth) => (nth === 1 ? { write: 20 } : (() => { throw fileError("ENOSPC"); })());
    const error = thrown(() => app.propose(A, set(surface, "op-2", 1, "note", "lost")));
    expect(error).toBeInstanceOf(DurabilityError);
    expect(error).not.toBeInstanceOf(UnconfirmedError);
    expect((error as Error).message).toBe("the change could not be saved; it was not applied");
    // The file was never replaced, no temp file stays, memory is the file's again.
    expect(readFileSync(join(dir, FILE)).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual([FILE]);
    expect(app.read(A, surface)).toMatchObject({ revision: 1, state: { note: "" } });
    expect(app.halted).toBeNull();
    expect(lines.join("\n")).toContain("durable write FAILED before the file was replaced (ENOSPC)");

    // A write that reports all of it and wrote half is NOT caught by the everyday commit's
    // count (only the migration reads its file back); what it must not do is go unnoticed
    // when the count itself is short and nothing more comes.
    faults.write = () => ({ write: 0 });
    expect(thrown(() => app.propose(A, set(surface, "op-2", 1, "note", "lost")))).toBeInstanceOf(DurabilityError);
    faults.write = undefined;
    faults.rename = () => { throw fileError("EIO"); };
    expect(thrown(() => app.propose(A, set(surface, "op-2", 1, "note", "lost")))).toBeInstanceOf(DurabilityError);
    expect(readFileSync(join(dir, FILE)).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual([FILE]);

    // Still serving: the same id, once the disk takes it, is a new request and is applied.
    faults.rename = undefined;
    expect(app.halted).toBeNull();
    expect(app.propose(A, set(surface, "op-2", 1, "note", "kept"))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(makeApp(dir).read(A, surface)).toMatchObject({ revision: 2, state: { note: "kept" } });
  });

  it("a cleanup that fails while the error is handled does not replace it", () => {
    const dir = tempDir();
    const faults: Faults = {};
    const app = makeApp(dir, { fs: faultFs(faults) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    faults.write = () => { throw fileError("ENOSPC"); };
    faults.rm = () => { throw fileError("EACCES"); };
    const error = thrown(() => app.propose(A, set(surface, "op-2", 1, "note", "lost")));
    expect(error).toBeInstanceOf(DurabilityError);
    expect((error as Error).message).toBe("the change could not be saved; it was not applied");
    expect(app.halted).toBeNull();
    expect(app.read(A, surface)).toMatchObject({ revision: 1 });
    faults.write = undefined;
    expect(app.propose(A, set(surface, "op-2", 1, "note", "kept"))).toMatchObject({ kind: "accepted", revision: 2 });
  });

  it("failing AFTER the rename: unconfirmed, the host halts; a restart reads the file and the same id gets its recorded outcome", () => {
    const dir = tempDir();
    const faults: Faults = {};
    const lines: string[] = [];
    const app = makeApp(dir, { fs: faultFs(faults), log: (line) => void lines.push(line) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    const before = readFileSync(join(dir, FILE));

    faults.fsync = (_path, directory) => { if (directory) throw fileError("EIO"); };
    const write = set(surface, "op-2", 1, "note", "maybe");
    const error = thrown(() => app.propose(A, write));
    expect(error).toBeInstanceOf(UnconfirmedError);
    expect((error as Error).message).toContain("its result is unconfirmed (not refused)");
    // NOT the ordinary rollback: the file is the new one, and memory says what the file says.
    expect(readFileSync(join(dir, FILE)).equals(before)).toBe(false);
    expect(onDisk(dir).engine.records[0]).toMatchObject({ revision: 2, state: { note: "maybe" } });
    expect(app.read(A, surface)).toMatchObject({ revision: 2, state: { note: "maybe" } });
    expect(app.halted).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    expect(app.halted!.reason).toContain("(EIO)");
    expect(lines.filter((line) => line.startsWith("durable write UNCONFIRMED"))).toHaveLength(1);

    // Halted, also when the disk is well again: no write, no action, no turn; nothing more is written.
    faults.fsync = undefined;
    const unconfirmed = readFileSync(join(dir, FILE));
    expect(thrown(() => app.propose(A, write))).toBeInstanceOf(HaltedError);
    expect(thrown(() => app.propose(A, set(surface, "op-3", 2, "note", "more")))).toBeInstanceOf(HaltedError);
    expect(thrown(() => app.action(A, act(surface, "req-1", 2), GESTURE))).toBeInstanceOf(HaltedError);
    expect(readFileSync(join(dir, FILE)).equals(unconfirmed)).toBe(true);
    expect(app.read(A, surface)).toMatchObject({ revision: 2 });

    // The next start decides from the file that is there. Here the disk kept it: the same
    // id is the recorded request (its outcome, no new revision); another body under it is refused.
    const next = makeApp(dir);
    expect(next.halted).toBeNull();
    expect(next.propose(A, write)).toMatchObject({ kind: "accepted", revision: 2, state: { note: "maybe" }, operationId: "op-2" });
    expect(next.read(A, surface)).toMatchObject({ revision: 2 });
    expect(next.propose(A, set(surface, "op-2", 1, "note", "another"))).toMatchObject({ kind: "denied", code: "REQUEST_ID_CONFLICT" });

    // Had the disk NOT kept it (the file of before is what is there), the same id is a new request.
    const lost = tempDir();
    mkdirSync(lost, { recursive: true });
    writeFileSync(join(lost, FILE), before);
    expect(makeApp(lost).propose(A, write)).toMatchObject({ kind: "accepted", revision: 2, state: { note: "maybe" } });
  });

  it("over HTTP: RESULT_UNCONFIRMED for that request, NOT_READY after it, the reason at the health; an accepted action is delivered by the next start only", async () => {
    const dir = tempDir();
    const faults: Faults = {};
    const turns: TurnRequest[] = [];
    const inner = new ScriptedProvider({ chunkSize: 64 });
    const provider: ModelProvider = { name: "scripted", model: null, runTurn: (turn, io) => (turns.push(turn), inner.runTurn(turn, io)) };
    const open = async (fs?: ReturnType<typeof faultFs>) => {
      const server = createDemoServer({ ...SOURCES_AT_1, dataDir: dir, provider, ...(fs ? { fs } : {}) });
      servers.push(server);
      const { url } = await server.listen(0);
      const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
      const post = async (path: string, body: unknown) => {
        const response = await fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: response.status, body: (await response.json()) as any };
      };
      const get = async (path: string) => {
        const response = await fetch(url + path, { headers });
        return { status: response.status, body: (await response.json()) as any };
      };
      return { server, post, get };
    };
    const first = await open(faultFs(faults));
    expect((await first.post("/api/state/propose", { viewerId: "a", input: init(surface, "op-1", { done: {}, note: "" }) })).body.outcome.kind).toBe("accepted");
    expect(first.server.notReady).toBeNull();

    // The action is accepted, its commit renamed, and the directory sync fails.
    faults.fsync = (_path, directory) => { if (directory) throw fileError("EIO"); };
    const action = { viewerId: "a", input: act(surface, "req-1", 1), gesture: GESTURE };
    const answer = await first.post("/api/action", action);
    expect([answer.status, answer.body.error.code]).toEqual([503, "RESULT_UNCONFIRMED"]);
    expect(answer.body.error.message).toContain("unconfirmed (not refused)");
    faults.fsync = undefined;

    expect(first.server.notReady).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    const health = await first.get("/api/health");
    expect(health.status).toBe(503);
    expect(health.body).toMatchObject({ ok: false, ready: false, notReady: { code: "DURABILITY_UNCONFIRMED" } });
    for (const [path, body] of [["/api/action", action], ["/api/state/propose", { viewerId: "a", input: set(surface, "op-2", 1, "note", "x") }], ["/api/chat/send", { viewerId: "a", scopeId: "scope-1", clientMessageId: "m-0000001", text: "a counter" }]] as const) {
      const refused = await first.post(path, body);
      expect([path, refused.status, refused.body.error.code]).toEqual([path, 503, "NOT_READY"]);
    }
    // Reads still answer, from what the file holds.
    expect((await first.get("/api/state?viewerId=a&scopeId=scope-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1")).body.snapshot).toMatchObject({ revision: 1 });
    // The action is in the file, accepted, and was NOT delivered: no turn ran.
    await first.server.app.idle();
    expect(turns).toHaveLength(0);
    expect(onDisk(dir).engine.outbox.map((entry) => entry.actionId)).toEqual(["act_1"]);
    expect(onDisk(dir).host.deliveries.act_1).toMatchObject({ status: "queued", attempts: 0 });
    await first.server.close();

    // The next start: the file kept the action, so it is delivered, once; the same request is its duplicate.
    const second = await open();
    expect(second.server.notReady).toBeNull();
    expect((await second.get("/api/health")).body).toEqual({ ok: true, provider: "scripted", model: null });
    await second.server.app.idle();
    expect(turns).toHaveLength(1);
    expect(onDisk(dir).host.deliveries.act_1).toMatchObject({ status: "done", attempts: 1 });
    const again = await second.post("/api/action", action);
    expect(again.body.outcome).toMatchObject({ kind: "receipt", status: "duplicate", actionId: "act_1" });
    await second.server.app.idle();
    expect(turns).toHaveLength(1);
  });

  it("a turn that is running when a commit goes unconfirmed is stopped, and writes nothing more", async () => {
    const dir = tempDir();
    const faults: Faults = {};
    let entered!: () => void;
    const inTurn = new Promise<void>((resolve) => (entered = resolve));
    let signal: AbortSignal | null = null;
    const provider: ModelProvider = {
      name: "scripted",
      model: null,
      runTurn: (_turn, io) => {
        signal = io.signal;
        entered();
        return new Promise<void>((_resolve, reject) => io.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      },
    };
    const app = makeApp(dir, { provider, fs: faultFs(faults) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    const events: string[] = [];
    const turn = app.generate(A, { viewerId: "a", prompt: "a counter" }, (event) => void events.push(event.type), new AbortController().signal, { scopeId: "scope-1", clientMessageId: "m-0000001", delivery: "stream" });
    await inTurn;
    faults.fsync = (_path, directory) => { if (directory) throw fileError("EIO"); };
    expect(thrown(() => app.propose(A, set(surface, "op-2", 1, "note", "maybe")))).toBeInstanceOf(UnconfirmedError);
    faults.fsync = undefined;
    const unconfirmed = readFileSync(join(dir, FILE));
    await turn;
    expect(signal!.aborted).toBe(true);
    expect(events.at(-1)).toBe("error");
    // The turn's end was not written: the file is the unconfirmed commit's, to the byte.
    expect(readFileSync(join(dir, FILE)).equals(unconfirmed)).toBe(true);
    await expect(app.generate(A, { viewerId: "a", prompt: "again" }, () => undefined, new AbortController().signal)).rejects.toBeInstanceOf(HaltedError);
  });
});
