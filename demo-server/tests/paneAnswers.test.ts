// What the page's transport (demo/src/hostAdapter.ts) takes as an ANSWER to a write or an
// action, and what it does not: against a real server, with the HTTP exchange of chosen
// requests replaced or altered by this file (a proxy's error, a server that does not
// accept the page, a body changed on its way). And how often an unanswered request may be
// asked again. The surface is played by paneDriver.ts.
import type { ResultReceipt, StateReceipt } from "@genui/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSurfaceHostBridge } from "@sprout-ui/state-action";
import { GestureBook, NO_NOTICE, noticeText, outcomeOfEvent, reduceNotice } from "../../demo/src/chat/blockNotice";
import { PAGE_RETRY_BUDGET, PUSH_GUARANTEE, createPaneHost } from "../../demo/src/hostAdapter";
import type { PaneHostOptions, PaneOutcomeFacts } from "../../demo/src/hostAdapter";
import { ServerConnection } from "../../demo/src/serverClient";
import { ScriptedProvider } from "../src/provider";
import { createDemoServer } from "../src/server";
import type { DemoServer } from "../src/server";
import { faultFs, fileError } from "./faultFs";
import type { Faults } from "./faultFs";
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
  /** The event stream of this viewer reaches the page without the `committed` field (as from a server older than it). */
  noCommittedFor: string | null;
} = { answer: {}, change: {}, lose: {}, noCommittedFor: null };
/** The same events without `committed` (whole lines only, so a chunk boundary changes nothing). */
function withoutCommitted(answer: Response): Response {
  if (!answer.body) return answer;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const strip = (text: string) => text.replace(/,"committed":(true|false)/g, "");
  let rest = "";
  const body = answer.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      rest += decoder.decode(chunk, { stream: true });
      const cut = rest.lastIndexOf("\n");
      if (cut === -1) return;
      controller.enqueue(encoder.encode(strip(rest.slice(0, cut + 1))));
      rest = rest.slice(cut + 1);
    },
    flush(controller) {
      rest += decoder.decode();
      if (rest) controller.enqueue(encoder.encode(strip(rest)));
    },
  }));
  return new Response(body, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
}
beforeEach(() => {
  sent = [];
  net.answer = {};
  net.change = {};
  net.lose = {};
  net.noCommittedFor = null;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname as Path;
    if ((path as string) === "/api/events" && net.noCommittedFor !== null && new URL(String(input)).searchParams.get("viewerId") === net.noCommittedFor) return withoutCommitted(await realFetch(input as string, init));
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
  /** Each outcome with the host's facts about that request, as the pane froze them when the bridge said it. */
  const known: { id: string; local: boolean | undefined; code: string | undefined; cause: string | undefined; facts: PaneOutcomeFacts }[] = [];
  const host = createPaneHost({ connection, identity, viewerId: "a", latency: () => 0, log: (entry) => log.push(entry.what), onOutcome: (event, facts) => (known.push({ id: event.kind === "write" ? event.operationId : event.requestId, local: "local" in event ? event.local : undefined, code: "code" in event ? event.code : undefined, cause: "suspensionCause" in event ? event.suspensionCause : undefined, facts }), outcomes.push(`${event.kind}:${event.result}${event.result === "withdrawn" ? `:${event.reason}` : event.code ? `:${event.code}` : ""}`)), ...more });
  stops.push(() => host.dispose());
  const surface = driveSurface(host, identity);
  surface.source(1);
  const receipts: StateReceipt[] = [];
  /** As the bridge gives them: `uncertain` marks "no answer" (the session's receipt type does not name it). */
  const results: (ResultReceipt & { uncertain?: boolean })[] = [];
  let op = 0;
  return {
    server, url, connection, host, surface, receipts, results, outcomes, known, log,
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
    expect(a.host.retryAction("r-malformed-0001")).toMatchObject({ ok: false, code: "STALE_RECEIPT" });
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
      // A 401 / 403 also told the page that it is not accepted (the pane is paused): the server is asked, and accepts it.
      const refusal = name.startsWith("401") || name === "403";
      expect(a.connection.accessRefused).toBe(refusal);
      if (refusal) expect(await a.connection.probeAccess()).toBe(true);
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
      if (refusal) expect(await a.connection.probeAccess()).toBe(true);
      expect(a.host.retryAction("r-outer-00000001").ok).toBe(true);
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
      expect(a.host.retryAction("r-shape-00000001").ok).toBe(true);
      await until(() => a.results.some((r) => r.uncertain !== true), "the action's receipt");
      expect(a.actions()).toBe(1);
      expect(sent.map((s) => s.id)).toEqual([write, write, "a.behind", "r-shape-00000001", "r-shape-00000001"]);
      expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent") || o.includes("conflict"))).toBe(false);
    });
  }

  it("while the server refuses the page's access nothing is sent from the pane: the bridge is suspended, a check is declined with FORBIDDEN, a new change is refused locally (not as the server's word); accepted again, the SAME request goes out and is answered", async () => {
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
    expect(a.host.retryAction().ok).toBe(true);
    await until(() => a.results.length === 2, "the check's result");
    expect(a.results[1]).toMatchObject({ requestId: "r-lost-000000001", uncertain: true });
    expect(a.connection.accessRefused).toBe(true);
    expect(a.host.bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    const out = sent.length;
    // Again, by itself or by the person: declined by the bridge, with its code. Nothing leaves the page.
    expect(a.host.retryAction()).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(a.host.retryAction(undefined, undefined, { byPerson: true })).toMatchObject({ ok: false, code: "FORBIDDEN" });
    // ...and not opened again either: the bridge says for what cause it is suspended (the connection's, handed to it).
    expect(a.host.rearm()).toEqual({ ok: false, cause: "authentication" });
    expect(a.host.suspensionCause()).toBe("authentication");
    // A new change: refused at once and locally, with the bridge's code for "suspended".
    const id = a.write([["x", 1]]);
    expect(a.receipts).toHaveLength(1);
    expect(a.receipts[0]).toMatchObject({ type: "denied", operationId: id, code: "FORBIDDEN" });
    await sleep(100);
    expect(sent.length).toBe(out);
    // The pane's own record of what it put on the wire: the action yes, this change never.
    expect(a.host.wasSent("action", "r-lost-000000001")).toBe(true);
    expect(a.host.wasSent("write", id)).toBe(false);
    expect(health).toEqual([]);
    // The request that was out is still only unconfirmed.
    expect(a.outcomes.filter((o) => o.startsWith("action:"))).toEqual(["action:uncertain:RESULT_UNCONFIRMED", "action:uncertain:RESULT_UNCONFIRMED", "action:uncertain:FORBIDDEN", "action:uncertain:FORBIDDEN"]);
    // The page asks whether it is accepted: not yet; then yes. Only then is the bridge resumed.
    expect(await a.connection.probeAccess()).toBe(false);
    expect(a.host.bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    accepts = true;
    expect(await a.connection.probeAccess()).toBe(true);
    expect(a.connection.accessRefused).toBe(false);
    expect(a.host.bridge.session.isExternalCapabilitiesSuspended).toBe(false);
    expect(health).toEqual(["refused", "accepted"]);
    // The check goes out as the SAME request and is answered from the server's record of it.
    expect(a.host.retryAction().ok).toBe(true);
    await until(() => a.results.some((r) => r.uncertain !== true), "the receipt");
    expect(a.results.at(-1)).toMatchObject({ requestId: "r-lost-000000001" });
    expect(new Set(sent.map((s) => s.id))).toEqual(new Set(["r-lost-000000001"]));
    expect(a.actions()).toBe(1);
  });
});

describe("the pane's record of what it put on the wire, for a click that saves AND asks the agent (one request)", () => {
  it("made when the request is really made, under the action's id, the bridge's id for the save AND each change's own id; a click that was gated before the request records none of them", async () => {
    const a = await setup();
    const bodies: { requestId?: string; saveOperations?: { operationId: string } }[] = [];
    net.change["/api/action"] = (body) => void bodies.push(body.input as never);
    // A change (two keys: one effect, as the session batches a handler's writes) and a request to the agent in one handler run.
    a.surface.gesture();
    a.surface.dispatch({ write: [["note", "one"], ["more", "two"]], id: "g.1" }, { action: "summarize", id: "r-atomic-0000001", reply: (r) => a.results.push(r) });
    await until(() => a.results.length === 1, "the receipt");
    expect(sent).toEqual([{ path: "/api/action", id: "r-atomic-0000001" }]);
    const merged = bodies[0]!.saveOperations!.operationId;
    // The change is in the request under an id the bridge made for the save: not its own.
    expect(merged).not.toBe("g.1");
    expect(a.host.wasSent("action", "r-atomic-0000001")).toBe(true);
    expect(a.host.wasSent("write", merged)).toBe(true);
    expect(a.host.wasSent("write", "g.1")).toBe(true);
    expect(a.host.wasSent("write", "g.3")).toBe(false);

    // The page is refused access (another request's 401): the same kind of click now never reaches a request.
    net.answer["/api/action"] = () => json(401, { error: { code: "UNAUTHORIZED", message: "no" } });
    a.act("r-refusing-00001");
    await until(() => a.connection.accessRefused, "the refusal");
    net.answer = {};
    const out = sent.length;
    a.surface.gesture();
    a.surface.dispatch({ write: [["note", "three"]], id: "g.4" }, { action: "summarize", id: "r-gated-00000001" });
    await sleep(80);
    expect(sent.length).toBe(out);
    expect(a.host.wasSent("write", "g.4")).toBe(false);
    expect(a.host.wasSent("action", "r-gated-00000001")).toBe(false);
  });
});

describe("the cause a request was refused under travels with THAT request", () => {
  const refusal = (status: number, code?: string) => () => (code ? json(status, { error: { code, message: "no" } }) : new Response(null, { status }));
  /** Another request of the page is answered so (the pane is paused, for that answer's cause). */
  async function hear(a: Awaited<ReturnType<typeof setup>>, answer: () => Response) {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => (new URL(String(input)).pathname === "/api/conversation" ? answer() : realFetch(input as string, init)));
    await a.connection.request("GET", "/api/conversation?scopeId=demo-message-1").catch(() => undefined);
    vi.stubGlobal("fetch", realFetch);
  }

  it("a click refused under the host's origin rule keeps THAT cause when the page is later refused for want of authentication; a click refused then has the new one; after access is back and a refusal of unknown meaning, a click has neither", async () => {
    const a = await setup();
    await hear(a, refusal(403, "FORBIDDEN_ORIGIN"));
    expect(a.connection.accessCause).toBe("host-policy");
    const first = a.write([["x", 1]]);
    expect(a.receipts.at(-1)).toMatchObject({ type: "denied", operationId: first, code: "FORBIDDEN" });

    // The cause changes: a 401 now.
    await hear(a, refusal(401, "UNAUTHORIZED"));
    expect(a.connection.accessCause).toBe("authentication");
    const second = a.write([["x", 2]]);
    expect(a.receipts.at(-1)).toMatchObject({ type: "denied", operationId: second, code: "FORBIDDEN" });

    // Access is back; then a 403 that does not say what it is.
    expect(await a.connection.probeAccess()).toBe(true);
    await hear(a, refusal(403));
    expect(a.connection.accessCause).toBe("unknown");
    const third = a.write([["x", 3]]);
    expect(a.receipts.at(-1)).toMatchObject({ type: "denied", operationId: third, code: "FORBIDDEN" });

    // What the BRIDGE froze on each event, read NOW (after every change): each has the cause it was refused under; none was sent.
    const of = (id: string) => a.known.find((entry) => entry.id === id)!;
    expect(of(first)).toMatchObject({ code: "FORBIDDEN", local: true, cause: "host-policy", facts: { sent: false } });
    expect(of(second)).toMatchObject({ code: "FORBIDDEN", local: true, cause: "authentication", facts: { sent: false } });
    expect(of(third)).toMatchObject({ code: "FORBIDDEN", local: true, cause: "unknown", facts: { sent: false } });
    // The bridge holds the cause of the refusal that stands (handed to it with the suspension).
    expect(a.host.bridge.session.suspensionCause).toBe("unknown");
    expect(sent).toEqual([]);
    // And the sentences they give, said late (the page's cause is "unknown" by now).
    const say = (id: string) => noticeText(reduceNotice(NO_NOTICE, outcomeOfEvent({ kind: "write", operationId: id, result: "denied", code: of(id).code!, ...(of(id).local === undefined ? {} : { local: of(id).local! }), ...(of(id).cause === undefined ? {} : { suspensionCause: of(id).cause! }) }, new GestureBook(), of(id).facts)!).notice!);
    expect(say(first)).toContain("the host does not allow this page to submit from here, so it was not sent");
    expect(say(second)).toContain("the server does not accept this page's access token, so it was not sent");
    expect(say(third)).toContain("this can't be submitted right now, so it was not sent");
    for (const id of [first, third]) expect(say(id)).not.toMatch(/token/);
  });

  it("the transport's own gate says why by the cause that stands at that decision (never 'access token' for a refusal that is not authentication), and a request that was SENT and refused by the server has no cause of 'not sent'", async () => {
    const a = await setup();
    // Sent, and denied FORBIDDEN by the server (as this file plays it): the page is accepted.
    net.answer["/api/state/propose"] = (input) => json(200, { outcome: { kind: "denied", identity: input.identity, code: "FORBIDDEN", message: "Actor lacks write permission for surface", operationId: input.operationId } });
    const sentOne = a.write([["x", 1]]);
    await until(() => a.receipts.length === 1, "the server's denial");
    net.answer = {};
    expect(a.known.find((entry) => entry.id === sentOne)).toMatchObject({ code: "FORBIDDEN", facts: { sent: true } });
    expect(a.known.find((entry) => entry.id === sentOne)!.local).not.toBe(true);
    expect(a.known.find((entry) => entry.id === sentOne)!.cause).toBeUndefined();
    // That denial is of THAT change. The bridge does not suspend the pane for it: a later change goes out and is answered.
    expect(a.host.bridge.session.isExternalCapabilitiesSuspended).toBe(false);
    expect(a.host.bridge.session.suspensionCause).toBeNull();
    const later = a.write([["x", 2]]);
    await until(() => a.receipts.length === 2, "the later change's answer");
    expect(a.receipts[1]).toMatchObject({ type: "accepted", operationId: later });
    expect(a.known.find((entry) => entry.id === later)).toMatchObject({ facts: { sent: true } });
  });
});

describe("INJECTED: the host explicitly revoked this surface's permission (the bridge's public suspend, cause 'authorization')", () => {
  // This is an injection, not a revocation that a real request brought about. An ordinary
  // write or action answered FORBIDDEN suspends nothing (the test above: one refusal says
  // nothing about the next request). A surface-level revocation is something the HOST
  // confirms (a status query that comes back FORBIDDEN) and then tells the bridge through its
  // public `suspendExternalCapabilities({ cause: "authorization" })`. This demo has no
  // status-query wiring, so the test makes that one call itself, as such a host would;
  // everything after it is the page's own path.
  it("a later click is refused in the bridge with the cause 'authorization' frozen on its event: said as 'no permission', never as the access token; the connection was never refused", async () => {
    const a = await setup();
    a.host.bridge.suspendExternalCapabilities({ cause: "authorization", reason: "the host revoked this surface's permission (injected by the test)" });
    expect(a.host.bridge.session.isExternalCapabilitiesSuspended).toBe(true);
    expect(a.host.bridge.session.suspensionCause).toBe("authorization");
    expect(a.connection.accessRefused).toBe(false);

    const id = a.write([["x", 1]]);
    expect(a.receipts).toHaveLength(1);
    expect(a.receipts[0]).toMatchObject({ type: "denied", operationId: id, code: "FORBIDDEN" });
    const event = a.known.find((entry) => entry.id === id)!;
    expect(event).toMatchObject({ code: "FORBIDDEN", local: true, cause: "authorization", facts: { sent: false } });
    expect(sent).toEqual([]);
    const said = noticeText(reduceNotice(NO_NOTICE, outcomeOfEvent({ kind: "write", operationId: id, result: "denied", code: event.code!, local: event.local!, suspensionCause: event.cause! }, new GestureBook(), event.facts)!).notice!);
    expect(said).toBe("That change was not saved: this page has no permission to change this, so it was not sent. What you entered was put back to what is saved. Nothing was sent to the agent.");
    expect(said).not.toMatch(/token|the server refused it/);
  });
});

describe("which of the server's snapshots this host declares to the bridge (hostAdapter.ts, PUSH_GUARANTEE)", () => {
  const NOT_READY = () => json(503, { error: { code: "NOT_READY", message: "the server is not taking changes" } });
  /** Another page of another viewer on the same server and surface: it writes for real. */
  async function other(url: string, token: string) {
    const identity = ident("editor-block", "demo-message-1");
    const connection = new ServerConnection(url, token);
    let live = false;
    stops.push(connection.connect(identity.scopeId, "b", () => undefined, (status) => void (live = status === "live")));
    await until(() => live, "the other viewer's event stream");
    const host = createPaneHost({ connection, identity, viewerId: "b", latency: () => 0, log: () => undefined });
    stops.push(() => host.dispose());
    const surface = driveSurface(host, identity);
    surface.source(1);
    return surface;
  }

  /**
   * A server, a page of viewer "a" that is NOT listening yet and whose initialisation got no
   * answer, and another viewer that created the state (revision 1) and changed it (2).
   */
  async function unansweredWhileOtherWrites(faults: Faults = {}) {
    const server = createDemoServer({ ...SOURCES_AT_1, dataDir: tempDir(), provider: new ScriptedProvider(), fs: faultFs(faults) });
    servers.push(server);
    const { url } = await server.listen(0);
    const identity = ident("editor-block", "demo-message-1");
    // A rewritten event stream is one this file sees: a streamed fetch, not the WebSocket.
    const connection = new ServerConnection(url, server.accessToken, net.noCommittedFor === "a" ? { transport: "stream" } : {});
    const pushes: { revision: number; declared: boolean }[] = [];
    const host = createPaneHost({ connection, identity, viewerId: "a", latency: () => 0, log: () => undefined, onPush: (push) => void pushes.push(push) });
    stops.push(() => host.dispose());
    const surface = driveSurface(host, identity);
    surface.source(1);
    net.answer["/api/state/propose"] = NOT_READY;
    const init: StateReceipt[] = [];
    surface.init("a.init", { note: "" }, (r) => init.push(r));
    await until(() => init.length === 1, "no answer");
    expect(init[0]).toMatchObject({ type: "uncertain" });
    net.answer = {};
    const b = await other(url, server.accessToken);
    const made: StateReceipt[] = [];
    b.init("b.init", { note: "" }, (r) => made.push(r));
    await until(() => made.length === 1, "the other viewer's initialisation");
    b.dispatch({ write: [["note", "one"]], id: "b.1", reply: (r) => made.push(r) });
    await until(() => made.length === 2, "the other viewer's change");
    expect(server.app.read("viewer:test", identity)).toMatchObject({ revision: 2 });
    let live = false;
    const listen = async () => {
      stops.push(connection.connect(identity.scopeId, "a", () => undefined, (status) => void (live = status === "live")));
      await until(() => live && pushes.length >= 1, "the greeting's snapshot");
    };
    return { server, host, surface, init, pushes, b, made, listen };
  }

  it("a snapshot the server marks `committed` (built from its confirmed record) is declared, a GREETING's as well as a live push's: it ends an unanswered INITIALISATION with the state that exists, and nothing is asked", async () => {
    expect(PUSH_GUARANTEE).toBe("committed-snapshots");
    const { host, surface, init, pushes, b, made, listen } = await unansweredWhileOtherWrites();
    const before = sent.length;
    // This page connects now: the greeting's snapshot (revision 2, no origin) is committed, so declared.
    await listen();
    expect(pushes).toEqual([{ revision: 2, declared: true }]);
    await until(() => init.length === 2, "the initialisation's end, by the greeting");
    expect(init[1]).toMatchObject({ type: "snapshot", revision: 2, state: { note: "one" } });
    expect(host.bridge.session.inFlightStatus).not.toBe("uncertain");
    // A live push after it: declared too; nothing of this page goes out.
    b.dispatch({ write: [["note", "two"]], id: "b.2", reply: (r) => made.push(r) });
    await until(() => pushes.length === 2, "the live push");
    expect(pushes.at(-1)).toEqual({ revision: 3, declared: true });
    expect(init).toHaveLength(2);
    expect(sent.slice(before).map((entry) => entry.id)).toEqual(["b.2"]);
    // The echo of THIS page's own write is committed too, and is NOT declared (hostAdapter.ts, OWN ECHOES): its own answer settles it.
    const mine: StateReceipt[] = [];
    surface.dispatch({ write: [["note", "mine"]], id: "a.1", reply: (r) => mine.push(r) });
    await until(() => mine.length === 1 && pushes.length === 3, "this page's change and its echo");
    expect(mine[0]).toMatchObject({ type: "accepted", operationId: "a.1", revision: 4 });
    expect(pushes.at(-1)).toEqual({ revision: 4, declared: false });
  });

  it("a snapshot marked `committed: false` (a halted server's greeting: its memory holds a commit it could not confirm) is NOT declared and ends nothing", async () => {
    const faults: Faults = {};
    const { server, host, init, pushes, b, made, listen } = await unansweredWhileOtherWrites(faults);
    // The other viewer's next change is renamed into place and the directory sync fails: the server halts with it in memory.
    faults.fsync = (_path, directory) => {
      if (directory) throw fileError("EIO");
    };
    b.dispatch({ write: [["note", "maybe"]], id: "b.2", reply: (r) => made.push(r) });
    await until(() => server.notReady !== null, "the halt");
    faults.fsync = undefined;
    expect(server.app.read("viewer:test", ident("editor-block", "demo-message-1"))).toMatchObject({ revision: 3 });
    await listen();
    expect(pushes).toEqual([{ revision: 3, declared: false }]);
    await sleep(80);
    expect(init).toHaveLength(1);
    expect(host.bridge.session.inFlightStatus).toBe("uncertain");
  });

  it("a snapshot WITHOUT `committed` (a server older than the field) is not declared, a live push neither: the initialisation stays unanswered", async () => {
    net.noCommittedFor = "a";
    const { host, init, pushes, b, made, listen } = await unansweredWhileOtherWrites();
    await listen();
    b.dispatch({ write: [["note", "two"]], id: "b.2", reply: (r) => made.push(r) });
    await until(() => pushes.length === 2, "the live push");
    expect(pushes).toEqual([{ revision: 2, declared: false }, { revision: 3, declared: false }]);
    await sleep(80);
    expect(init).toHaveLength(1);
    expect(host.bridge.session.inFlightStatus).toBe("uncertain");
  });

  it("an ordinary CHANGE without an answer is NOT ended by another viewer's declared push: it stays unanswered under its id until it is asked for again, and then gets its own answer", async () => {
    const a = await setup();
    const b = await other(a.url, a.server.accessToken);
    const first: StateReceipt[] = [];
    a.surface.init("a.init", { note: "" }, (r) => first.push(r));
    await until(() => first.length === 1, "the initialisation");
    // A's change gets no answer.
    net.answer["/api/state/propose"] = NOT_READY;
    const id = a.write([["note", "mine"]]);
    await until(() => a.receipts.length === 1, "no answer");
    expect(a.receipts[0]).toMatchObject({ type: "uncertain", operationId: id });
    net.answer = {};
    // B changes the state: a live, declared push reaches A.
    await until(() => b.stateRevision === 1, "the state at the other viewer");
    const made: StateReceipt[] = [];
    b.dispatch({ write: [["note", "theirs"]], id: "b.1", reply: (r) => made.push(r) });
    await until(() => made.length === 1, "the other viewer's change");
    await sleep(150);
    // A's change: still only "no answer". The push settled nothing of it.
    expect(a.receipts).toHaveLength(1);
    expect(a.host.bridge.session.inFlightStatus).toBe("uncertain");
    expect(a.outcomes).toEqual(["write:uncertain:STATE_UNCERTAIN"]);
    // Asked again, as the same request: the server's own answer for it (the state moved on first).
    const again: StateReceipt[] = [];
    a.surface.retry(id, (r) => again.push(r));
    await until(() => again.length === 1, "its own answer");
    expect(again[0]).toMatchObject({ type: "conflict", operationId: id, revision: 2, state: { note: "theirs" } });
    expect(sent.filter((entry) => entry.id === id)).toHaveLength(2);
  });
});

describe("how often an unanswered request may be asked again", () => {
  const NOT_READY = () => json(503, { error: { code: "NOT_READY", message: "the server is not taking changes" } });

  it("by itself the page asks within bounds (five attempts, ten minutes); beyond them the bridge declines with RETRY_BUDGET_EXHAUSTED and sends nothing; the PERSON's check opens them again for the same request, as often as they ask", async () => {
    expect(PAGE_RETRY_BUDGET).toEqual({ maxAttempts: 5, maxElapsedMs: 600_000 });
    const a = await setup();
    net.answer["/api/action"] = NOT_READY;
    a.act("r-many-000000001");
    await until(() => a.results.length === 1, "no answer");
    // By itself: five more attempts go out.
    for (let n = 2; n <= 6; n++) {
      expect(a.host.retryAction().ok).toBe(true);
      await until(() => a.results.length === n, `check ${n}`);
      expect(a.results[n - 1]).toMatchObject({ uncertain: true });
    }
    // The sixth is declined; nothing leaves.
    expect(a.host.retryAction()).toMatchObject({ ok: false, code: "RETRY_BUDGET_EXHAUSTED" });
    await sleep(80);
    expect(sent).toHaveLength(6);
    expect(a.outcomes.at(-1)).toBe("action:uncertain:RETRY_BUDGET_EXHAUSTED");
    // The person asks: more often than the bound, each time the same request.
    for (let n = 7; n <= 13; n++) {
      expect(a.host.retryAction(undefined, undefined, { byPerson: true }).ok).toBe(true);
      await until(() => a.results.length === n, `the person's check ${n}`);
    }
    net.answer = {};
    expect(a.host.retryAction(undefined, undefined, { byPerson: true }).ok).toBe(true);
    await until(() => a.actions() === 1, "the action at the server");
    expect(sent).toHaveLength(14);
    expect(new Set(sent.map((s) => s.id))).toEqual(new Set(["r-many-000000001"]));
    expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent"))).toBe(false);
  });

  it("a small window, passed while the server was away: a check by itself is declined for the action AND for the change saved with it, each with the code RETRY_BUDGET_EXHAUSTED, and nothing is sent; `rearm` opens the window for the same request, which is then asked and answered", async () => {
    const a = await setup({ retryBudget: { maxElapsedMs: 150 } });
    net.answer["/api/action"] = NOT_READY;
    const saved = a.saveAndAct("r-window-0000001");
    await until(() => a.results.length === 1, "no answer");
    expect(sent).toEqual([{ path: "/api/action", id: "r-window-0000001" }]);
    await sleep(250);
    net.answer = {};
    expect(a.host.retryAction()).toMatchObject({ ok: false, code: "RETRY_BUDGET_EXHAUSTED" });
    // The change that went with it: the surface's own retry is answered with the same code, in the call.
    const again: StateReceipt[] = [];
    a.surface.retry(saved, (r) => again.push(r));
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ type: "uncertain", operationId: saved, code: "RETRY_BUDGET_EXHAUSTED" });
    await sleep(150);
    expect(sent).toEqual([{ path: "/api/action", id: "r-window-0000001" }]);
    expect(a.actions()).toBe(0);
    expect(a.outcomes.some((o) => o.includes("denied") || o.includes("not-sent") || o.includes("withdrawn"))).toBe(false);
    // The person asks: the window is opened again, and the surface's retry of the change sends the one request both are.
    expect(a.host.rearm()).toEqual({ ok: true });
    a.surface.retry(saved, (r) => again.push(r));
    await until(() => a.actions() === 1, "the action at the server");
    await until(() => again.some((r) => r.type === "accepted"), "the change's receipt");
    expect(sent).toEqual([{ path: "/api/action", id: "r-window-0000001" }, { path: "/api/action", id: "r-window-0000001" }]);
    expect(a.read()).toMatchObject({ state: { note: "my text" } });
  });

  it("a plain change under the same small window: declined by itself with the code, asked again after `rearm`, answered once", async () => {
    const b = await setup({ retryBudget: { maxElapsedMs: 150 } });
    net.answer["/api/state/propose"] = NOT_READY;
    const id = b.write([["x", 1]]);
    await until(() => b.receipts.length === 1, "no answer");
    await sleep(250);
    net.answer = {};
    const late: StateReceipt[] = [];
    b.surface.retry(id, (r) => late.push(r));
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ type: "uncertain", operationId: id, code: "RETRY_BUDGET_EXHAUSTED" });
    expect(b.outcomes.at(-1)).toBe("write:uncertain:RETRY_BUDGET_EXHAUSTED");
    expect(sent.map((s) => s.id)).toEqual([id]);
    expect(b.host.rearm()).toEqual({ ok: true });
    b.surface.retry(id, (r) => late.push(r));
    await until(() => late.length === 2, "the answer");
    expect(late[1]).toMatchObject({ type: "accepted", operationId: id, revision: 1 });
    expect(sent.map((s) => s.id)).toEqual([id, id]);
  });
});

describe("who checks an outcome's shape: the bridge, at its entry (the transport hands the body's outcome on as it came)", () => {
  it("handed a body that is no outcome of the route, the bridge makes that attempt unconfirmed AT ONCE (no timer), under its id, holds what waits behind it, and a later valid answer settles it", async () => {
    const identity = ident("editor-block", "demo-message-1");
    const events: string[] = [];
    let valid = false;
    const asked: string[] = [];
    const bridge = createSurfaceHostBridge({
      identity, actorId: "viewer:a", sessionInstanceId: "s-1",
      // No `uncertainAfterMs`: nothing here is the work of a timer.
      transport: { sendStateProposal: async (input) => {
        asked.push(input.operationId);
        return (valid ? { kind: "accepted", identity, revision: 1, state: { x: 1 }, operationId: input.operationId } : { kind: "unknown", identity, operationId: input.operationId }) as never;
      } },
      onInteractionOutcome: (event) => events.push(`${event.kind}:${event.result}${"code" in event && event.code ? `:${event.code}` : ""}`),
    });
    stops.push(() => bridge.dispose());
    const surface = driveSurface({ adapters: bridge.adapters as never, onResult: (result, kind, info) => bridge.onResult(result as never, kind, info), attach: () => undefined, retryAction: () => ({ ok: false, code: "STALE_RECEIPT", message: "" }), rearm: () => ({ ok: false, cause: null }), suspensionCause: () => null, retryInit: () => ({ ok: false, code: "STALE_RECEIPT", message: "" }), wasSent: () => true, bridge, dispose: () => bridge.dispose() }, identity);
    surface.source(1);
    const receipts: StateReceipt[] = [];
    surface.dispatch({ write: [["x", 1]], id: "w.1", reply: (r) => receipts.push(r) });
    await until(() => receipts.length === 1, "the bridge's word");
    expect(receipts[0]).toMatchObject({ type: "uncertain", operationId: "w.1" });
    expect(events).toEqual(["write:uncertain:STATE_UNCERTAIN"]);
    // What is made behind it waits.
    const behind: StateReceipt[] = [];
    surface.dispatch({ write: [["y", 2]], id: "w.2", reply: (r) => behind.push(r) });
    await sleep(60);
    expect(behind).toEqual([]);
    expect(asked).toEqual(["w.1"]);
    valid = true;
    surface.retry("w.1", (r) => receipts.push(r));
    await until(() => receipts.length === 2, "the valid answer");
    expect(receipts[1]).toMatchObject({ type: "accepted", operationId: "w.1", revision: 1 });
    expect(asked.slice(0, 2)).toEqual(["w.1", "w.1"]);
  });
});
