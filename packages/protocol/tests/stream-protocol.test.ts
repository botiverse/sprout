import { describe, expect, it } from "vitest";
import {
  SPROUT_STREAM_EVENT_TYPE,
  SPROUT_STREAM_PART_KIND,
  SseLineParser,
  StreamSegmenter,
  applyStreamEventToParts,
  collectReasoningFromParts,
  createResumableStreamBuffer,
  decodeSseSproutEvent,
  formatSseComment,
  formatSseEvent,
  parseLastEventId,
  reconstructContentFromParts,
} from "../src/stream";
import type { SproutStreamEvent, SproutStreamPart } from "../src/stream";

function feedSegmenter(text: string, chunkSizes: number[], messageId = "m10"): {
  events: SproutStreamEvent[];
  parts: SproutStreamPart[];
} {
  const seg = new StreamSegmenter({ messageId });
  const buf = createResumableStreamBuffer(`c1:${messageId}`);
  let pos = 0;
  let sizeIdx = 0;
  while (pos < text.length) {
    const step = chunkSizes[sizeIdx % chunkSizes.length]!;
    sizeIdx += 1;
    const chunk = text.slice(pos, pos + step);
    pos += step;
    for (const ev of seg.pushText(chunk)) {
      buf.append(ev);
    }
  }
  for (const ev of seg.finish()) {
    buf.append(ev);
  }
  const { events } = buf.replay(0);
  let reduced: SproutStreamPart[] = [];
  for (const ev of events) {
    reduced = applyStreamEventToParts(reduced, ev);
  }
  expect(reduced).toEqual(seg.snapshotParts());
  return { events: [...events], parts: reduced };
}

describe("@sprout-build/protocol/stream", () => {
  it("streams prose & sprout TSX with zero partial-fence flash across 1-char, 3-char, CRLF, and full-chunk splits", () => {
    const sample = [
      "Here is an interactive planner:",
      "",
      "```sprout",
      "export default function App() {",
      '  return <Card title="Plan">Ready</Card>;',
      "}",
      "```",
      "Let me know if you want changes.",
    ].join("\n");

    const sampleCrlf = sample.replace(/\n/g, "\r\n");

    for (const input of [sample, sampleCrlf]) {
      for (const sizes of [[1], [2], [3, 5, 1], [7, 13], [input.length]]) {
        const { events, parts } = feedSegmenter(input, sizes, "m42");
        expect(parts).toHaveLength(3);
        expect(parts[0]).toMatchObject({
          kind: SPROUT_STREAM_PART_KIND.TEXT,
          content: "Here is an interactive planner:\n",
          closed: true,
        });
        expect(parts[1]).toMatchObject({
          kind: SPROUT_STREAM_PART_KIND.SPROUT,
          surfaceId: "m42-1",
          segmentIndex: 1,
          content: 'export default function App() {\n  return <Card title="Plan">Ready</Card>;\n}',
          closed: true,
        });
        expect(parts[2]).toMatchObject({
          kind: SPROUT_STREAM_PART_KIND.TEXT,
          content: "Let me know if you want changes.",
          closed: true,
        });

        // Never leak partial fence openers/closers into text or sprout deltas.
        const textDeltas = events
          .filter((e) => e.type === SPROUT_STREAM_EVENT_TYPE.PART_DELTA && e.kind === "text")
          .map((e) => (e.type === SPROUT_STREAM_EVENT_TYPE.PART_DELTA ? e.delta : ""))
          .join("");
        expect(textDeltas).not.toContain("```");
      }
    }
  });

  it("streams normal prose and normal TSX characters immediately without waiting for newline", () => {
    const seg = new StreamSegmenter({ messageId: "m1" });
    const ev1 = seg.pushText("Hello");
    expect(ev1.some((e) => e.type === "part.delta" && e.kind === "text" && e.delta === "Hello")).toBe(true);

    // Partial potential fence line is held until newline.
    const ev2 = seg.pushText("\n```sp");
    expect(ev2.filter((e) => e.type === "part.delta")).toHaveLength(0);

    const ev3 = seg.pushText("rout\n");
    expect(ev3.some((e) => e.type === "part.start" && e.kind === "sprout" && e.surfaceId === "m1-1")).toBe(true);

    // Normal TSX inside sprout streams immediately without waiting for newline.
    const ev4 = seg.pushText("export default function App() {");
    expect(
      ev4.some(
        (e) =>
          e.type === "part.delta" &&
          e.kind === "sprout" &&
          e.delta === "export default function App() {",
      ),
    ).toBe(true);

    // Potential closing fence inside sprout is held until newline.
    const ev5 = seg.pushText("\n```");
    expect(ev5.filter((e) => e.type === "part.delta" && e.delta.includes("```"))).toHaveLength(0);

    const ev6 = seg.pushText("\n");
    expect(ev6.some((e) => e.type === "part.end" && e.kind === "sprout" && e.closed === true)).toBe(true);
  });

  it("handles nested non-sprout fences, 4-backtick variable fences, and unclosed truncated sprout blocks", () => {
    const nested = [
      "Example docs:",
      "````markdown",
      "```sprout",
      "export default function NotExtracted() {}",
      "```",
      "````",
      "````sprout",
      "const snippet = '```not a close```';",
      "export default function RealCard() { return <div />; }",
      "````",
    ].join("\n");

    const { parts } = feedSegmenter(nested, [1, 4, 2], "m7");
    expect(parts).toHaveLength(2);
    expect(parts[0]!.kind).toBe("text");
    expect(parts[0]!.content).toContain("NotExtracted");
    expect(parts[1]).toMatchObject({
      kind: "sprout",
      surfaceId: "m7-1",
      segmentIndex: 1,
      closed: true,
    });
    expect(parts[1]!.content).toContain("```not a close```");
    expect(parts[1]!.content).toContain("RealCard");

    // Truncated unclosed sprout block emits closed: false on finish().
    const truncated = feedSegmenter("Intro\n```sprout\nexport default function Cut() {", [5], "m8");
    expect(truncated.parts[1]).toMatchObject({
      kind: "sprout",
      surfaceId: "m8-1",
      closed: false,
    });

    // Consecutive sprout cards separated by single blank lines must preserve exact segmentIndex
    // parity with parseMessageSegments without leaking textNeedsNewline into phantom "\n" text parts.
    const multiBlank = feedSegmenter(
      "\n```sprout\nexport default function A() {}\n```\n\n```sprout\nexport default function B() {}\n```\n\n```sprout\nexport default function C() {}\n```",
      [3, 7],
      "m10",
    );
    expect(multiBlank.parts.map((p) => (p.kind === "sprout" ? `${p.kind}:${p.surfaceId}` : p.kind))).toEqual([
      "sprout:m10-0",
      "sprout:m10-1",
      "sprout:m10-2",
    ]);

    // Trailing text after a leading-blank-line sprout block must not gain a spurious leading "\n".
    const afterBlank = feedSegmenter("\n```sprout\nexport default function A() {}\n```\nAfter", [4], "m11");
    expect(afterBlank.parts.map((p) => ({ kind: p.kind, content: p.content }))).toEqual([
      { kind: "sprout", content: "export default function A() {}" },
      { kind: "text", content: "After" },
    ]);

    // Double leading blank line before text preserves both newlines.
    const doubleBlank = feedSegmenter("\n\nhello", [1], "m12");
    expect(doubleBlank.parts).toHaveLength(1);
    expect(doubleBlank.parts[0]!.content).toBe("\n\nhello");
  });

  it("supports reasoning + atomic part.replace + SSE round-trip across arbitrary chunk slices", () => {
    const seg = new StreamSegmenter({ messageId: "m9" });
    const buf = createResumableStreamBuffer("c1:m9");
    buf.append({ type: "turn.start", chatId: "c1", messageId: "m9", delivery: "stream", provider: "oar:antigravity", model: "gemini-4" });
    for (const ev of seg.pushReasoning("Step 1. ")) buf.append(ev);
    for (const ev of seg.pushReasoning("Step 2.")) buf.append(ev);
    for (const ev of seg.pushText("Hi!\n```sprout\nexport default function Broken() {}\n```")) buf.append(ev);
    for (const ev of seg.finish()) buf.append(ev);

    const sproutPart = seg.findSproutPartBySegmentIndex(1)!;
    buf.append({
      type: "part.replace",
      partId: sproutPart.partId,
      kind: "sprout",
      surfaceId: sproutPart.surfaceId,
      segmentIndex: 1,
      content: "export default function Fixed() { return <div />; }",
      closed: true,
    });
    buf.append({
      type: "turn.done",
      status: "done",
      content: "Hi!\n```sprout\nexport default function Fixed() { return <div />; }\n```",
      reasoning: "Step 1. Step 2.",
      autoRepaired: true,
    });

    // Encode all events to SSE text with keepalive comments, slice by 7 chars, decode back.
    const { events: all } = buf.replay(0);
    const wire =
      formatSseComment("connected") +
      all.map((e, i) => (i === 2 ? formatSseComment("keepalive") + formatSseEvent(e) : formatSseEvent(e))).join("");

    const parser = new SseLineParser();
    const decoded: SproutStreamEvent[] = [];
    for (let i = 0; i < wire.length; i += 7) {
      for (const frame of parser.push(wire.slice(i, i + 7))) {
        const ev = decodeSseSproutEvent(frame);
        if (ev) decoded.push(ev);
      }
    }
    for (const frame of parser.finish()) {
      const ev = decodeSseSproutEvent(frame);
      if (ev) decoded.push(ev);
    }

    expect(decoded).toHaveLength(all.length);
    expect(decoded.map((e) => e.seq)).toEqual(all.map((e) => e.seq));

    let parts: SproutStreamPart[] = [];
    for (const ev of decoded) {
      parts = applyStreamEventToParts(parts, ev);
    }
    expect(collectReasoningFromParts(parts)).toBe("Step 1. Step 2.");
    expect(reconstructContentFromParts(parts)).toContain("Fixed()");
    expect(reconstructContentFromParts(parts)).not.toContain("Broken()");

    // Replaying overlapping events idempotently produces zero duplicated text.
    const beforeLen = parts.map((p) => p.content.length);
    let replayed = parts;
    for (const ev of decoded.slice(0, -1)) {
      replayed = applyStreamEventToParts(replayed, ev);
    }
    expect(replayed.map((p) => p.content.length)).toEqual(beforeLen);
  });

  it("supports ResumableStreamBuffer cursor replay, live fan-out, gap detection, and Last-Event-ID parsing", () => {
    expect(parseLastEventId("42")).toBe(42);
    expect(parseLastEventId(" 0 ")).toBe(0);
    expect(parseLastEventId("-3")).toBe(0);
    expect(parseLastEventId("abc")).toBe(0);
    expect(parseLastEventId(null)).toBe(0);

    const buf = createResumableStreamBuffer("c1:m1", { maxEvents: 16 });
    const liveLog: number[] = [];
    const sub1 = buf.subscribe(0, (e) => liveLog.push(e.seq));
    expect(sub1.alreadyTerminal).toBe(false);

    for (let i = 1; i <= 20; i += 1) {
      buf.append({
        type: "part.delta",
        partId: "m1:text:0",
        kind: "text",
        offset: i - 1,
        delta: "x",
      });
    }
    expect(liveLog).toHaveLength(20);
    sub1.unsubscribe();

    // Fresh subscriber (afterSeq === 0) after head eviction must also see gap === true.
    expect(buf.replay(0).gap).toBe(true);

    // Cursor 2 was evicted (oldest retained is seq 5) -> gap === true.
    const lateGap: number[] = [];
    const subGap = buf.subscribe(2, (e) => lateGap.push(e.seq));
    expect(subGap.gap).toBe(true);
    expect(lateGap[0]).toBe(5);
    expect(lateGap.at(-1)).toBe(20);

    // Cursor 18 is within window -> gap === false, replays 19 & 20 and receives live 21.
    const exactResume: number[] = [];
    const subExact = buf.subscribe(18, (e) => exactResume.push(e.seq));
    expect(subExact.gap).toBe(false);
    expect(exactResume).toEqual([19, 20]);

    buf.append({ type: "turn.done", status: "done", content: "x".repeat(20) });
    expect(exactResume).toEqual([19, 20, 21]);
    expect(buf.isTerminal).toBe(true);

    // Late subscriber after terminal gets immediate replay + alreadyTerminal: true.
    const afterDone: number[] = [];
    const subDone = buf.subscribe(19, (e) => afterDone.push(e.seq));
    expect(subDone.alreadyTerminal).toBe(true);
    expect(afterDone).toEqual([20, 21]);
    subGap.unsubscribe();
    subExact.unsubscribe();
    subDone.unsubscribe();
  });
});
