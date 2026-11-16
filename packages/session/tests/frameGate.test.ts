import { beforeAll, describe, expect, it } from "vitest";
import { POLL_SOURCE } from "../../../test-fixtures/genuiExamples";
import { FrameGate, coalescePerFrame, immediate } from "../src/index";
import type { FrameClock, FrameResult, Prepared } from "../src/index";
import { codes, feed, prepareCounting, shape, surfaceOf } from "./helpers";
import type { Counters } from "./helpers";

let prepared: Prepared;
let counters: Counters;
beforeAll(async () => {
  ({ prepared, counters } = await prepareCounting());
});

const fakeClock = () => {
  const frames = new Map<number, () => void>();
  const timers = new Map<number, () => void>();
  let next = 1;
  const clock: FrameClock = {
    requestFrame: (callback) => (frames.set(next, callback), next++),
    cancelFrame: (id) => void frames.delete(id),
    setTimer: (callback) => (timers.set(next, callback), next++),
    clearTimer: (id) => void timers.delete(id as number),
  };
  const fire = (map: Map<number, () => void>) => {
    const due = [...map.values()];
    map.clear();
    for (const callback of due) callback();
  };
  return { clock, frame: () => fire(frames), timeout: () => fire(timers), pending: () => frames.size + timers.size };
};

// The prototype's tests (tests/genuiCells.test.ts, describe("FrameGate")), unchanged
// but for the import.
describe("FrameGate: one run per frame, on the latest value", () => {
  it("chunks that arrive within one frame run once, with the last of them", () => {
    const { clock, frame, pending } = fakeClock();
    const ran: [string, number][] = [];
    const gate = new FrameGate<string>((value, folded) => ran.push([value, folded]), 200, clock);
    gate.push("a");
    gate.push("ab");
    gate.push("abc");
    expect(ran).toEqual([]);
    frame();
    expect(ran).toEqual([["abc", 3]]);
    expect(pending()).toBe(0);
    gate.push("abcd");
    frame();
    expect(ran).toEqual([["abc", 3], ["abcd", 1]]);
  });

  it("a page without frames (hidden) still runs it, by the timer", () => {
    const { clock, timeout, frame } = fakeClock();
    const ran: string[] = [];
    const gate = new FrameGate<string>((value) => ran.push(value), 200, clock);
    gate.push("a");
    gate.push("ab");
    timeout();
    expect(ran).toEqual(["ab"]);
    // The frame that comes later has nothing left to do.
    frame();
    expect(ran).toEqual(["ab"]);
  });

  it("cancel: whoever runs the latest state itself takes what was waiting", () => {
    const { clock, frame, timeout } = fakeClock();
    const ran: string[] = [];
    const gate = new FrameGate<string>((value) => ran.push(value), 200, clock);
    gate.push("a");
    gate.push("ab");
    expect(gate.cancel()).toBe(2);
    frame();
    timeout();
    expect(ran).toEqual([]);
    expect(gate.cancel()).toBe(0);
  });
});

describe("scheduling policy", () => {
  it("the default is immediate: every append that changes the tree returns its frame", () => {
    const surface = surfaceOf(prepared, { scheduling: immediate() });
    const results = feed(surface, POLL_SOURCE, 256);
    expect(results.some((r) => r.changed)).toBe(true);
    expect(results.every((r) => r.deferred === undefined)).toBe(true);
    const plain = surfaceOf(prepared);
    expect(feed(plain, POLL_SOURCE, 256).map((r) => r.changed)).toEqual(results.map((r) => r.changed));
    surface.dispose();
    plain.dispose();
  });

  it("coalescePerFrame: appends within a frame are one compile and render, delivered to onFrame", () => {
    const { clock, frame, pending } = fakeClock();
    const delivered: FrameResult[] = [];
    const surface = surfaceOf(prepared, { scheduling: coalescePerFrame(clock), host: { now: () => 0, onFrame: (r) => delivered.push(r) } });
    const before = { ...counters };
    const results = feed(surface, POLL_SOURCE.slice(0, 1200), 64);
    for (const r of results) expect(r).toMatchObject({ changed: false, frame: null, deferred: true });
    expect(counters).toEqual(before);
    // Offsets are still answered at once.
    expect(codes(surface.appendSource({ revision: 1, offset: 5000, text: "x" }))).toEqual(["SOURCE_GAP"]);
    frame();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.changed).toBe(true);
    expect(counters.render - before.render).toBe(1);
    expect(pending()).toBe(0);
    // The rest arrives and the source is finished before the next frame: finish runs at once.
    feed(surface, POLL_SOURCE, 64).forEach((r) => expect(r.changed).toBe(false));
    expect(pending()).toBe(2);
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(end.changed).toBe(true);
    expect(pending()).toBe(0);
    frame();
    expect(delivered).toHaveLength(1);
    const whole = surfaceOf(prepared);
    expect(shape(surface.current()!.tree)).toBe(shape(whole.setSource({ revision: 1, source: POLL_SOURCE, finished: true }).frame!.tree));
    whole.dispose();
    surface.dispose();
  });

  it("coalescePerFrame: the fallback timer runs it when no frame comes; dispose cancels what waits", () => {
    const { clock, timeout, frame, pending } = fakeClock();
    const delivered: FrameResult[] = [];
    const surface = surfaceOf(prepared, { scheduling: coalescePerFrame(clock, { fallbackMs: 50 }), host: { now: () => 0, onFrame: (r) => delivered.push(r) } });
    feed(surface, POLL_SOURCE.slice(0, 1200), 256);
    timeout();
    expect(delivered).toHaveLength(1);
    surface.appendSource({ revision: 1, offset: 1200, text: POLL_SOURCE.slice(1200) });
    expect(pending()).toBe(2);
    surface.dispose();
    expect(pending()).toBe(0);
    frame();
    timeout();
    expect(delivered).toHaveLength(1);
  });
});
