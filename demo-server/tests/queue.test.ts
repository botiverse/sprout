/**
 * ONE model execution queue for both kinds of turn (an answer to a message, a reply to
 * an action): at most one provider run at any time, `busy` until the queue is empty.
 * The provider here BLOCKS: a turn ends only when the test releases it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CapError } from "../src/app";
import type { DemoApp } from "../src/app";
import type { ModelProvider } from "../src/provider";
import type { GenerateEvent } from "../src/wire";
import { A, GESTURE, act, cleanDirs, ident, makeApp, set, tempDir } from "./helpers";

afterEach(cleanDirs);

interface Held {
  kind: "generate" | "action";
  release(): void;
}
function blocking() {
  const held: Held[] = [];
  const started: string[] = [];
  let running = 0;
  let max = 0;
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    async runTurn(request, io) {
      running++;
      max = Math.max(max, running);
      started.push(request.kind);
      try {
        await new Promise<void>((resolve, reject) => {
          held.push({ kind: request.kind, release: resolve });
          io.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        io.text(`${request.kind} answered\n`);
      } finally {
        running--;
      }
    },
  };
  return { provider, held, started, running: () => running, max: () => max };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

function generate(app: DemoApp, prompt = "anything") {
  const events: GenerateEvent[] = [];
  const finished = app.generate(A, { viewerId: "a", prompt }, (event) => events.push(event), new AbortController().signal);
  return { events, finished };
}
const refused = async (app: DemoApp): Promise<string> => {
  const error = await generate(app).finished.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(CapError);
  return (error as Error).message;
};

describe("one model execution queue", () => {
  it("an action from an older interface while a message is being answered: accepted at once, its turn starts only after the generate ends", async () => {
    const b = blocking();
    const app = makeApp(tempDir(), { provider: b.provider });
    const id = ident();
    app.propose(A, set(id, "o1", 0, "note", "x"));
    const first = generate(app);
    await until(() => b.held.length === 1, "the generate turn");
    expect(app.busy).toBe(true);

    // Not rejected: durably queued, and it waits.
    expect(app.action(A, act(id, "r1", 1), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    expect(app.outboxOnDisk()).toBe(1);
    await tick();
    await tick();
    expect(b.started).toEqual(["generate"]);
    expect(b.running()).toBe(1);
    // A send while turns run or wait is refused as before (429), never queued.
    expect(await refused(app)).toContain("already running");

    b.held[0]!.release();
    await first.finished;
    expect(first.events.at(-1)).toMatchObject({ type: "done" });
    await until(() => b.held.length === 2, "the action turn");
    expect(b.started).toEqual(["generate", "action"]);
    expect(app.busy).toBe(true);
    expect(await refused(app)).toContain("already running");
    b.held[1]!.release();
    await app.idle();
    expect(app.busy).toBe(false);
    expect(app.conversation("msg-1").map((t) => [t.turnId, t.status])).toEqual([["act_1", "done"]]);
    expect(b.max()).toBe(1);
    app.kill();
  });

  it("a send while an action's turn runs is refused; after the turn it is accepted", async () => {
    const b = blocking();
    const app = makeApp(tempDir(), { provider: b.provider });
    const id = ident();
    app.propose(A, set(id, "o1", 0, "note", "x"));
    expect(app.action(A, act(id, "r1", 1), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "queued" });
    // Busy from the moment the action was accepted, before its turn has begun.
    expect(app.busy).toBe(true);
    expect(await refused(app)).toContain("already running");
    await until(() => b.held.length === 1, "the action turn");
    expect(await refused(app)).toContain("already running");
    expect(b.started).toEqual(["action"]);
    b.held[0]!.release();
    await app.idle();
    expect(app.busy).toBe(false);

    const next = generate(app);
    await until(() => b.held.length === 2, "the generate turn");
    b.held[1]!.release();
    await next.finished;
    expect(next.events.at(-1)).toMatchObject({ type: "done" });
    expect(b.max()).toBe(1);
    expect(app.busy).toBe(false);
    app.kill();
  });

  it("busy until the queue is empty: a turn that ends while others wait lets no generate in; each turn is counted once by the hourly cap", async () => {
    const b = blocking();
    const app = makeApp(tempDir(), { provider: b.provider, maxTurnsPerHour: 3 });
    const id = ident();
    app.propose(A, set(id, "o1", 0, "note", "x"));
    const first = generate(app);
    await until(() => b.held.length === 1, "the generate turn");
    app.action(A, act(id, "r1", 1), GESTURE);
    app.action(A, act(id, "r2", 1), GESTURE);

    b.held[0]!.release();
    await first.finished;
    // The generate ended; two turns are still in the queue.
    expect(app.busy).toBe(true);
    expect(await refused(app)).toContain("already running");
    await until(() => b.held.length === 2, "the first action turn");
    expect(b.running()).toBe(1);

    b.held[1]!.release();
    await until(() => b.held.length === 3, "the second action turn");
    // One action's turn ended while the other was queued: still busy, still one at a time.
    expect(app.busy).toBe(true);
    expect(b.running()).toBe(1);
    expect(await refused(app)).toContain("already running");

    b.held[2]!.release();
    await app.idle();
    expect(app.busy).toBe(false);
    expect(b.started).toEqual(["generate", "action", "action"]);
    expect(b.max()).toBe(1);
    expect(app.conversation("msg-1").map((t) => t.status)).toEqual(["done", "done"]);
    // Three turns ran and the refused sends spent nothing: the cap of 3 is reached exactly now.
    expect(await refused(app)).toContain("per hour");
    app.kill();
  });

  it("restart with an action queued behind a running generate: it runs once in the next process", async () => {
    const dir = tempDir();
    const b = blocking();
    const first = makeApp(dir, { provider: b.provider });
    const id = ident();
    first.propose(A, set(id, "o1", 0, "note", "x"));
    const running = generate(first);
    await until(() => b.held.length === 1, "the generate turn");
    expect(first.action(A, act(id, "r1", 1), GESTURE).outcome).toMatchObject({ kind: "receipt", status: "queued", actionId: "act_1" });
    first.kill();
    await running.finished;
    await first.idle();
    expect(b.started).toEqual(["generate"]);

    const c = blocking();
    const second = makeApp(dir, { provider: c.provider });
    second.recover();
    expect(second.busy).toBe(true);
    await until(() => c.held.length === 1, "the recovered action turn");
    c.held[0]!.release();
    await second.idle();
    expect(second.busy).toBe(false);
    second.recover();
    await second.idle();
    expect(c.started).toEqual(["action"]);
    expect(second.conversation("msg-1").filter((t) => t.turnId === "act_1")).toMatchObject([{ status: "done" }]);
    second.kill();
  });
});
