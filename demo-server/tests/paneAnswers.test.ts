// What the page's transport (demo/src/hostAdapter.ts) takes as an ANSWER to a write or an
// action, and what it does not: against a real server, with the HTTP exchange of chosen
// requests replaced or altered by this file (a proxy's error, a server that does not
// accept the page, a body changed on its way). And how often an unanswered request may be
// asked again. The surface is played by paneDriver.ts.
import type { ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_RETRY_BUDGET, createPaneHost } from "../../demo/src/hostAdapter";
import type { PaneHostOptions } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { SOURCES_AT_1, cleanDirs, ident, tempDir } from "./helpers";
import { driveSurface } from "./paneDriver";

const servers: DemoServer[] = [];
const stops: (() => void)[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (test: () => boolean, what: string) => {
  const deadline = Date.now() + 5000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
};

type Path = "/api/state/propose" | "/api/action";
interface Sent {
  path: string;
  id: string;
}
/** Every write and action that left the page, in order (also those this file answered itself). */
let sent: Sent[] = [];
/** What happens to the next requests of a path: answered by this file, changed on the way, or (default) the server's. */
const net: {
  answer: Partial<Record<Path, (input: Record<string, unknown>) => Response>>;
  change: Partial<Record<Path, (body: { input: Record<string, unknown> }) => void>>;
  /** The server gets the request and answers; the answer does not reach the page. */
  lose: Partial<Record<Path, boolean>>;
} = { answer: {}, change: {}, lose: {} };
beforeEach(() => {
  sent = [];
  net.answer = {};
  net.change = {};
  net.lose = {};
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname as Path;
    if (path !== "/api/state/propose" && path !== "/api/action") return realFetch(input as string, init);
    const body = JSON.parse(String(init?.body)) as { input: Record<string, unknown> };
    sent.push({ path, id: String(body.input.operationId ?? body.input.requestId) });
    const answer = net.answer[path];
    if (answer) return answer(body.input);
    net.change[path]?.(body);
    const response = await realFetch(input as string, { ...init, body: JSON.stringify(body) });
    if (net.lose[path]) throw new TypeError("the answer was lost (test)");
    return response;
  });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const server of servers.splice(0)) await server.kill();
  vi.unstubAllGlobals();
  cleanDirs();
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function setup(more: Partial<PaneHostOptions> = {}) {
  const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider() });
  servers.push(server);
  const { url } = await server.listen(0);
  const identity = ident("editor-block", "demo-message-1");
  const connection = new ServerConnection(url, server.accessToken);
  let live = false;
  stops.push(connection.connect(identity.scopeId, "a", () => undefined, (status) => void (live = status === "live")));
  await until(() => live, "the event stream");
  const log: string[] = [];
  const outcomes: string[] = [];
  const host = createPaneHost({ connection, identity, viewerId: "a", latency: () => 0, log: (entry) => log.push(entry.what), onOutcome: (event) => outcomes.push(`${event.kind}:${event.result}${event.code ? `:${event.code}` : ""}`), ...more });
  stops.push(() => host.dispose());
  const surface = driveSurface(host, identity);
  surface.source(1);
  const receipts: StateReceipt[] = [];
  /** As the bridge gives them: `uncertain` marks "no answer" (the session's receipt type does not name it). */
  const results: (ResultReceipt & { uncertain?: boolean })[] = [];
  let op = 0;
  return {
    server, connection, host, surface, receipts, results, outcomes, log,
    read: () => server.app.read("viewer:test", identity)!,
    /** The requests to the agent the server took (one turn of the surface's conversation each). */
    actions: () => server.app.conversation(identity.scopeId).length,
    write: (operations: [string, unknown][]) => {
      const operationId = `a.${++op}`;
      surface.dispatch({ write: operations, id: operationId, reply: (r) => receipts.push(r) });
      return operationId;
    },
    /** A click whose handler calls the agent. */
    act: (requestId: string) => {
      surface.gesture();
      surface.dispatch({ action: "summarize", id: requestId, reply: (r) => results.push(r) });
    },
    /** A click whose handler changes a key AND calls the agent: one request of the bridge. */
    saveAndAct: (requestId: string) => {
      const operationId = `a.${++op}`;
      surface.gesture();
      surface.dispatch({ write: [["note", "my text"]], id: operationId, reply: (r) => receipts.push(r) }, { action: "summarize", id: requestId, reply: (r) => results.push(r) });
      return operationId;
    },
  };
}

describe("what is an answer to a request", () => {
  it("the server's own refusal of the request's BODY (400 INVALID_REQUEST) is a refusal: said once, never asked again", async () => {
    const a = await setup();
    // The body reaches the real server with a field its validator does not know.
    net.change["/api/state/propose"] = (body) => void (body.input.unknownField = 1);
    const id = a.write([["x", 1]]);
    await until(() => a.receipts.length === 1, "the refusal");
    expect(a.receipts[0]).toMatchObject({ type: "denied", operationId: id, code: "INVALID_JSON_VALUE" });
    expect(a.outcomes).toEqual(["write:denied:INVALID_JSON_VALUE"]);
    expect(a.read().revision).toBe(0);
    net.change = {};

    net.change["/api/action"] = (body) => void (body.input.unknownField = 1);
    a.act("r-malformed-0001");
    await until(() => a.results.length === 1, "the action's refusal");
    expect(a.results[0]).toMatchObject({ requestId: "r-malformed-0001" });
    expect(a.results[0]!.uncertain).not.toBe(true);
    expect(a.outcomes).toEqual(["write:denied:INVALID_JSON_VALUE", "action:denied:INVALID_JSON_VALUE"]);
    expect(a.actions()).toBe(0);
    // It may not be asked again: there is nothing open.
    expect(a.host.retryAction("r-malformed-0001")).toBe(false);
    await sleep(100);
    expect(sent).toEqual([{ path: "/api/state/propose", id }, { path: "/api/action", id: "r-malformed-0001" }]);
  });

  const outer: [string, () => Response][] = [
    ["401 (the server does not accept the page)", () => json(401, { error: { code: "UNAUTHORIZED", message: "the demo access token is missing or wrong" } })],
    ["403", () => json(403, { error: { code: "FORBIDDEN_ORIGIN", message: "only this machine's loopback may call this server" } })],
    ["404", () => json(404, { error: { code: "NOT_FOUND", message: "no such path" } })],
    ["409 without an outcome", () => json(409, { error: { code: "GENERATION_MISMATCH", message: "this is not the surface's live generation" } })],
    ["429 without an outcome", () => json(429, { error: { code: "LIMIT_EXCEEDED", message: "slow down" } })],
    ["a 400 that is not this server's JSON (a proxy's)", () => new Response("<html>Bad Request</html>", { status: 400, headers: { "content-type": "text/html" } })],
    ["a 400 of this server with another code", () => json(400, { error: { code: "SOMETHING_ELSE", message: "no" } })],
    ["a 413 that is not this server's JSON", () => new Response("too large", { status: 413 })],
    ["200 with an outcome of ANOTHER request", () => json(200, { outcome: { kind: "denied", requestId: "r-someone-else", operationId: "someone.else", code: "FORBIDDEN", message: "no" } })],
    ["200 without an outcome", () => json(200, {})],
  ];
  for (const [name, answer] of outer) {
    it(`${name} is NOT an answer to the request: it stays unconfirmed under its id, nothing is said as refused, and asked again it is answered`, async () => {
      const a = await setup();
      net.answer["/api/state/propose"] = answer;
      const id = a.write([["x", 1]]);
      await until(() => a.receipts.length === 1, "the write's first receipt");
      expect(a.receipts[0]).toMatchObject({ type: "uncertain", operationId: id });
      expect(a.outcomes).toEqual(["write:uncertain:STATE_UNCERTAIN"]);
      net.answer = {};
      const again: StateReceipt[] = [];
      a.surface.retry(id, (r) => again.push(r));
      await until(() => again.length === 1, "the answer to the same request");
      expect(again[0]).toMatchObject({ type: "accepted", operationId: id, revision: 1, state: { x: 1 } });

      net.answer["/api/action"] = answer;
      a.act("r-outer-00000001");
      await until(() => a.results.length === 1, "the action's first receipt");
      expect(a.results[0]).toMatchObject({ requestId: "r-outer-00000001", uncertain: true });
      expect(a.outcomes.filter((o) => o.startsWith("action:"))).toEqual(["action:uncertain:RESULT_UNCONFIRMED"]);
      expect(a.actions()).toBe(0);
      net.answer = {};
      expect(a.host.retryAction("r-outer-00000001")).toBe(true);
      await until(() => a.actions() === 1, "the action at the server");
      await until(() => a.results.some((r) => r.uncertain !== true), "the action's receipt");
      // The same two ids, each twice: never another one.
      expect(sent.map((s) => s.id)).toEqual([id, id, "r-outer-00000001", "r-outer-00000001"]);
      expect(a.outcomes.some((o) => o.includes("denied"))).toBe(false);
    });
  }

  // A 200 whose body LOOKS like an outcome of this request (its id) and is not one of the route's.
  const other = { ...ident("editor-block", "demo-message-1"), surfaceGeneration: 7 };
  const id = (input: Record<string, unknown>) => ({ operationId: input.operationId, requestId: input.requestId });
  const shapes: [string, (input: Record<string, unknown>) => Response][] = [
    ["the request's id with an UNKNOWN kind", (input) => json(200, { outcome: { kind: "unknown", identity: input.identity, ...id(input) } })],
    ["a `denied` without a code", (input) => json(200, { outcome: { kind: "denied", identity: input.identity, message: "no", ...id(input) } })],
    ["a `denied` with a code that is not one", (input) => json(200, { outcome: { kind: "denied", identity: input.identity, code: "NOT_A_CODE", message: "no", ...id(input) } })],
    ["a `denied` without a message", (input) => json(200, { outcome: { kind: "denied", identity: input.identity, code: "FORBIDDEN", ...id(input) } })],
    ["a `denied` of ANOTHER surface", (input) => json(200, { outcome: { kind: "denied", identity: other, code: "FORBIDDEN", message: "no", ...id(input) } })],
    ["an acceptance of ANOTHER surface", (input) => json(200, { outcome: { kind: input.requestId ? "receipt" : "accepted", identity: other, revision: 1, state: {}, actionId: "act-1", committedStateRevision: 1, status: "queued", ...id(input) } })],
    ["an acceptance without an identity", (input) => json(200, { outcome: { kind: input.requestId ? "receipt" : "accepted", revision: 1, state: {}, actionId: "act-1", committedStateRevision: 1, status: "queued", ...id(input) } })],
    ["an acceptance without its state", (input) => json(200, { outcome: { kind: input.requestId ? "receipt" : "accepted", identity: input.identity, revision: 1, actionId: "act-1", committedStateRevision: 1, status: "queued", ...id(input) } })],
    ["an acceptance with an illegal revision / status", (input) => json(200, { outcome: { kind: input.requestId ? "receipt" : "accepted", identity: input.identity, revision: "1", state: {}, actionId: "act-1", committedStateRevision: 1, status: "done", ...id(input) } })],
    ["a conflict without its revision", (input) => json(200, { outcome: { kind: "conflict", identity: input.identity, state: {}, ...id(input) } })],
  ];
  for (const [name, answer] of shapes) {
    it(`a 200 with ${name} is NOT an answer, on the state route and on the action route: the request stays unconfirmed (nothing is let go), and a later valid answer settles it`, async () => {
      const a = await setup();
      net.answer["/api/state/propose"] = answer;
      const write = a.write([["x", 1]]);
      await until(() => a.receipts.length === 1, "the write's first receipt");
      expect(a.receipts[0]).toMatchObject({ type: "uncertain", operationId: write });
      expect(a.outcomes).toEqual(["write:uncertain:STATE_UNCERTAIN"]);
      // What waits behind it is not released by it.
      const behind: StateReceipt[] = [];
      a.surface.dispatch({ write: [["y", 2]], id: "a.behind", reply: (r) => behind.push(r) });
      await sleep(120);
      expect(behind).toEqual([]);
      expect(sent.map((s) => s.id)).toEqual([write]);
      expect(a.read().revision).toBe(0);
      net.answer = {};
      const again: StateReceipt[] = [];
      a.surface.retry(write, (r) => again.push(r));
      await until(() => again.length === 1 && behind.length === 1, "the answers");
      expect(again[0]).toMatchObject({ type: "accepted", operationId: write, revision: 1, state: { x: 1 } });
      expect(behind[0]).toMatchObject({ type: "accepted", operationId: "a.behind", revision: 2 });

      net.answer["/api/action"] = answer;
      a.act("r-shape-00000001");
      await until(() => a.results.length === 1, "the action's first receipt");
      expect(a.results[0]).toMatchObject({ requestId: "r-shape-00000001", uncertain: true });
      expect(a.outcomes.filter((o) => o.startsWith("action:"))).toEqual(["action:uncertain:RESULT_UNCONFIRMED"]);
      expect(a.actions()).toBe(0);
      net.answer = {};
      expect(a.host.retryAction("r-shape-00000001")).toBe(true);
      await until(() => a.results.some((r) => r.uncertain !== true), "the action's receipt");
      expect(a.actions()).toBe(1);
      expect(sent.map((s) => s.id)).toEqual([write, write, "a.behind", "r-shape-00000001", "r-shape-00000001"]);
      expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent") || o.includes("conflict"))).toBe(false);
    });
  }

  it("while the server refuses the page's access nothing is sent from the pane: an attempt asks first whether it is accepted again, and sends only then", async () => {
    const a = await setup();
    // The action is committed; its answer is lost.
    net.lose["/api/action"] = true;
    a.act("r-lost-000000001");
    await until(() => a.results.length === 1, "no answer");
    expect(a.results[0]).toMatchObject({ uncertain: true });
    await until(() => a.actions() === 1, "the action at the server");
    net.lose = {};
    // From now on the server (as this file plays it) refuses the page: also its health.
    const realFetch = globalThis.fetch;
    let accepts = false;
    const health: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/health") health.push(accepts ? "accepted" : "refused");
      if (!accepts && path.startsWith("/api/")) return json(401, { error: { code: "UNAUTHORIZED", message: "the demo access token is missing or wrong" } });
      return realFetch(input as string, init);
    });
    // "Check again": that one request tells the page it is not accepted (it only proves THIS query was not authorised).
    expect(a.host.retryAction()).toBe(true);
    await until(() => a.results.length === 2, "the check's result");
    expect(a.results[1]).toMatchObject({ requestId: "r-lost-000000001", uncertain: true });
    expect(a.connection.accessRefused).toBe(true);
    const out = sent.length;
    // Again, and a new change: neither leaves the page. Each asks the health first, and is told no.
    expect(a.host.retryAction()).toBe(true);
    await until(() => a.results.length === 3, "the second check's result");
    expect(a.results[2]).toMatchObject({ requestId: "r-lost-000000001", uncertain: true });
    expect(sent.length).toBe(out);
    expect(health).toEqual(["refused"]);
    expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent"))).toBe(false);
    // Accepted again: the check goes out as the SAME request and is answered from the server's record of it.
    accepts = true;
    expect(a.host.retryAction()).toBe(true);
    await until(() => a.results.some((r) => r.uncertain !== true), "the receipt");
    expect(a.connection.accessRefused).toBe(false);
    expect(a.results.at(-1)).toMatchObject({ requestId: "r-lost-000000001" });
    expect(new Set(sent.map((s) => s.id))).toEqual(new Set(["r-lost-000000001"]));
    expect(a.actions()).toBe(1);
  });
});

describe("how often an unanswered request may be asked again", () => {
  it("this page sets no bound of its own: more checks than the library's default five all go out as the same request, and the last is answered", async () => {
    expect(PAGE_RETRY_BUDGET.maxAttempts).toBeGreaterThan(1_000_000);
    expect(PAGE_RETRY_BUDGET.maxElapsedMs).toBeGreaterThan(365 * 24 * 3600 * 1000);
    const a = await setup();
    net.answer["/api/action"] = () => json(503, { error: { code: "NOT_READY", message: "the server is not taking changes" } });
    a.act("r-many-000000001");
    await until(() => a.results.length === 1, "no answer");
    for (let n = 2; n <= 8; n++) {
      expect(a.host.retryAction()).toBe(true);
      await until(() => a.results.length === n, `check ${n}`);
      expect(a.results[n - 1]).toMatchObject({ uncertain: true });
    }
    net.answer = {};
    expect(a.host.retryAction()).toBe(true);
    await until(() => a.actions() === 1, "the action at the server");
    expect(sent).toHaveLength(9);
    expect(new Set(sent.map((s) => s.id))).toEqual(new Set(["r-many-000000001"]));
  });

  it("a BOUNDED host (a small window): after it, the bridge declines to ask for an action and for a change saved with it, says so at once, and never sends anything else; a plain change is not bounded by the library", async () => {
    const a = await setup({ retryBudget: { maxElapsedMs: 150 } });
    net.answer["/api/action"] = () => json(503, { error: { code: "NOT_READY", message: "the server is not taking changes" } });
    const saved = a.saveAndAct("r-window-0000001");
    await until(() => a.results.length === 1, "no answer");
    expect(sent).toEqual([{ path: "/api/action", id: "r-window-0000001" }]);
    await sleep(250);
    net.answer = {};
    // The action: declined (false). Nothing left the page.
    expect(a.host.retryAction()).toBe(false);
    // The change that went with it: the surface's own retry is answered "uncertain" inside the call.
    const again: StateReceipt[] = [];
    a.surface.retry(saved, (r) => again.push(r));
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ type: "uncertain", operationId: saved });
    await sleep(150);
    expect(sent).toEqual([{ path: "/api/action", id: "r-window-0000001" }]);
    expect(a.actions()).toBe(0);
    expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent"))).toBe(false);

    // A plain change (no action with it) under the same small window: still asked again after it.
    const b = await setup({ retryBudget: { maxElapsedMs: 150 } });
    sent = [];
    net.answer["/api/state/propose"] = () => json(503, { error: { code: "NOT_READY", message: "the server is not taking changes" } });
    const id = b.write([["x", 1]]);
    await until(() => b.receipts.length === 1, "no answer");
    await sleep(250);
    net.answer = {};
    const late: StateReceipt[] = [];
    b.surface.retry(id, (r) => late.push(r));
    await until(() => late.length === 1, "the answer");
    expect(late[0]).toMatchObject({ type: "accepted", operationId: id, revision: 1 });
    expect(sent.map((s) => s.id)).toEqual([id, id]);
  });
});
