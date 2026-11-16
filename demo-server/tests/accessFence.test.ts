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
const net: { answer: Record<string, (() => Response) | undefined>; hold: Record<string, boolean | undefined>; release: Record<string, (() => void) | undefined>; origin: string | null } = { answer: {}, hold: {}, release: {}, origin: null };
/**
 * The page's sockets. A page in a browser cannot choose its Origin header: the browser sends
 * the page's own. `origin` (here and in `net`) is this file being that browser, for a page
 * that was loaded from another site; the SERVER then answers by its own rule.
 * `hold`: sockets opened while it is true keep what the server sends them back until `release()`.
 */
const ws = { origin: null as string | null, hold: false, held: [] as (() => void)[], opened: 0, release: () => void ws.held.splice(0).forEach((deliver) => deliver()) };
beforeEach(() => {
  out = [];
  net.answer = {};
  net.hold = {};
  net.release = {};
  net.origin = null;
  ws.origin = null;
  ws.hold = false;
  ws.held = [];
  ws.opened = 0;
  const RealSocket = globalThis.WebSocket as unknown as new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
  vi.stubGlobal("WebSocket", class {
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    private readonly real: WebSocket;
    constructor(url: string) {
      ws.opened++;
      const held = ws.hold;
      const deliver = (run: () => void) => (held ? void ws.held.push(run) : run());
      this.real = new RealSocket(url, ws.origin ? { headers: { origin: ws.origin } } : undefined);
      this.real.onopen = (event) => this.onopen?.(event);
      this.real.onmessage = (event) => deliver(() => this.onmessage?.(event));
      this.real.onclose = (event) => deliver(() => this.onclose?.(event));
      this.real.onerror = (event) => deliver(() => this.onerror?.(event));
    }
    send(data: string) {
      this.real.send(data);
    }
    close() {
      this.real.close();
    }
  });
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
    const response = await realFetch(input as string, net.origin ? { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), origin: net.origin } } : init);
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
function page(url: string, token: string, transport: "stream" | "poll" | "ws" | "any" = "stream", more: { wsTimeoutMs?: number } = {}) {
  const connection = new ServerConnection(url, token, { ...(transport === "any" ? {} : { transport }), ...more });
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
      // A 403 is taken by its status first ("unknown") and made precise by its body: listeners hear both steps of the ONE refusal.
      const heard = cause === "host-policy" ? ["true:unknown", "true:host-policy"] : [`true:${cause}`];
      expect(told, name).toEqual(heard);
      // Restored: the cause goes with the refusal.
      expect(await connection.probeAccess()).toBe(true);
      expect(connection.accessCause, name).toBeNull();
      expect(told, name).toEqual([...heard, "false:null"]);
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
    expect(told).toEqual(["true:unknown", "true:host-policy", "true:authentication", "false:null", "true:unknown"]);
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

describe("a refusal is taken when its STATUS arrives; its body, when it has been read, only makes the cause of THAT refusal precise", () => {
  /** A response whose status and headers are there and whose body is not yet: `finish()` sends it. */
  function pending(status: number, body: unknown) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }), { status, headers: { "content-type": "application/json" } });
    return { response, finish: () => (controller.enqueue(new TextEncoder().encode(JSON.stringify(body))), controller.close()) };
  }
  const ORIGIN_BODY = { error: { code: "FORBIDDEN_ORIGIN", message: "only this machine's loopback may call this server" } };
  async function live(dir = tempDir()) {
    const a = await serverOn(dir);
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));
    return { a, connection, seen, told, dir };
  }
  /** A request of the page whose answer is `slow`: returns when its status has been taken. */
  async function ask(connection: ServerConnection, slow: { response: Response }, path = "/api/conversation") {
    net.answer[path] = () => slow.response;
    const done = connection.request("GET", `${path}?scopeId=${identity.scopeId}`).then(() => null, (error: { status: number; code: string }) => ({ status: error.status, code: error.code }));
    await until(() => connection.accessRefused, "the refusal, by the status");
    net.answer[path] = undefined;
    return done;
  }

  it("403 with its body still on the way: the page is refused at once (cause unknown) and a pane's next request does not leave; the body arrives with the server's origin code: the cause becomes host-policy, and listeners are told", async () => {
    const { connection, told } = await live();
    /** The cause the bridge froze on each refusal it made itself, by operation id. */
    const frozen = new Map<string, string | undefined>();
    const host = createPaneHost({ connection, identity, viewerId: "a", latency: () => 0, log: () => undefined, onOutcome: (event) => void (event.kind === "write" && "suspensionCause" in event && frozen.set(event.operationId, event.suspensionCause)) });
    stops.push(() => host.dispose());
    const surface = driveSurface(host, identity);
    surface.source(1);

    const slow = pending(403, ORIGIN_BODY);
    const done = ask(connection, slow);
    await until(() => connection.accessRefused, "the refusal");
    expect(connection.accessCause).toBe("unknown");
    expect(told).toEqual(["true:unknown"]);
    // The body has not come. A change made now does not leave the page.
    out = [];
    const receipts: StateReceipt[] = [];
    surface.dispatch({ write: [["x", 1]], id: "a.1", reply: (r) => receipts.push(r) });
    await sleep(100);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ type: "denied", code: "FORBIDDEN" });
    expect(out.filter((request) => request.startsWith("POST"))).toEqual([]);
    // The bridge was suspended with the cause as it stood: unknown. That is what the refusal of this change carries.
    expect(host.bridge.session.suspensionCause).toBe("unknown");
    expect(frozen.get("a.1")).toBe("unknown");

    slow.finish();
    expect(await done).toEqual({ status: 403, code: "FORBIDDEN_ORIGIN" });
    expect(connection.accessRefused).toBe(true);
    expect(connection.accessCause).toBe("host-policy");
    expect(told).toEqual(["true:unknown", "true:host-policy"]);
    // The bridge learns the precise cause of the SAME refusal (suspended again with it): a change refused from now on carries it...
    expect(host.bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    expect(host.bridge.session.suspensionCause).toBe("host-policy");
    surface.dispatch({ write: [["x", 2]], id: "a.2", reply: (r) => receipts.push(r) });
    expect(receipts.at(-1)).toMatchObject({ type: "denied", operationId: "a.2", code: "FORBIDDEN" });
    expect(frozen.get("a.2")).toBe("host-policy");
    // ...and the one refused before keeps the cause it was refused under.
    expect(frozen.get("a.1")).toBe("unknown");
    expect(out.filter((request) => request.startsWith("POST"))).toEqual([]);
  });

  it("403 with its body on the way, access restored meanwhile, then the body arrives: nothing changes", async () => {
    const { connection, told } = await live();
    const slow = pending(403, ORIGIN_BODY);
    const done = ask(connection, slow);
    await until(() => connection.accessRefused, "the refusal");
    expect(await connection.probeAccess()).toBe(true);
    slow.finish();
    expect(await done).toEqual({ status: 403, code: "FORBIDDEN_ORIGIN" });
    expect(connection.accessRefused).toBe(false);
    expect(connection.accessCause).toBeNull();
    expect(told).toEqual(["true:unknown", "false:null"]);
  });

  it("403 with its body on the way, then a NEWER refusal (401), then the old body arrives: the cause stays the newer one's", async () => {
    const { connection, told } = await live();
    const slow = pending(403, ORIGIN_BODY);
    const done = ask(connection, slow);
    await until(() => connection.accessRefused, "the refusal");
    net.answer["/api/health"] = UNAUTHORIZED;
    await connection.request("GET", "/api/health").catch(() => undefined);
    net.answer["/api/health"] = undefined;
    expect(connection.accessCause).toBe("authentication");
    slow.finish();
    expect(await done).toEqual({ status: 403, code: "FORBIDDEN_ORIGIN" });
    expect(connection.accessCause).toBe("authentication");
    expect(told).toEqual(["true:unknown", "true:authentication"]);
  });

  it("a request of the OLD log is answered 403; before its body has been read the server is started with ANOTHER log and greets the page; then the body completes: the request ends as 'log replaced' and the new log's access is not touched", async () => {
    const { a, connection, seen, told } = await live();
    const epoch = connection.logEpoch;
    const slow = pending(403, ORIGIN_BODY);
    const done = ask(connection, slow);
    await until(() => connection.accessRefused, "the refusal");
    // The server is started again on OTHER data (another log), same address and token; the page's event stream is greeted by it.
    await stop(a);
    const greeted = seen.hellos;
    await serverOn(tempDir(), a.port, a.server.accessToken);
    await until(() => seen.hellos > greeted, "the new log's greeting");
    expect(connection.logEpoch).toBe(epoch + 1);
    // That greeting (an attempt started after the refusal) restored access.
    expect(connection.accessRefused).toBe(false);
    // Now the old answer's body completes.
    slow.finish();
    expect(await done).toEqual({ status: 409, code: "LOG_REPLACED" });
    expect(connection.accessRefused).toBe(false);
    expect(connection.accessCause).toBeNull();
    expect(told).toEqual(["true:unknown", "false:null"]);
  });

  it("the same on the event stream: a 403 whose body is on the way refuses at once; the body makes it host-policy", async () => {
    const a = await serverOn(tempDir());
    const slow = pending(403, ORIGIN_BODY);
    net.answer["/api/events"] = () => slow.response;
    const { connection } = page(a.url, a.server.accessToken, "stream");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));
    await until(() => connection.accessRefused, "the refusal, by the status");
    expect(connection.accessCause).toBe("unknown");
    slow.finish();
    await until(() => connection.accessCause === "host-policy", "the cause, from the body");
    expect(told.at(-1)).toBe("true:host-policy");
  });
});

describe("a REAL refusal by the host's origin rule (the server's own 403 FORBIDDEN_ORIGIN; this file only sends the Origin a browser would send for a page of another site)", () => {
  it("on a request and on the event stream, through the page's connection: the cause is host-policy, read from the server's body; with the page's own origin again a probe restores it", async () => {
    const a = await serverOn(tempDir());
    const { connection, seen } = page(a.url, a.server.accessToken);
    await until(() => seen.status === "live", "the event stream");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));

    net.origin = "http://elsewhere.example";
    out = [];
    const error = await connection.request("GET", "/api/health").then(() => null, (failure: { status: number; code: string; message: string }) => failure);
    // The server's own answer (nothing here answered in its place: the request went out and came back).
    expect(out).toEqual(["GET /api/health"]);
    expect(error).toMatchObject({ status: 403, code: "FORBIDDEN_ORIGIN", message: "only this machine's loopback may call this server" });
    expect(connection.accessRefused).toBe(true);
    expect(connection.accessCause).toBe("host-policy");
    expect(told).toEqual(["true:unknown", "true:host-policy"]);
    // Still refused: a probe is refused the same way and restores nothing.
    expect(await connection.probeAccess()).toBe(false);
    expect(connection.accessCause).toBe("host-policy");

    // Another page of that other site: its event stream is refused by the same rule.
    const other = page(a.url, a.server.accessToken, "stream");
    await until(() => other.connection.accessRefused, "the refusal on the stream");
    expect(other.connection.accessCause).toBe("host-policy");
    expect(other.seen.hellos).toBe(0);

    // From the page's own origin again: the server takes it, and the cause goes.
    net.origin = null;
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessCause).toBeNull();
    // (The probe that was refused was a refusal of its own: by its status first, then by its body.)
    expect(told.filter((entry, index) => entry !== told[index - 1])).toEqual(["true:unknown", "true:host-policy", "true:unknown", "true:host-policy", "false:null"]);
  });
});

describe("the WebSocket (the real server's socket)", () => {
  it("the server's UNAUTHORIZED frame is 'authentication'; with the right token again a probe restores access, the cause goes, and the socket is greeted again", async () => {
    const dir = tempDir();
    const a = await serverOn(dir);
    const { connection, seen } = page(a.url, a.server.accessToken, "ws");
    await until(() => seen.status === "live", "the socket's greeting");
    expect(connection.transport).toBe("ws");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));
    const greeted = seen.hellos;

    // Started again with another token: the socket's first frame (the page's token) is refused.
    await stop(a);
    const b = await serverOn(dir, a.port, "f".repeat(64));
    await until(() => connection.accessRefused, "the socket's refusal");
    expect(connection.accessCause).toBe("authentication");
    expect(told).toEqual(["true:authentication"]);
    // No request was refused: it is the socket's frame that said it.
    expect(out.filter((request) => !request.endsWith("/api/health"))).toEqual([]);

    await stop(b);
    await serverOn(dir, a.port, a.server.accessToken);
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessCause).toBeNull();
    await until(() => seen.hellos > greeted && seen.status === "live", "the greeting of a new socket");
    expect(connection.transport).toBe("ws");
    expect(told).toEqual(["true:authentication", "false:null"]);
  });

  it("an UNAUTHORIZED frame of a socket that was opened BEFORE access was restored arrives late: it is not taken (no refusal, no cause), and the page goes on to a new socket", async () => {
    const dir = tempDir();
    const a = await serverOn(dir);
    const { connection, seen } = page(a.url, a.server.accessToken, "ws", { wsTimeoutMs: 30_000 });
    await until(() => seen.status === "live", "the socket's greeting");
    const told: string[] = [];
    stops.push(connection.onAccess((refused, cause) => void told.push(`${refused}:${cause}`)));
    const greeted = seen.hellos;

    // The next socket goes to a server with another token; what that server says on it is kept back.
    await stop(a);
    ws.hold = true;
    const b = await serverOn(dir, a.port, "f".repeat(64));
    await until(() => ws.held.length > 0, "the old socket's frames, held");
    ws.hold = false;
    // Meanwhile a request of the page is refused (the server's real 401): the page is refused, for authentication.
    await connection.request("GET", "/api/health").catch(() => undefined);
    expect(connection.accessCause).toBe("authentication");
    // The server is started again with the page's token, and a probe restores access.
    await stop(b);
    await serverOn(dir, a.port, a.server.accessToken);
    expect(await connection.probeAccess()).toBe(true);
    expect(connection.accessRefused).toBe(false);

    // Now the old socket's UNAUTHORIZED arrives.
    ws.release();
    await sleep(100);
    expect(connection.accessRefused).toBe(false);
    expect(connection.accessCause).toBeNull();
    expect(told).toEqual(["true:authentication", "false:null"]);
    // The event loop did not end with that socket: a new one is greeted.
    await until(() => seen.hellos > greeted && seen.status === "live", "the greeting of a new socket");
  });

  it("an upgrade the server refuses (its origin rule) shows the page only a socket that closed: by itself that is NOT taken as a refusal of access (it cannot be told from an outage); the cause comes from an answer that says it", async () => {
    const a = await serverOn(tempDir());
    // Only the socket: closed before any greeting. Unreachable, not "refused"; no cause is made up.
    ws.origin = "http://elsewhere.example";
    const only = page(a.url, a.server.accessToken, "ws", { wsTimeoutMs: 400 });
    await until(() => ws.opened >= 2, "two sockets tried");
    expect(only.seen.hellos).toBe(0);
    expect(only.connection.accessRefused).toBe(false);
    expect(only.connection.accessCause).toBeNull();

    // A page that may use its other transports: after the socket it asks by a streamed request, which the server answers with its code.
    net.origin = "http://elsewhere.example";
    const any = page(a.url, a.server.accessToken, "any", { wsTimeoutMs: 400 });
    await until(() => any.connection.accessRefused, "the refusal that says what it is");
    expect(any.connection.accessCause).toBe("host-policy");
    expect(any.seen.hellos).toBe(0);
  });
});
