/**
 * Server-sent events, both ends, without node or DOM types: the text of one event, and
 * a parser for a fetch body (the page and the tests read POST streams with it, which
 * EventSource cannot do). One event = `event: <type>` + one `data:` line of JSON.
 */
export function sseEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface SseMessage {
  event: string;
  data: string;
}

/** Feed decoded text; complete events come out. Comment lines (": ...") are skipped. */
export class SseParser {
  private buffer = "";

  push(text: string): SseMessage[] {
    this.buffer += text;
    const out: SseMessage[] = [];
    for (;;) {
      const end = this.buffer.search(/\r?\n\r?\n/);
      if (end === -1) break;
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end).replace(/^\r?\n\r?\n/, "");
      let event = "message";
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
    return out;
  }
}

interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

/** Reads an SSE response body to its end (or until `onMessage` returns false). The
 *  decoder is kept across network chunks, so a character cut in two arrives whole. */
export async function readSse(body: { getReader(): ByteReader }, onMessage: (message: SseMessage) => boolean | void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const message of parser.push(decoder.decode(value, { stream: true }))) {
        if (onMessage(message) === false) return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
