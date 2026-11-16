// The ORDER of what the server says about the page's access (demo/src/serverClient.ts,
// accessRefused): a refusal ends only by a health answer or a greeting that was STARTED
// after it and whose body is what it should be. Real servers on one data directory and
// address (started again with another token, as an operator does); this file holds chosen
// HTTP answers back, or answers a chosen request itself, and counts what leaves the page.
import type { StateReceipt } from "@genui/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPaneHost } from "../../demo/src/hostAdapter";
import { ServerConnection, accessCauseOf } from "../../demo/src/serverClient";
import type { ConnectionStatus } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";
import { driveSurface } from "./paneDriver";

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};
const json = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" } });
const UNAUTHORIZED = () => json(401, { error: { code: "UNAUTHORIZED", message: "the demo access token is missing or wrong" } });

/** Every request that left the page: "METHOD path". */
let out: string[] = [];
/**
 * What this file does to a request, by path. `answer`: answered here (the server never
 * sees it). `hold`: the server's real answer is kept back until `release` is called.
 */
const net: { answer: Record<string, (() => Response) | undefined>; hold: Record<string, boolean | undefined>; release: Record<string, (() => void) | undefined> } = { answer: {}, hold: {}, release: {} };
beforeEach(() => {
  out = [];
  net.answer = {};
  net.hold = {};
  net.release = {};
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    out.push(`${init?.method ?? "GET"} ${path}`);
    const answer = net.answer[path];
    if (answer) {
      const response = answer();
      if (net.hold[path]) {
        net.hold[path] = false;
        await new Promise<void>((release) => (net.release[path] = release));
      }
      return response;
    }
    const response = await realFetch(input as string, init);
    if (net.hold[path]) {
      net.hold[path] = false;
      await new Promise<void>((release) => (net.release[path] = release));
    }
    return response;
  });
});
afterEach(async () => {
  for (const release of Object.values(net.release)) release?.();
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  cleanDirs();
});

const identity = ident("editor-block", "demo-message-1");
async function serverOn(dataDir: string, port = 0, accessToken?: string) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir, provider: new ScriptedProvider(), ...(accessToken ? { accessToken } : {}) });
  servers.push(server);
  const address = await server.listen(port);
  return { server, ...address, read: () => server.app.read("viewer:test", identity)! };
}
type Running = Awaited<ReturnType<typeof serverOn>>;
async function stop(running: Running) {
  servers.splice(servers.indexOf(running.server), 1);
  await running.server.close();
}
/** A page's connection (its event loop running on `transport`), and how often it was greeted. */
function page(url: string, token: string, transport: "stream" | "poll" | "ws" = "stream") {
  const connection = new ServerConnection(url, token, { transport });
  const seen = { hellos: 0, status: null as ConnectionStatus | null, access: [] as boolean[] };
  stops.push(connection.connect(identity.scopeId, "a", (event) => void (event.type === "hello" && seen.hellos++), (status) => void (seen.status = status)));
  stops.push(connection.onAccess((refused) => void seen.access.push(refused)));
  return { connection, seen };
}
/** One request of the page that this file answers 401: the page hears a refusal, and its event loop does not. */
async function hearRefusal(connection: ServerConnection, path = "/api/conversation") {
  net.answer[path] = UNAUTHORIZED;
  await connection.request("GET", `${path}?scopeId=${identity.scopeId}`).catch(() => undefined);
  net.answer[path] = undefined;
  expect(connection.accessRefused).toBe(true);
}

describe("an answer that was started before the refusal says nothing about access now", () => {
  it("an old write is out; the server is started again with another token and refuses the page; the old 200 is released: THAT write is settled, access stays refused, and nothing new is sent", async () => {
    const dir = tempDir();
    const a = await serverOn(dir);
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    const host = createPaneHost({ connection, identity, viewerId: "a", latency: () => 0, log: () => undefined });
    stops.push(() => host.dispose());
    const surface = driveSurface(host, identity);
    surface.source(1);

    // The write reaches the server and is committed; its answer is held on the way back.
    net.hold["/api/state/propose"] = true;
    const first: StateReceipt[] = [];
    surface.dispatch({ write: [["x", 1]], id: "a.1", reply: (r) => first.push(r) });
    await until(() => net.release["/api/state/propose"] !== undefined, "the held answer");
    expect(a.read()).toMatchObject({ revision: 1, state: { x: 1 } });

    // The operator starts the server again: the same data (the same log) and address, another token.
    await stop(a);
    const b = await serverOn(dir, a.port, "f".repeat(64));
    await until(() => connection.accessRefused, "the refusal (the event stream came back to a server that refuses it)");
    expect(connection.logEpoch).toBe(0);

    // The old answer arrives now.
    net.release["/api/state/propose"]!();
    await until(() => first.length === 1, "the old write's receipt");
    expect(first[0]).toMatchObject({ type: "accepted", operationId: "a.1", revision: 1, state: { x: 1 } });
    // It settled its own request. It did not restore the page's access.
    await sleep(100);
    expect(connection.accessRefused).toBe(true);
    expect(seen.access).toEqual([true]);

    // A new change: not sent. The pane is paused (the bridge suspended): refused at once, locally, and nothing leaves the page.
    out = [];
    const second: StateReceipt[] = [];
    surface.dispatch({ write: [["y", 2]], id: "a.2", reply: (r) => second.push(r) });
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ type: "denied", operationId: "a.2", code: "FORBIDDEN" });
    await sleep(100);
    expect(out.filter((request) => request.startsWith("POST"))).toEqual([]);
    expect(b.read()).toMatchObject({ revision: 1, state: { x: 1 } });
    expect(connection.accessRefused).toBe(true);

    // With the page's token again: a probe started now restores access, and a change goes out.
    await stop(b);
    const c = await serverOn(dir, a.port, a.server.accessToken);
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);
    const again: StateReceipt[] = [];
    surface.dispatch({ write: [["y", 2]], id: "a.3", reply: (r) => again.push(r) });
    await until(() => again.length === 1, "the answer");
    expect(again[0]).toMatchObject({ type: "accepted", operationId: "a.3", revision: 2, state: { x: 1, y: 2 } });
    expect(c.read()).toMatchObject({ revision: 2 });
  });

  it("a health probe that was started before the refusal and answers 200 afterwards restores nothing; one started after it does. A late 401 of something started before the restoration is not taken either", async () => {
    const a = await serverOn(tempDir());
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    // The probe is out (the server's real, valid answer is held back)...
    net.hold["/api/health"] = true;
    const early = connection.probeAccess();
    await until(() => net.release["/api/health"] !== undefined, "the held health answer");
    // ...the page hears a refusal...
    await hearRefusal(connection);
    // ...and the early probe's 200 arrives.
    net.release["/api/health"]!();
    net.release["/api/health"] = undefined;
    expect(await early).toBe(false);
    expect(connection.accessRefused).toBe(true);

    // A request that will be answered 401, started now (while refused) and held.
    net.answer["/api/conversation"] = UNAUTHORIZED;
    net.hold["/api/conversation"] = true;
    const late = connection.request("GET", `/api/conversation?scopeId=${identity.scopeId}`).catch((error: { status: number }) => error.status);
    await until(() => net.release["/api/conversation"] !== undefined, "the held 401");
    net.answer["/api/conversation"] = undefined;

    // A probe started after the refusal, with the server's real answer: restored.
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);
    // The 401 of the request that was started before that restoration: its own failure, not a new refusal.
    net.release["/api/conversation"]!();
    expect(await late).toBe(401);
    expect(connection.accessRefused).toBe(false);
    expect(seen.access).toEqual([true, false]);
  });
});

describe("only a real health answer restores access", () => {
  it("200 with a body that is not a health answer (empty, half of one, not JSON, an error body) leaves access refused; the server's real answer restores it", async () => {
    const a = await serverOn(tempDir());
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    await hearRefusal(connection);
    const bodies: [string, () => Response][] = [
      ["{}", () => json(200, {})],
      ["ok without the rest", () => json(200, { ok: true })],
      ["null", () => json(200, null)],
      ["an array", () => json(200, [])],
      ["not JSON", () => json(200, "OK")],
      ["503 that is not a health answer", () => json(503, { error: { code: "NOT_READY", message: "no" } })],
      ["503 with half a reason", () => json(503, { ok: false, notReady: { code: "X" } })],
    ];
    for (const [name, answer] of bodies) {
      net.answer["/api/health"] = answer;
      expect(await connection.probeAccess(), name).toBe(false);
      expect(connection.accessRefused, name).toBe(true);
    }
    // Nor does an ordinary request that is answered 200.
    await connection.request("GET", `/api/conversation?scopeId=${identity.scopeId}`);
    expect(connection.accessRefused).toBe(true);
    expect(seen.access).toEqual([true]);
    // A server that takes no changes and says why accepts the page.
    net.answer["/api/health"] = () => json(503, { ok: false, ready: false, provider: "scripted", model: null, notReady: { code: "DURABILITY_UNCONFIRMED", reason: "a change could not be confirmed saved" } });
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);
    // And the real one.
    await hearRefusal(connection);
    net.answer["/api/health"] = undefined;
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);
  });
});

describe("the greeting of a connection attempt", () => {
  it("of an attempt that was started BEFORE the refusal does not restore access", async () => {
    const a = await serverOn(tempDir());
    // The event stream's response (and with it the greeting) is held back.
    net.hold["/api/events"] = true;
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => net.release["/api/events"] !== undefined, "the held event stream");
    await hearRefusal(connection);
    net.release["/api/events"]!();
    net.release["/api/events"] = undefined;
    await until(() => seen.hellos === 1, "the greeting");
    await sleep(50);
    expect(connection.accessRefused).toBe(true);
    expect(seen.access).toEqual([true]);
    // Asked now, the server restores it.
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);
  });

  for (const transport of ["stream", "poll"] as const) {
    it(`of an attempt that was started AFTER the refusal restores it, without any probe (${transport})`, async () => {
      const dir = tempDir();
      const a = await serverOn(dir);
      const { connection, seen } = page(a.url, a.server.accessToken, transport);
      await until(() => seen.status === "live", "the event stream");
      const greeted = seen.hellos;
      // The server is gone; the event loop keeps trying. Meanwhile the page hears a refusal on a request.
      await stop(a);
      await until(() => seen.status === "unreachable", "the lost stream");
      await hearRefusal(connection);
      out = [];
      // Started again with the page's token: the loop's next attempt is greeted.
      await serverOn(dir, a.port, a.server.accessToken);
      await until(() => seen.hellos > greeted, "the greeting of the new attempt");
      expect(connection.accessRefused).toBe(false);
      expect(seen.access).toEqual([true, false]);
      expect(out.filter((request) => request.endsWith("/api/health"))).toEqual([]);
    });
  }
});

describe("WHY the page is refused: the cause of the refusal that stands, by that answer's verified meaning", () => {
  const ORIGIN = () => json(403, { error: { code: "FORBIDDEN_ORIGIN", message: "only this machine's loopback may call this server" } });
  /** One request of the page answered by this file. */
  async function hear(connection: ServerConnection, answer: () => Response, path = "/api/conversation") {
    net.answer[path] = answer;
    await connection.request("GET", `${path}?scopeId=${identity.scopeId}`).catch(() => undefined);
    net.answer[path] = undefined;
  }
  async function live() {
    const a = await serverOn(tempDir());
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));
    return { a, connection, told };
  }

  it("the four outcomes: 401 is authentication; 403 with the server's origin code is host-policy; a 403 whose meaning cannot be told is unknown; nothing this server sends is 'authorization'", async () => {
    // The rule itself, for every code demo-server sends with a 401 or a 403 (server.ts) and for what it does not send.
    expect(accessCauseOf(401, "UNAUTHORIZED")).toBe("authentication");
    expect(accessCauseOf(401, undefined)).toBe("authentication");
    expect(accessCauseOf(403, "FORBIDDEN_ORIGIN")).toBe("host-policy");
    for (const code of [undefined, "HTTP", "", "FORBIDDEN", "UNAUTHORIZED", "SOMETHING_NEW"]) expect(accessCauseOf(403, code), String(code)).toBe("unknown");
    // No answer of this server means "the page is known and not permitted": the rule never says it.
    for (const status of [401, 403]) for (const code of [undefined, "UNAUTHORIZED", "FORBIDDEN_ORIGIN", "FORBIDDEN", "HTTP"]) expect(accessCauseOf(status, code)).not.toBe("authorization");

    const cases: [string, () => Response, string][] = [
      ["401 with the server's code", UNAUTHORIZED, "authentication"],
      ["401 that is not JSON", () => json(401, "Unauthorized"), "authentication"],
      ["403 FORBIDDEN_ORIGIN", ORIGIN, "host-policy"],
      ["403 without a body", () => new Response(null, { status: 403 }), "unknown"],
      ["403 that is not JSON", () => json(403, "Forbidden"), "unknown"],
      ["403 with a code that is not known", () => json(403, { error: { code: "FORBIDDEN", message: "no" } }), "unknown"],
    ];
    for (const [name, answer, cause] of cases) {
      const { connection, told } = await live();
      expect(connection.accessCause, name).toBeNull();
      await hear(connection, answer);
      expect(connection.accessRefused, name).toBe(true);
      expect(connection.accessCause, name).toBe(cause);
      expect(told, name).toEqual([`true:${cause}`]);
      // Restored: the cause goes with the refusal.
      expect(await connection.probeAccess()).toBe(true);
      expect(connection.accessCause, name).toBeNull();
      expect(told, name).toEqual([`true:${cause}`, "false:null"]);
    }
  });

  it("on the event stream too: a 403 with the origin code is host-policy, a 403 where only the status is visible is unknown, a 401 is authentication", async () => {
    for (const [answer, cause] of [[ORIGIN, "host-policy"], [() => new Response(null, { status: 403 }), "unknown"], [UNAUTHORIZED, "authentication"]] as const) {
      const a = await serverOn(tempDir());
      net.answer["/api/events"] = answer;
      const { connection } = page(a.url, a.server.accessToken, "stream");
      await until(() => connection.accessRefused, "the refusal on the stream");
      expect(connection.accessCause).toBe(cause);
      net.answer["/api/events"] = undefined;
    }
  });

  it("the cause is THIS refusal's, not a history: 403 then 401 is authentication; 401, restored, then a 403 of unknown meaning is unknown (the earlier 401 does not make it authentication)", async () => {
    const { connection, told } = await live();
    await hear(connection, ORIGIN);
    expect(connection.accessCause).toBe("host-policy");
    await hear(connection, UNAUTHORIZED);
    expect(connection.accessCause).toBe("authentication");
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessCause).toBeNull();
    await hear(connection, () => json(403, "Forbidden"));
    expect(connection.accessCause).toBe("unknown");
    expect(told).toEqual(["true:host-policy", "true:authentication", "false:null", "true:unknown"]);
  });

  it("an OLDER refusal that arrives late does not overwrite the cause of a newer one, and one from before the restoration is not taken at all", async () => {
    const { connection, told } = await live();
    // A request that will be answered 403 (origin) is out, held...
    net.answer["/api/health"] = ORIGIN;
    net.hold["/api/health"] = true;
    const old = connection.request("GET", "/api/health").catch((error: { status: number }) => error.status);
    await until(() => net.release["/api/health"] !== undefined, "the held 403");
    net.answer["/api/health"] = undefined;
    // ...a later request is refused 401...
    await hear(connection, UNAUTHORIZED);
    expect(connection.accessCause).toBe("authentication");
    // ...and the old 403 arrives: its own failure; the page is refused for what the newer answer said.
    net.release["/api/health"]!();
    net.release["/api/health"] = undefined;
    expect(await old).toBe(403);
    expect(connection.accessRefused).toBe(true);
    expect(connection.accessCause).toBe("authentication");
    expect(told).toEqual(["true:authentication"]);

    // The same across a restoration: a 403 started while refused arrives after access is back.
    net.answer["/api/conversation"] = ORIGIN;
    net.hold["/api/conversation"] = true;
    const late = connection.request("GET", `/api/conversation?scopeId=${identity.scopeId}`).catch((error: { status: number }) => error.status);
    await until(() => net.release["/api/conversation"] !== undefined, "the held 403");
    net.answer["/api/conversation"] = undefined;
    expect(await connection.probeAccess()).toBe(true);
    net.release["/api/conversation"]!();
    net.release["/api/conversation"] = undefined;
    expect(await late).toBe(403);
    expect(connection.accessRefused).toBe(false);
    expect(connection.accessCause).toBeNull();
    expect(told).toEqual(["true:authentication", "false:null"]);
  });
});
