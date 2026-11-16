// The reveal of a streamed answer (demo/src/chat/reveal.ts, prose.ts): the scheduler as a
// pure function of arrival times and frame ticks, the grapheme-safe cut, and the prose as
// it is drawn while it is cut somewhere in the middle. (Here because this package has the
// test runner; see chatPage.test.ts.)
import { describe, expect, it } from "vitest";
import { caretHost, healMarkdown, plainText, safeLink, toMarkdownAst } from "../../demo/src/chat/markdown";
import { cutSegments, proseOf, splitMessage } from "../../demo/src/chat/prose";
import { REVEAL, RevealScheduler, safeBoundary, skipMarkup } from "../../demo/src/chat/reveal";
import { MARKDOWN_ANSWER, cadencePieces } from "../src/provider";

interface Arrival {
  at: number;
  length: number;
}
/** Runs a reveal over arrivals with a frame every ~16.7 ms (jittered, seeded), to `until` ms. */
function simulate(arrivals: Arrival[], endAt: number | null, until: number, initial = 0) {
  const scheduler = new RevealScheduler(initial);
  const frames: { at: number; shown: number; target: number }[] = [];
  let next = 0;
  let target = initial;
  let finished = false;
  let seed = 12345;
  const jitter = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 6 - 3;
  for (let now = 0; now <= until; now += 16.7 + jitter()) {
    while (next < arrivals.length && arrivals[next]!.at <= now) {
      target = arrivals[next]!.length;
      scheduler.arrive(target, arrivals[next]!.at);
      next++;
    }
    if (endAt !== null && !finished && endAt <= now && next === arrivals.length) {
      finished = true;
      scheduler.finish(endAt);
    }
    frames.push({ at: now, shown: scheduler.tick(now), target });
  }
  return frames;
}
/** Arrivals as the scripted provider's token cadence makes them. */
function tokens(text: string, seed = 7): Arrival[] {
  let at = 100;
  let length = 0;
  return cadencePieces(text, { chars: [2, 6], ms: [15, 40], seed }).map((piece) => {
    length += piece.text.length;
    const arrival = { at, length };
    at += piece.pauseMs;
    return arrival;
  });
}
const targetAt = (arrivals: Arrival[], at: number): number => arrivals.filter((a) => a.at <= at).at(-1)?.length ?? 0;
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const TEXT = "Here is a shared to-do list. ".repeat(40);

describe("the reveal scheduler", () => {
  it("token cadence: monotonic, never ahead of the network, a few characters per frame, no frame without progress while text is owed", () => {
    const arrivals = tokens(TEXT);
    const end = arrivals.at(-1)!.at;
    const frames = simulate(arrivals, end, end + 600);
    let before = 0;
    const steps: number[] = [];
    let stalled = 0;
    for (const frame of frames) {
      expect(frame.shown).toBeGreaterThanOrEqual(before);
      expect(frame.shown).toBeLessThanOrEqual(frame.target);
      if (frame.at > 150 && frame.at < end) {
        steps.push(frame.shown - before);
        if (frame.shown === before && frame.shown < frame.target) stalled++;
      }
      before = frame.shown;
    }
    expect(stalled).toBe(0);
    expect(median(steps)).toBeGreaterThan(0.8);
    expect(median(steps)).toBeLessThanOrEqual(4);
    expect(Math.max(...steps)).toBeLessThan(12);
    // It runs about `tau` behind a steady stream: well inside the bound.
    const lagging = frames.filter((f) => f.at > 600 && f.at < end).map((f) => f.target - f.shown);
    expect(median(lagging)).toBeLessThan(80);
    expect(frames.at(-1)!.shown).toBe(TEXT.length);
  });

  it("bounded lag, whatever the lumps: what arrived more than maxLagMs ago is visible", () => {
    const shapes: Arrival[][] = [
      tokens(TEXT, 3),
      // Long polls: a lump every 400 ms.
      Array.from({ length: 12 }, (_, i) => ({ at: 200 + i * 400, length: (i + 1) * 90 })),
      // One huge piece, then silence, then a trickle.
      [{ at: 50, length: 3000 }, { at: 2500, length: 3004 }, { at: 2540, length: 3010 }],
      // A stall in the middle.
      [{ at: 0, length: 20 }, { at: 30, length: 44 }, { at: 3000, length: 300 }, { at: 3020, length: 310 }],
    ];
    for (const arrivals of shapes) {
      const frames = simulate(arrivals, null, arrivals.at(-1)!.at + 1500);
      let before = 0;
      for (const frame of frames) {
        expect(frame.shown).toBeGreaterThanOrEqual(before);
        expect(frame.shown).toBeLessThanOrEqual(frame.target);
        expect(frame.shown).toBeGreaterThanOrEqual(targetAt(arrivals, frame.at - REVEAL.maxLagMs));
        before = frame.shown;
      }
      expect(frames.at(-1)!.shown).toBe(arrivals.at(-1)!.length);
    }
  });

  it("a lump is caught up with in about tau, not pasted: its first frame shows a small part, half of it is out within 300 ms", () => {
    const frames = simulate([{ at: 100, length: 600 }], null, 1500);
    const first = frames.find((f) => f.at >= 100)!;
    expect(first.shown).toBeLessThan(60);
    expect(frames.find((f) => f.at >= 400)!.shown).toBeGreaterThan(300);
    expect(frames.find((f) => f.at >= 950)!.shown).toBe(600);
  });

  it("a small backlog is typed at the floor, not shown at once", () => {
    const frames = simulate([{ at: 100, length: 12 }], null, 800);
    const after = (ms: number) => frames.find((f) => f.at >= 100 + ms)!.shown;
    expect(after(0)).toBeLessThanOrEqual(2);
    expect(after(100)).toBeGreaterThan(3);
    expect(after(100)).toBeLessThan(9);
    expect(after(300)).toBe(12);
  });

  it("when the stream completes, the rest is visible within the deadline, evenly", () => {
    for (const backlog of [5, 200, 5000]) {
      const frames = simulate([{ at: 100, length: backlog }], 120, 700);
      const at = (ms: number) => frames.filter((f) => f.at <= 120 + ms).at(-1)!.shown;
      expect(at(REVEAL.finishMs + 20)).toBe(backlog);
      expect(frames.find((f) => f.at >= 120 + REVEAL.finishMs)!.shown).toBe(backlog);
      // Not in one step either: a third of the way through the time, a part is still to come.
      if (backlog >= 200) expect(at(80)).toBeLessThan(backlog * 0.75);
    }
    // More text that comes with the end itself (the final whole message) gets the same deadline.
    const scheduler = new RevealScheduler(0);
    scheduler.arrive(100, 0);
    scheduler.tick(0);
    scheduler.finish(50);
    scheduler.arrive(400, 60);
    let shown = 0;
    for (let now = 60; now <= 60 + REVEAL.finishMs + 17; now += 16) shown = scheduler.tick(now);
    expect(shown).toBe(400);
  });

  it("text that was there before the view is visible from the start; a text that got shorter pulls the position back", () => {
    const scheduler = new RevealScheduler(40);
    expect(scheduler.tick(0)).toBe(40);
    expect(scheduler.idle).toBe(true);
    scheduler.arrive(50, 10);
    expect(scheduler.idle).toBe(false);
    scheduler.arrive(8, 20);
    expect(scheduler.tick(30)).toBe(8);
    expect(scheduler.idle).toBe(true);
  });

  it("a quiet time is not a debt: the first frame after it shows a frame's worth, not everything", () => {
    const scheduler = new RevealScheduler(0);
    scheduler.arrive(10, 0);
    for (let now = 0; now <= 400; now += 16) scheduler.tick(now);
    expect(scheduler.idle).toBe(true);
    scheduler.arrive(210, 5000);
    expect(scheduler.tick(5000) - 10).toBeLessThan(15);
  });
});

describe("the grapheme-safe cut", () => {
  const SAMPLE = "ok 👩‍👩‍👧 fam, flag 🇩🇪🇫🇷, tone 👍🏽, accent é and ñ, keycap 1️⃣, astral 𝒳𝒴, plain.";
  const boundaries = (text: string): Set<number> => {
    const set = new Set<number>([0, text.length]);
    for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) set.add(part.index);
    return set;
  };

  it("never cuts inside a grapheme, with Intl.Segmenter and with the rule for browsers without it; never past the limit; monotonic", () => {
    const allowed = boundaries(SAMPLE);
    for (const segmenter of [true, false]) {
      let before = 0;
      for (let limit = 0; limit <= SAMPLE.length + 2; limit++) {
        const cut = safeBoundary(SAMPLE, 0, limit, true, segmenter);
        expect(allowed.has(cut)).toBe(true);
        expect(cut).toBeLessThanOrEqual(Math.min(limit, SAMPLE.length));
        expect(cut).toBeGreaterThanOrEqual(before);
        before = cut;
        // From an earlier cut, the same answer.
        const from = safeBoundary(SAMPLE, 0, Math.floor(limit / 2), true, segmenter);
        expect(safeBoundary(SAMPLE, from, limit, true, segmenter)).toBe(cut);
      }
      expect(safeBoundary(SAMPLE, 0, SAMPLE.length, true, segmenter)).toBe(SAMPLE.length);
    }
    // With the segmenter no boundary is skipped: a cut exists at every one.
    const reached = new Set<number>();
    for (let limit = 0; limit <= SAMPLE.length; limit++) reached.add(safeBoundary(SAMPLE, 0, limit, true));
    expect([...allowed].every((b) => reached.has(b))).toBe(true);
  });

  it("while the stream is open, a last grapheme that may still grow is held back; at the end it is shown", () => {
    for (const segmenter of [true, false]) {
      const half = "hi \ud83d";
      expect(safeBoundary(half, 0, 99, false, segmenter)).toBe(3);
      const joiner = "hi 👩‍";
      expect(safeBoundary(joiner, 0, 99, false, segmenter)).toBe(3);
      expect(safeBoundary(joiner, 0, 99, true, segmenter)).toBe(joiner.length);
      const flag = "hi 🇩";
      expect(safeBoundary(flag, 0, 99, false, segmenter)).toBe(3);
      expect(safeBoundary("hi 🇩🇪", 0, 99, false, segmenter)).toBe(7);
      expect(safeBoundary("plain", 0, 99, false, segmenter)).toBe(5);
    }
  });

  it("scheduler and cut together over arrivals that split graphemes: every visible prefix is whole, the end is the whole text", () => {
    const text = SAMPLE.repeat(6);
    const allowed = boundaries(text);
    // Pieces of one UTF-16 unit now and then: the network may cut anywhere.
    const arrivals: Arrival[] = [];
    for (let length = 1, at = 50; length <= text.length; length += 1 + (length % 4), at += 22) arrivals.push({ at, length: Math.min(length, text.length) });
    arrivals.push({ at: arrivals.at(-1)!.at + 20, length: text.length });
    const end = arrivals.at(-1)!.at;
    const frames = simulate(arrivals, end, end + 400);
    let cut = 0;
    for (const frame of frames) {
      const have = text.slice(0, frame.target);
      const next = safeBoundary(have, Math.min(cut, have.length), frame.shown, frame.at >= end);
      expect(next).toBeGreaterThanOrEqual(cut);
      expect(allowed.has(next)).toBe(true);
      cut = next;
    }
    expect(cut).toBe(text.length);
  });
});

describe("prose while it is being revealed", () => {
  const SOURCE = "export default function A() {\n  return <Text>hi</Text>;\n}\n";
  const TEXT = `Here is **a list**, made with \`genui\`.\n\n\`\`\`genui id=ui-2\n${SOURCE}\`\`\`\n\nTick things off:\n\n- one\n- two\n`;

  it("an open message's prose only ever grows at its end, at every cut, and never shows a fence's backticks or its source", () => {
    let before = "";
    for (let cut = 0; cut <= TEXT.length; cut++) {
      const prose = proseOf(splitMessage(TEXT.slice(0, cut), false));
      expect(prose.startsWith(before)).toBe(true);
      expect(prose).not.toContain("```");
      expect(prose).not.toContain("export default");
      before = prose;
    }
    expect(before).toBe(proseOf(splitMessage(TEXT)));
    // A line of backticks that turns out to be words is only late, not lost.
    expect(proseOf(splitMessage("``", false))).toBe("");
    expect(proseOf(splitMessage("``x", false))).toBe("``x");
    expect(proseOf(splitMessage("`np", false))).toBe("`np");
  });

  const plain = (text: string, open: boolean) => plainText(toMarkdownAst(text, open));
  const kinds = (text: string, open: boolean): string[] => {
    const out: string[] = [];
    const walk = (node: { type: string; children?: unknown[] }, depth: number) => {
      if (depth > 0 && ["paragraph", "heading", "list", "code", "table", "blockquote", "thematicBreak"].includes(node.type)) out.push(`${depth}:${node.type}`);
      for (const child of (node.children ?? []) as { type: string }[]) walk(child, depth + 1);
    };
    walk(toMarkdownAst(text, open), 0);
    return out;
  };

  it("Markdown cut anywhere: no raw marker is ever on the page, and what is visible is the beginning of what will be", () => {
    const line = "Use **bold words** and `some code`, *soft* and ~~gone~~, a [link here](https://example.com/a) and **again** `more`.";
    const whole = plain(line, false);
    for (let cut = 0; cut <= line.length; cut++) {
      const seen = plain(line.slice(0, cut), true);
      expect(seen).not.toMatch(/[*`~[\]]|\(http/);
      expect(whole.startsWith(seen.trimEnd())).toBe(true);
    }
    expect(healMarkdown("Use **bo")).toBe("Use **bo**");
    expect(healMarkdown("Use **bold*")).toBe("Use **bold**");
    expect(healMarkdown("Use **bold **")).toBe("Use **bold **".replace("bold **", "bold** "));
    expect(healMarkdown("run `np")).toBe("run `np`");
    expect(healMarkdown("run `")).toBe("run ");
    expect(healMarkdown("wait *")).toBe("wait ");
    expect(healMarkdown("see [the do")).toBe("see the do");
    expect(healMarkdown("see [the docs](https://exa")).toBe("see the docs");
    expect(healMarkdown("a **b *c")).toBe("a **b *c***");
    // Finished lines above the last one are left exactly as written; so is arithmetic.
    expect(healMarkdown("a **b\nplain")).toBe("a **b\nplain");
    expect(healMarkdown("2 * 3 = 6")).toBe("2 * 3 = 6");
    // Inside an open code fence nothing is touched.
    expect(healMarkdown("```js\nconst a = `x${")).toBe("```js\nconst a = `x${");
    // A whole text needs no healing: the same tree with and without.
    expect(toMarkdownAst(MARKDOWN_ANSWER, true)).toEqual(toMarkdownAst(MARKDOWN_ANSWER));
  });

  it("a last line that is only a marker so far is not drawn, so a block never changes its kind once it is on the page", () => {
    expect(kinds("Things:\n\n-", true)).toEqual(["1:paragraph"]);
    expect(kinds("Things:\n\n1.", true)).toEqual(["1:paragraph"]);
    expect(kinds("Things:\n\n##", true)).toEqual(["1:paragraph"]);
    // Without the rule, the dashes under a line would make it a heading for a moment.
    expect(kinds("Things\n--", true)).toEqual(["1:paragraph"]);
    expect(kinds("Things:\n\n- o", true)).toEqual(["1:paragraph", "1:list", "3:paragraph"]);
    let before: string[] = [];
    let changes = 0;
    for (let cut = 0; cut <= MARKDOWN_ANSWER.length; cut++) {
      const now = kinds(MARKDOWN_ANSWER.slice(0, cut), true);
      // Blocks that are not the last ones keep their kind.
      const settled = Math.max(0, Math.min(before.length, now.length) - 2);
      if (JSON.stringify(now.slice(0, settled)) !== JSON.stringify(before.slice(0, settled))) changes++;
      before = now;
    }
    expect(changes).toBe(0);
    expect(before).toEqual(kinds(MARKDOWN_ANSWER, false));
    expect(before.filter((k) => k.endsWith(":table"))).toHaveLength(1);
    expect(before.filter((k) => k.endsWith(":code"))).toHaveLength(1);
    expect(before.filter((k) => k.endsWith(":list")).length).toBeGreaterThanOrEqual(2);
  });

  it("lines that draw nothing are passed over, whole lines only; a table's head goes with its row of dashes", () => {
    const text = "Intro.\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n| --- | --- |\n| c | d |\n\n---\nEnd";
    const at = (needle: string) => text.indexOf(needle);
    // In the middle of words: nothing to pass over.
    expect(skipMarkup(text, 3)).toBe(3);
    // After "Intro.\n": the empty line and the fence's line, to the code.
    expect(skipMarkup(text, at("Intro.") + 7)).toBe(at("const a"));
    expect(skipMarkup(text, at("```ts") + 2)).toBe(at("const a"));
    // At the closing fence: past it, the empty line, and the table's head with its dashes.
    expect(skipMarkup(text, at("```\n\n|"))).toBe(at("| c | d |"));
    // A table's row is words.
    expect(skipMarkup(text, at("| c | d |") + 3)).toBe(at("| c | d |") + 3);
    // The rule before "End".
    expect(skipMarkup(text, at("---\nEnd"))).toBe(at("End"));
    // Inside the table's head, when the dashes under it are there: the head is drawn whole, as a table.
    expect(skipMarkup(text, at("| A | B |") + 3)).toBe(at("| c | d |"));
    // A link's address is never shown: once it is whole, the reveal does not spend time in it.
    const link = "See [the docs](https://example.com/a/long/address) now.\n";
    expect(skipMarkup(link, link.indexOf("](") + 2)).toBe(link.indexOf(" now"));
    expect(skipMarkup(link, link.indexOf("long"))).toBe(link.indexOf(" now"));
    expect(skipMarkup(link, link.indexOf("docs"))).toBe(link.indexOf("docs"));
    expect(skipMarkup(link, link.indexOf("now"))).toBe(link.indexOf("now"));
    expect(skipMarkup("See [the docs](https://exa", 20)).toBe(20);
    // A line whose newline has not arrived is not passed over (it may still become words).
    expect(skipMarkup("Intro.\n```t", 7)).toBe(7);
    expect(skipMarkup("Intro.\n| A | B |\n| --", 7)).toBe(7);
    // The scheduler is told, and never goes back.
    const scheduler = new RevealScheduler(0);
    scheduler.arrive(text.length, 0);
    scheduler.tick(0);
    scheduler.skipTo(40);
    expect(scheduler.shown).toBe(40);
    scheduler.skipTo(10);
    expect(scheduler.shown).toBe(40);
    scheduler.skipTo(1e6);
    expect(scheduler.shown).toBe(text.length);
    // The table is not drawn as a paragraph of pipes first.
    expect(kinds("Intro.\n\n| A | B", true)).toEqual(["1:paragraph"]);
    expect(kinds("Intro.\n\n| A | B |\n| --", true)).toEqual(["1:paragraph"]);
    expect(kinds("Intro.\n\n| A | B |\n| --- | --- |\n| c", true)).toEqual(["1:paragraph", "1:table"]);
  });

  it("the caret's place is the last block with words; links are only http, https or mailto; the plain text is what a reader sees", () => {
    expect(caretHost(toMarkdownAst("One.\n\nTwo **bold**"))?.type).toBe("paragraph");
    expect(caretHost(toMarkdownAst("- a\n- b\n  - c"))?.type).toBe("paragraph");
    expect(caretHost(toMarkdownAst("```js\nx"))?.type).toBe("code");
    expect(caretHost(toMarkdownAst("| a | b |\n| - | - |\n| c | d |"))?.type).toBe("tableCell");
    expect(caretHost(toMarkdownAst(""))).toBeNull();
    expect(safeLink("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeLink("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("data:text/html,x")).toBeNull();
    expect(safeLink("/relative")).toBeNull();
    expect(plain("# Title\n\nSome **bold** and `code`.\n\n- a\n- b", false)).toBe("Title\nSome bold and code.\na\nb");
    // Raw HTML in the agent's words is characters, never markup.
    expect(plain("<img src=x onerror=alert(1)> hi", false)).toContain("<img");
  });

  it("the cut of a message: prose up to the reveal, a block as soon as the prose before it is out, the caret's place", () => {
    const segments = splitMessage(TEXT);
    const before = (segments[0] as { text: string }).text.length;
    expect(cutSegments(segments, 0)).toEqual({ segments: [], tail: null });
    const part = cutSegments(segments, 10);
    expect(part.segments).toEqual([{ kind: "prose", text: TEXT.slice(0, 10) }]);
    expect(part.tail).toBe(0);
    expect(cutSegments(segments, before - 1).segments.map((s) => s.kind)).toEqual(["prose"]);
    // All the prose before the block is out: the block is there, and the caret is not on it.
    const atBlock = cutSegments(segments, before);
    expect(atBlock.segments.map((s) => s.kind)).toEqual(["prose", "block"]);
    expect(atBlock.tail).toBeNull();
    const after = cutSegments(segments, before + 5);
    expect(after.segments.map((s) => s.kind)).toEqual(["prose", "block", "prose"]);
    expect(after.tail).toBe(2);
    expect((after.segments[2] as { text: string }).text.length).toBe(5);
    expect(cutSegments(segments, 1e9).segments).toEqual(segments);
    // A message that begins with its block.
    expect(cutSegments(splitMessage("```genui id=a\nA\n```\nDone.\n"), 0).segments.map((s) => s.kind)).toEqual(["block"]);
  });
});
