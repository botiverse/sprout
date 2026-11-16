// The fence cutter gives the same blocks however the text is cut into chunks, and the
// SSE parser the same events.
import { describe, expect, it } from "vitest";
import { TODO_SOURCE } from "../src/cannedSources";
import { FenceParser, parseFences } from "../src/fence";
import { SseParser, sseEvent } from "../src/sse";

const TEXT = `Here it is.\n\n\`\`\`genui id=todos\n${TODO_SOURCE}\`\`\`\n\nDone. \`\`\` in a line is prose.\n\`\`\`js\nnot ours\n\`\`\`\n\`\`\`genui\nexport default () => <Text>{"\`\`\`"}</Text>;\n  \`\`\`\n\`\`\`\n`;

function chunked(text: string, size: number) {
  const out: string[] = [];
  const parser = new FenceParser({ prose: (t) => out.push(`P:${t}`), open: (id) => out.push(`O:${String(id)}`), source: (t) => out.push(`S:${t}`), close: (c) => out.push(`C:${String(c)}`) });
  for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
  parser.end();
  // Adjacent pieces of the same kind joined: only the order of kinds and the text matter.
  const joined: string[] = [];
  for (const piece of out) {
    const last = joined[joined.length - 1];
    if (last && last[0] === piece[0] && (piece[0] === "P" || piece[0] === "S")) joined[joined.length - 1] = last + piece.slice(2);
    else joined.push(piece);
  }
  return joined;
}

describe("FenceParser", () => {
  it("cuts the blocks out", () => {
    const { prose, blocks } = parseFences(TEXT);
    expect(blocks).toEqual([
      { id: "todos", source: TODO_SOURCE, complete: true },
      { id: null, source: 'export default () => <Text>{"```"}</Text>;\n  ```\n', complete: true },
    ]);
    expect(prose).toBe("Here it is.\n\n\nDone. ``` in a line is prose.\n```js\nnot ours\n```\n");
  });

  it("is the same for every chunk size", () => {
    const whole = chunked(TEXT, TEXT.length);
    for (const size of [1, 2, 3, 5, 7, 16, 64, 256]) expect(chunked(TEXT, size), `chunk size ${size}`).toEqual(whole);
  });

  it("hands source on before its line ends", () => {
    const seen: string[] = [];
    const parser = new FenceParser({ source: (t) => seen.push(t) });
    parser.push("```genui id=a\nexport default fun");
    expect(seen).toEqual(["export default fun"]);
  });

  it("a text that ends inside a block is an unfinished block; a bad id is no id", () => {
    expect(parseFences("```genui id=x\nconst a = 1;\n").blocks).toEqual([{ id: "x", source: "const a = 1;\n", complete: false }]);
    expect(parseFences("```genui id=a/b\nx\n```\n").blocks).toEqual([{ id: null, source: "x\n", complete: true }]);
  });
});

describe("SseParser", () => {
  it("reads events across any cut, also inside a multi-byte character's text", () => {
    const text = sseEvent("text", { text: "héllo\n\n日本" }) + ": keep-alive\n\n" + sseEvent("done", { length: 9 });
    for (const size of [1, 3, 10, 1000]) {
      const parser = new SseParser();
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...parser.push(text.slice(i, i + size)));
      expect(got.map((m) => [m.event, JSON.parse(m.data)])).toEqual([["text", { text: "héllo\n\n日本" }], ["done", { length: 9 }]]);
    }
  });
});
