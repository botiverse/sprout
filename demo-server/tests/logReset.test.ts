// The page's connection (demo/src/serverClient.ts) and host adapter (demo/src/hostAdapter.ts)
// when the server comes back with ANOTHER log: a real server on a data directory where
// `ui-1` is saved at revision 5 is killed, and a real server on a new, empty data directory
// answers at the same address with the same token. Its `ui-1` is another surface: nothing
// of the old one may reach a pane of the new one, neither the snapshot the connection kept
// nor the answer of a request that was still out.
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { FrameResult, StateReceipt } from "@genui/session";
import { afterEach, describe, expect, it } from "vitest";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { LOG_REPLACED, ServerConnection, ServerError } from "../../demo/src/serverClient";
import type { ConnectionOptions, ConnectionStatus, Transport } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import type { ServerEvent, StatePush } from "../src/wire";
import { SOURCES_AT_1, cleanDirs, ident, set, tempDir } from "./helpers";

const servers: DemoServer[] = [];
const proxies: Server[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const proxy of proxies.splice(0)) {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
  for (const server of servers.splice(0)) await server.kill();
  cleanDirs();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const frame = (frameRevision: number) => ({ status: "ready", frame: { envelope: { sourceRevision: 1, runtimeEpoch: 1, frameRevision } } }) as unknown as FrameResult;
const identity = ident("ui-1", "channel");
const revisions = (receipts: readonly (StateReceipt | StatePush)[]) => receipts.map((r) => ("revision" in r ? r.revision : null));

/** A real server on a new, empty data directory. `port` / `accessToken`: those of the one it stands in for. */
async function serverOn(port = 0, accessToken?: string) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider(), ...(accessToken ? { accessToken } : {}) });
  servers.push(server);
  const address = await server.listen(port);
  return { server, ...address, read: () => server.app.read("viewer:test", identity) };
}
async function kill(server: DemoServer) {
  servers.splice(servers.indexOf(server), 1);
  await server.kill();
}

/** The page's one connection, live, and the events it handed on. */
async function page(base: string, token: string, options: ConnectionOptions) {
  const connection = new ServerConnection(base, token, options);
  const events: ServerEvent[] = [];
  const statuses: ConnectionStatus[] = [];
  stops.push(connection.connect(identity.scopeId, "page", (event) => void events.push(event), (status) => void statuses.push(status)));
  await until(() => statuses.at(-1) === "live", "the connection");
  const hellos = () => events.filter((e) => e.type === "hello") as Extract<ServerEvent, { type: "hello" }>[];
  /** What a subscriber that comes now is given at once (the connection's kept snapshot). */
  const kept = () => {
    const got: StatePush[] = [];
    connection.onPush(identity.scopeId, identity.surfaceId, (push) => void got.push(push))();
    return got;
  };
  return { connection, events, hellos, kept };
}

/** A pane of `ui-1` on the page's connection: its adapter, what its surface was told. */
function pane(connection: ServerConnection, name: string) {
  const log: string[] = [];
  const host = createPaneHost({ connection, identity, viewerId: name, latency: () => 0, log: (entry) => void log.push(entry.what) });
  stops.push(() => host.dispose());
  const receipts: StateReceipt[] = [];
  const pushed: StateReceipt[] = [];
  host.adapters.subscribeState!(identity.surfaceId, (receipt) => pushed.push(receipt));
  host.onResult(frame(1), "finish", { revisionSpace: "authority", sourceRevision: 1 });
  let op = 0;
  return {
    receipts, pushed, log,
    write: (key: string, value: unknown) => host.adapters.proposeState!({ type: "proposeState", surfaceId: identity.surfaceId, surfaceGeneration: 1, sourceRevision: 1, operationId: `${name}.${++op}`, baseRevision: 0, operations: [{ op: "set" as const, key, value: value as never }] }, (r) => receipts.push(r)),
  };
}

/** Five writes of one pane: `ui-1` is saved at revision 5, and the connection keeps that snapshot. */
async function saveToFive(p: ReturnType<typeof pane>, kept: () => StatePush[], read: () => { revision: number } | null) {
  for (let i = 1; i <= 5; i++) {
    p.write("n", i);
    await until(() => p.receipts.length === i, `write ${i}`);
  }
  expect(p.receipts.at(-1)).toMatchObject({ type: "accepted", revision: 5, state: { n: 5 } });
  expect(read()).toMatchObject({ revision: 5 });
  await until(() => kept()[0]?.revision === 5, "the connection's kept snapshot of revision 5");
}

/**
 * A reverse proxy on a loopback port. While `hold.on`, an upstream answer is kept back
 * (the upstream has answered, the page has not been told) until `release()`.
 */
async function holdingProxy(target: string) {
  const hold = { on: false };
  const asked: string[] = [];
  const held: (() => void)[] = [];
  const server = createServer((request, response) => {
    const line = `${request.method} ${request.url}`;
    asked.push(line);
    const kept = hold.on;
    const sent: Buffer[] = [];
    request.on("data", (chunk: Buffer) => sent.push(chunk));
    request.on("end", () => {
      const upstream = httpRequest(target + request.url!, { method: request.method, headers: { ...request.headers, host: new URL(target).host } }, (answer) => {
        const body: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => body.push(chunk));
        answer.on("error", () => response.destroy());
        answer.on("end", () => {
          const whole = Buffer.concat(body);
          const headers = { ...answer.headers, "content-length": String(whole.length) };
          delete headers["transfer-encoding"];
          const give = () => {
            response.writeHead(answer.statusCode ?? 502, headers);
            response.end(whole);
          };
          if (kept) held.push(give);
          else give();
        });
      });
      upstream.on("error", () => response.destroy());
      upstream.end(Buffer.concat(sent));
    });
  });
  proxies.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hold, asked, held, release: () => void held.splice(0).forEach((give) => give()) };
}

describe("a server that comes back with another log (a new, empty data directory) at the same address", () => {
  for (const transport of ["ws", "poll"] as Transport[]) {
    it(`${transport}: ui-1 saved at revision 5 in the old log is not given to a pane of the new log's ui-1, and does not outrank its revision 1`, async () => {
      const a = await serverOn();
      const { connection, hellos, kept } = await page(a.url, a.server.accessToken, { transport });
      const old = pane(connection, "old");
      await saveToFive(old, kept, a.read);
      expect(connection.logEpoch).toBe(0);

      await kill(a.server);
      const b = await serverOn(a.port, a.server.accessToken);
      await until(() => hellos().length === 2, "the new server's hello");
      expect(hellos()[1]!.logId).not.toBe(hellos()[0]!.logId);
      expect(connection.logEpoch).toBe(1);
      // Nothing is saved for ui-1 in the new log: revision 0.
      expect(b.read()?.revision ?? 0).toBe(0);

      // The new log is empty: a pane of its ui-1 is told nothing, where it was told revision 5.
      expect(kept()).toEqual([]);
      const fresh = pane(connection, "new");
      await sleep(50);
      expect(fresh.pushed).toEqual([]);

      // Someone else's first write in the new log: revision 1, below the old 5, and it is the state.
      expect(b.server.app.propose("viewer:other", set(identity, "other.1", 0, "n", "new log"))).toMatchObject({ kind: "accepted", revision: 1 });
      await until(() => fresh.pushed.length === 1, "the new log's first snapshot");
      expect(fresh.pushed[0]).toMatchObject({ type: "snapshot", revision: 1, state: { n: "new log" } });
      await until(() => kept().length === 1, "the connection's kept snapshot of the new log");
      expect(kept()[0]).toMatchObject({ revision: 1, state: { n: "new log" } });

      // And the new pane writes on it: revision 2 of the new log.
      fresh.write("m", 1);
      await until(() => fresh.receipts.length === 1, "the new pane's write");
      expect(fresh.receipts[0]).toMatchObject({ type: "accepted", revision: 2, state: { n: "new log", m: 1 } });
      await until(() => kept()[0]?.revision === 2, "the kept snapshot of revision 2");

      // The pane of the old log is over: it is told nothing of the new log and sends nothing to it.
      old.write("n", 6);
      await sleep(100);
      expect(old.receipts).toHaveLength(5);
      expect(old.pushed).toEqual([]);
      expect(b.read()).toMatchObject({ revision: 2, state: { n: "new log", m: 1 } });
      expect([...revisions(fresh.pushed), ...revisions(fresh.receipts)]).toEqual([1, 2]);
    });
  }

  it("answers of requests that were out when the log was replaced are not used: not by the connection's caller, not by the old pane, and nothing is sent again to the new server", async () => {
    const a = await serverOn();
    const proxy = await holdingProxy(a.url);
    // The page's requests go through the proxy; its socket goes to the server directly.
    const { connection, hellos, kept } = await page(proxy.url, a.server.accessToken, { transport: "ws", webSocketUrl: `${a.url.replace(/^http/, "ws")}/api/ws` });
    const old = pane(connection, "old");
    await saveToFive(old, kept, a.read);

    // A sixth write and a plain request: the old server answers both, the page has not been told.
    proxy.hold.on = true;
    old.write("n", 6);
    const direct = connection.request<unknown>("GET", "/api/health").then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    await until(() => proxy.held.length === 2, "the old server's two answers");
    proxy.hold.on = false;
    expect(a.read()).toMatchObject({ revision: 6, state: { n: 6 } });

    await kill(a.server);
    const b = await serverOn(a.port, a.server.accessToken);
    await until(() => hellos().length === 2, "the new server's hello");
    expect(connection.logEpoch).toBe(1);
    const fresh = pane(connection, "new");
    expect(b.server.app.propose("viewer:other", set(identity, "other.1", 0, "n", "new log"))).toMatchObject({ kind: "accepted", revision: 1 });
    await until(() => fresh.pushed.length === 1, "the new log's first snapshot");

    // Now the old answers arrive (accepted, revision 6, of the log that is gone).
    const before = proxy.asked.length;
    proxy.release();
    const answer = await direct;
    expect(answer.value).toBeNull();
    expect(answer.error).toBeInstanceOf(ServerError);
    expect(answer.error).toMatchObject({ status: 409, code: LOG_REPLACED });
    await sleep(150);
    // The old pane's surface is told nothing (no "accepted 6", no denial), and nothing was asked again.
    expect(old.receipts).toHaveLength(5);
    expect(old.pushed).toEqual([]);
    expect(proxy.asked.slice(before)).toEqual([]);
    // The new log's ui-1 is what it was: revision 1, for the new pane and for one that comes later.
    expect(revisions(fresh.pushed)).toEqual([1]);
    expect(kept()).toMatchObject([{ revision: 1, state: { n: "new log" } }]);
    expect(b.read()).toMatchObject({ revision: 1, state: { n: "new log" } });

    // A request started under the new log is answered as usual.
    await expect(connection.request<{ provider: string }>("GET", "/api/health")).resolves.toMatchObject({ provider: "scripted" });
    fresh.write("m", 1);
    await until(() => fresh.receipts.length === 1, "the new pane's write");
    expect(fresh.receipts[0]).toMatchObject({ type: "accepted", revision: 2, state: { n: "new log", m: 1 } });
  });
});
