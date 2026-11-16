// Step 7, item 10: the outbox in the file shrinks only after a delivery's receipt was
// durably written (and idempotency survives that); the access token file.
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accessTokenFromFile } from "../src/accessToken";
import type { ModelProvider } from "../src/provider";
import { A, GESTURE, act, cleanDirs, ident, makeApp, tempDir } from "./helpers";

afterEach(cleanDirs);

/** A provider whose turns wait until the test lets them go, and that counts them. */
function gated() {
  const seen = { runs: 0 };
  let open: (() => void) | null = null;
  const provider: ModelProvider = {
    name: "scripted",
    model: null,
    async runTurn(_request, io) {
      seen.runs++;
      await new Promise<void>((resolve) => void (open = resolve));
      io.text("ok\n");
    },
  };
  return { provider, seen, release: () => open?.(), waiting: () => open !== null };
}
const until = async (test: () => boolean) => {
  for (let i = 0; i < 500 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!test()) throw new Error("timed out");
};

describe("the outbox in the durable file", () => {
  it("an entry stays while its action is queued or running, stays in the write that records the delivery, and is gone from the next write; a restart delivers nothing again and a repeated id is the old request", async () => {
    const dir = tempDir();
    const gate = gated();
    const app = makeApp(dir, { provider: gate.provider });
    const id = ident();
    expect(app.action(A, act(id, "r1", 0), GESTURE).outcome).toMatchObject({ kind: "receipt" });
    await until(gate.waiting);
    // Running: the entry is in the file (a crash now delivers it again).
    expect(app.outboxOnDisk()).toBe(1);
    gate.release();
    await app.idle();
    expect(app.conversation("msg-1")).toMatchObject([{ status: "done" }]);
    // The write that recorded "done" is the receipt: the entry is still in THAT file.
    expect(app.outboxOnDisk()).toBe(1);
    // Any later durable write leaves it out.
    expect(app.action(A, act(id, "r2", 0), GESTURE).outcome).toMatchObject({ kind: "receipt" });
    await until(gate.waiting);
    expect(app.outboxOnDisk()).toBe(1); // r2's own entry; r1's is gone
    const file = JSON.parse(readFileSync(join(dir, "sprout-demo.json"), "utf8")) as { engine: string; host: { deliveries: Record<string, { status: string }> } };
    const onDisk = (JSON.parse(file.engine) as { outbox: { requestId: string }[] }).outbox.map((record) => record.requestId);
    expect(onDisk).toEqual(["r2"]);
    // The receipt of r1 is kept; only the outbox entry went.
    expect(Object.values(file.host.deliveries).map((d) => d.status).sort()).toEqual(["done", "running"]);
    gate.release();
    await app.idle();
    app.kill();

    // A restart on that file: nothing is delivered again, and the old ids are still the old requests.
    const again = gated();
    const restarted = makeApp(dir, { provider: again.provider });
    restarted.recover();
    await restarted.idle();
    expect(again.seen.runs).toBe(0);
    const repeat = restarted.action(A, act(id, "r1", 0), GESTURE).outcome;
    expect(repeat).toMatchObject({ kind: "receipt" });
    await restarted.idle();
    expect(again.seen.runs).toBe(0);
    // The same id with another body is still a conflict with the recorded request.
    expect(restarted.action(A, act(id, "r1", 0, "reply", { text: "something else" }), GESTURE).outcome.kind).not.toBe("receipt");
    // After the restart the last settled entry (r2) leaves with the next write: the file no longer only grows.
    expect(restarted.action(A, act(id, "r3", 0), GESTURE).outcome).toMatchObject({ kind: "receipt" });
    await until(again.waiting);
    expect(restarted.outboxOnDisk()).toBe(1);
    again.release();
    await restarted.idle();
    restarted.kill();
  });

  it("a crash between the delivery and its receipt keeps the entry: it is delivered again", async () => {
    const dir = tempDir();
    const gate = gated();
    const app = makeApp(dir, { provider: gate.provider });
    app.action(A, act(ident(), "r1", 0), GESTURE);
    await until(gate.waiting);
    app.kill(); // the turn never wrote "done"
    gate.release();
    const again = gated();
    const restarted = makeApp(dir, { provider: again.provider });
    expect(restarted.outboxOnDisk()).toBe(1);
    restarted.recover();
    await until(again.waiting);
    expect(again.seen.runs).toBe(1);
    again.release();
    await restarted.idle();
    restarted.kill();
  });
});

describe("SPROUT_ACCESS_TOKEN_FILE", () => {
  const dirOf = () => {
    const dir = join(tempDir(), "secrets");
    mkdirSync(dir);
    return dir;
  };
  it("a file that does not exist is made with mode 0600 and a fresh token; the same token comes back on the next start", () => {
    const path = join(dirOf(), "token");
    const first = accessTokenFromFile(path);
    expect(first.created).toBe(true);
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(accessTokenFromFile(path)).toEqual({ token: first.token, created: false });
  });
  it("a file others can read, a link, a directory and a file without a token are refused, and no message holds the content", () => {
    const dir = dirOf();
    const secret = "s3cr3t_".repeat(8);
    const open = join(dir, "open");
    writeFileSync(open, secret, { mode: 0o600 });
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      chmodSync(open, mode);
      let message = "";
      try {
        accessTokenFromFile(open);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("it must be 0600");
      expect(message).not.toContain(secret);
    }
    chmodSync(open, 0o400);
    expect(accessTokenFromFile(open)).toEqual({ token: secret, created: false });
    chmodSync(open, 0o600);
    const link = join(dir, "link");
    symlinkSync(open, link);
    expect(() => accessTokenFromFile(link)).toThrow(/regular file/);
    expect(() => accessTokenFromFile(dir)).toThrow(/regular file/);
    const short = join(dir, "short");
    writeFileSync(short, "tooshort-secret", { mode: 0o600 });
    let message = "";
    try {
      accessTokenFromFile(short);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("does not hold a token");
    expect(message).not.toContain("tooshort-secret");
  });
});
