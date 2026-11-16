/**
 * Measuring, off unless the URL fragment says `&trace=1`: the page then keeps, in
 * `window.__sproutTrace`, when each text delta arrived (and over which transport, with the
 * server's publish time it carried) and when each reveal step was drawn. Times are ms
 * since the epoch on this machine's clock. Sizes and times only.
 */
export interface TraceEntry {
  k: "recv" | "paint" | "send" | "echo";
  t: number;
  [field: string]: unknown;
}

const on = typeof window !== "undefined" && /(?:^#|&)trace=1(?:&|$)/.test(window.location.hash);
const entries: TraceEntry[] = [];
if (on) (window as unknown as { __sproutTrace: TraceEntry[] }).__sproutTrace = entries;

export const trace: ((entry: TraceEntry) => void) | null = on ? (entry) => void entries.push(entry) : null;
export const traceNow = (): number => performance.timeOrigin + performance.now();
