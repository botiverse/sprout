// `committed` on every snapshot the server sends (wire.ts, StatePush), and on GET
// /api/state: true ONLY for a snapshot built from the record of the last CONFIRMED commit
// (app.ts, `confirmedSnapshots` / `toSend`) of a host that is not halted. Never "the host is
// healthy" alone, never "it has an origin".
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DemoApp } from "../src/app";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ServerEvent } from "../src/wire";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
import { A, SOURCES_AT_1, cleanDirs, ident, init, makeApp, set, tempDir } from "./helpers";

const servers: DemoServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const surface = ident("todos", "scope-1");
const other = ident("other", "scope-1");
type Snap = Extract<ServerEvent, { type: "snapshot" }>;
/** What a connect made now is sent first: its snapshots, by surface id. */
function greeting(app: DemoApp, scopeId = "scope-1"): { snapshots: Record<string, Snap>; halted: boolean } {
  const events: ServerEvent[] = [];
  app.subscribe(scopeId, (event) => void events.push(event))();
  const snapshots: Record<string, Snap> = {};
  for (const event of events) if (event.type === "snapshot") snapshots[event.identity.surfaceId] = event;
  return { snapshots, halted: events.some((event) => event.type === "halted") };
}
/** Every snapshot published to a scope from now on. */
function listen(app: DemoApp, scopeId = "scope-1"): Snap[] {
  const got: Snap[] = [];
  app.subscribe(scopeId, (event) => void (event.type === "snapshot" && got.push(event)));
  got.length = 0;
  return got;
}
const directorySyncFails: Faults["fsync"] = (_path, directory) => {
  if (directory) throw fileError("EIO");
};

describe("the confirmed record: `committed` is true only for the snapshot a confirmed commit wrote", () => {
  it("after a confirmed persist(): the live push, a greeting and a viewer's read are committed, and equal what was written; the record is frozen", () => {
    const app = makeApp(tempDir());
    const pushes = listen(app);
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    expect(app.propose(A, set(surface, "op-2", 1, "note", "one"))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(pushes.map((push) => [push.revision, push.committed, push.origin?.operationId])).toEqual([[1, true, "op-1"], [2, true, "op-2"]]);
    expect(pushes[1]).toMatchObject({ identity: surface, state: { note: "one" } });
    const { snapshots } = greeting(app);
    expect(snapshots.todos).toMatchObject({ revision: 2, state: { note: "one" }, origin: null, committed: true });
    expect(app.readForViewer(A, surface)).toEqual({ snapshot: { identity: surface, revision: 2, state: { note: "one" } }, committed: true });
    // What is sent is a copy built from the record; the record itself is immutable.
    const record = (app as unknown as { confirmedSnapshots: Map<string, { state: object }> }).confirmedSnapshots;
    for (const entry of record.values()) expect([Object.isFrozen(entry), Object.isFrozen(entry.state)]).toEqual([true, true]);
    expect(Object.isFrozen(snapshots.todos!.state)).toBe(false);
  });

  it("false while memory is AHEAD of the record: the engine has the change and persist() has not returned (the host is not halted)", () => {
    const faults: Faults = {};
    const app = makeApp(tempDir(), { fs: faultFs(faults) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    const seen: { halted: unknown; memory: number; read: unknown; greeting: unknown }[] = [];
    // Inside persist(): after the engine's commit, at the sync of the file being written.
    faults.fsync = (path, directory) => {
      if (directory || !path.endsWith(".tmp")) return;
      seen.push({ halted: app.halted, memory: app.read(A, surface)!.revision, read: app.readForViewer(A, surface), greeting: greeting(app).snapshots.todos });
    };
    expect(app.propose(A, set(surface, "op-2", 1, "note", "two"))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ halted: null, memory: 2, read: { snapshot: { revision: 2 }, committed: false }, greeting: { revision: 2, committed: false } });
    // persist() returned: the same snapshot is now the record's.
    faults.fsync = undefined;
    expect(app.readForViewer(A, surface)).toMatchObject({ snapshot: { revision: 2 }, committed: true });
  });

  it("a platform that cannot sync a directory (EINVAL / ENOTSUP, tolerated): the write stands, but nothing is committed", () => {
    for (const code of ["EINVAL", "ENOTSUP"]) {
      const faults: Faults = {};
      const app = makeApp(tempDir(), { fs: faultFs(faults) });
      const pushes = listen(app);
      expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
      faults.fsync = (_path, directory) => {
        if (directory) throw fileError(code);
      };
      // Not halted (the platform's limit is tolerated), the change is saved and pushed, but it is not CONFIRMED durable.
      expect(app.propose(A, set(surface, "op-2", 1, "note", "two"))).toMatchObject({ kind: "accepted", revision: 2 });
      expect(app.halted).toBeNull();
      expect(pushes.map((push) => [push.revision, push.committed])).toEqual([[1, true], [2, false]]);
      expect(greeting(app).snapshots.todos).toMatchObject({ revision: 2, committed: false });
      expect(app.readForViewer(A, surface)).toMatchObject({ snapshot: { revision: 2 }, committed: false });
      // A later commit whose directory sync really happens is confirmed again.
      faults.fsync = undefined;
      expect(app.propose(A, set(surface, "op-3", 2, "note", "three"))).toMatchObject({ kind: "accepted", revision: 3 });
      expect(app.readForViewer(A, surface)).toMatchObject({ snapshot: { revision: 3 }, committed: true });
    }
  });

  it("win32, where a directory cannot be synced (tolerated): writes stand, nothing is committed, at start or later; on a supporting platform the same file is", () => {
    const dir = tempDir();
    const first = makeApp(dir);
    expect(first.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    const lines: string[] = [];
    const win = makeApp(dir, { platform: "win32", fs: faultFs({ fsync: (_path, directory) => { if (directory) throw fileError("EPERM"); } }), log: (line) => void lines.push(line) });
    expect(win.halted).toBeNull();
    expect(lines).toContain("the data directory cannot be synced on this platform: no snapshot is sent as committed");
    expect(greeting(win).snapshots.todos).toMatchObject({ revision: 1, committed: false });
    const pushes = listen(win);
    expect(win.propose(A, set(surface, "op-2", 1, "note", "two"))).toMatchObject({ kind: "accepted", revision: 2 });
    expect(pushes.map((push) => [push.revision, push.committed])).toEqual([[2, false]]);
    expect(win.readForViewer(A, surface)).toMatchObject({ snapshot: { revision: 2 }, committed: false });
    expect(greeting(makeApp(dir)).snapshots.todos).toMatchObject({ revision: 2, committed: true });
  });

  it("a commit that fails BEFORE the rename: memory is put back to the record, and is committed again", () => {
    const faults: Faults = {};
    const app = makeApp(tempDir(), { fs: faultFs(faults) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    faults.rename = () => {
      throw fileError("EIO");
    };
    expect(() => app.propose(A, set(surface, "op-2", 1, "note", "lost"))).toThrow(/could not be saved/);
    expect(app.halted).toBeNull();
    expect(app.readForViewer(A, surface)).toEqual({ snapshot: { identity: surface, revision: 1, state: { note: "" } }, committed: true });
  });

  it("halted after the rename (result unconfirmed): false for the surface whose memory is ahead AND for one whose memory equals the record; a greeting during the halt says false and `halted`", () => {
    const faults: Faults = {};
    const app = makeApp(tempDir(), { fs: faultFs(faults) });
    expect(app.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    expect(app.propose(A, init(other, "op-o", { n: 0 })).kind).toBe("accepted");
    expect(greeting(app).snapshots).toMatchObject({ todos: { committed: true }, other: { committed: true } });
    const pushes = listen(app);
    faults.fsync = directorySyncFails;
    expect(() => app.propose(A, set(surface, "op-2", 1, "note", "maybe"))).toThrow(/unconfirmed/);
    faults.fsync = undefined;
    expect(app.halted).toMatchObject({ code: "DURABILITY_UNCONFIRMED" });
    // No push for the unconfirmed commit.
    expect(pushes).toEqual([]);
    // Memory holds the unconfirmed revision 2: shown, not committed.
    expect(app.readForViewer(A, surface)).toMatchObject({ snapshot: { revision: 2, state: { note: "maybe" } }, committed: false });
    // The other surface: memory is exactly the record, but the host is halted.
    expect(app.readForViewer(A, other)).toMatchObject({ snapshot: { revision: 1 }, committed: false });
    const during = greeting(app);
    expect(during.halted).toBe(true);
    expect(during.snapshots).toMatchObject({ todos: { revision: 2, committed: false }, other: { revision: 1, committed: false } });
    // The long-poll greeting: the same rule.
    const polled = app.pollConnect("scope-1").events.filter((event): event is Snap & { seq: number } => event.type === "snapshot");
    expect(polled.map((event) => [event.identity.surfaceId, event.committed])).toEqual([["todos", false], ["other", false]]);
  });

  it("a restart: the loaded file is committed once it is synced at start; if that sync fails, nothing is committed until a write is confirmed", () => {
    const dir = tempDir();
    const first = makeApp(dir);
    expect(first.propose(A, init(surface, "op-1", { note: "" })).kind).toBe("accepted");
    expect(greeting(makeApp(dir)).snapshots.todos).toMatchObject({ revision: 1, committed: true });

    const faults: Faults = { fsync: (path) => { if (path.endsWith("sprout-demo.json")) throw fileError("EIO"); } };
    const lines: string[] = [];
    const unsynced = makeApp(dir, { fs: faultFs(faults), log: (line) => void lines.push(line) });
    expect(unsynced.halted).toBeNull();
    expect(lines.some((line) => line.startsWith("the data file could not be synced at start (EIO)"))).toBe(true);
    expect(greeting(unsynced).snapshots.todos).toMatchObject({ revision: 1, committed: false });
    expect(unsynced.readForViewer(A, surface)).toMatchObject({ committed: false });
    faults.fsync = undefined;
    expect(unsynced.propose(A, set(surface, "op-2", 1, "note", "two")).kind).toBe("accepted");
    expect(greeting(unsynced).snapshots.todos).toMatchObject({ revision: 2, committed: true });

    // At start, a platform that cannot sync the directory (tolerated): the loaded file is not counted as confirmed.
    const noDirSync: Faults = { fsync: (_path, directory) => { if (directory) throw fileError("EINVAL"); } };
    const startLines: string[] = [];
    const tolerated = makeApp(dir, { fs: faultFs(noDirSync), log: (line) => void startLines.push(line) });
    expect(tolerated.halted).toBeNull();
    expect(startLines).toContain("the data directory cannot be synced on this platform: no snapshot is sent as committed");
    expect(greeting(tolerated).snapshots.todos).toMatchObject({ revision: 2, committed: false });
  });
});

describe("GET /api/state: `committed` by the same rule", () => {
  it("true after a confirmed commit; false (state still answered) for both surfaces once the host halted; a server that is not ready sends no snapshot at all", async () => {
    const faults: Faults = {};
    const dir = tempDir();
    const server = createDemoServer({ ...SOURCES_AT_1, dataDir: dir, provider: new ScriptedProvider(), fs: faultFs(faults) });
    servers.push(server);
    const { url } = await server.listen(0);
    const headers = { "content-type": "application/json", "x-sprout-token": server.accessToken };
    const post = (input: unknown) => fetch(`${url}/api/state/propose`, { method: "POST", headers, body: JSON.stringify({ viewerId: "a", input }) });
    const get = async (id: typeof surface) => {
      const response = await fetch(`${url}/api/state?viewerId=a&scopeId=${id.scopeId}&surfaceId=${id.surfaceId}&surfaceGeneration=1&stateSchemaVersion=1`, { headers });
      return { status: response.status, body: (await response.json()) as { snapshot?: { revision: number }; committed?: boolean } };
    };
    expect((await post(init(surface, "op-1", { note: "" }))).status).toBe(200);
    expect((await post(init(other, "op-o", { n: 0 }))).status).toBe(200);
    expect(await get(surface)).toEqual({ status: 200, body: { snapshot: { identity: surface, revision: 1, state: { note: "" } }, committed: true } });

    faults.fsync = directorySyncFails;
    expect((await post(set(surface, "op-2", 1, "note", "maybe"))).status).toBe(503);
    faults.fsync = undefined;
    expect(await get(surface)).toMatchObject({ status: 200, body: { snapshot: { revision: 2 }, committed: false } });
    expect(await get(other)).toMatchObject({ status: 200, body: { snapshot: { revision: 1 }, committed: false } });

    // Not ready (a data file it cannot load): no greeting, no state.
    const broken = tempDir();
    writeFileSync(join(broken, "sprout-demo.json"), "not json");
    const notReady = createDemoServer({ ...SOURCES_AT_1, dataDir: broken, provider: new ScriptedProvider() });
    servers.push(notReady);
    const at = await notReady.listen(0);
    const auth = { "x-sprout-token": notReady.accessToken };
    for (const path of ["/api/events?scopeId=scope-1&viewerId=a&poll=1", "/api/state?viewerId=a&scopeId=scope-1&surfaceId=todos&surfaceGeneration=1&stateSchemaVersion=1"]) {
      const response = await fetch(at.url + path, { headers: auth });
      const text = await response.text();
      expect([path, response.status, text.includes("snapshot")]).toEqual([path, 503, false]);
    }
  });
});
