/// <reference types="node" />
/**
 * The harness for sources a real model wrote (test-fixtures/model-sources/*.jsx): each is
 * given to a surface the way the chat page gives it (demo/src/chat/ChatBlock.tsx through
 * SproutSurface: the raft-ui catalog, "portable/1", the incremental compiler without
 * cells, all three host adapters, no initial state, one engine with the page's budget of
 * guests), streamed in chunks and finished, and in one step.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RAFT_UI_CATALOG } from "../../catalog-raft-ui/src/catalog";
import type { FrameResult, Prepared, SessionDiagnostic, Surface } from "../src/index";

export const FIXTURES_DIR = fileURLToPath(new URL("../../../test-fixtures/model-sources/", import.meta.url));
/** Characters per appendSource; 0 = the whole text in one append. */
export const CHUNKINGS = [5, 17, 64, 256, 0] as const;

export function modelSources(): { name: string; source: string }[] {
  return readdirSync(FIXTURES_DIR)
    .filter((file) => file.endsWith(".jsx"))
    .sort()
    .map((file) => ({ name: file, source: readFileSync(FIXTURES_DIR + file, "utf8") }));
}

export interface Outcome {
  mode: string;
  status: string;
  nodes: number;
  /** Diagnostics of the last call (the finish), and the ones of the previews that were not marked incomplete. */
  diagnostics: SessionDiagnostic[];
  previewOwn: SessionDiagnostic[];
  /** The last preview drew a tree. */
  previewDrawn: boolean;
  dropped: { props: number; events: number; unknown: number };
  after: SessionDiagnostic[];
}

export function chatSurface(prepared: Prepared, now: () => number, id = "ui-1"): Surface {
  return prepared.createSurface({
    adapters: { state: true, action: true, navigation: true },
    surfaceId: id,
    surfaceGeneration: 1,
    catalog: RAFT_UI_CATALOG,
    profile: "portable/1",
    idPrefix: `${id}-`,
    compiler: { incremental: true, cells: false },
    host: { now, resolveResource: () => null },
  });
}

/** What the page's adapter does after a finish: the server creates the state from the
 *  program's defaults and answers with a snapshot; then timers and frames run for a while. */
function settle(surface: Surface, result: FrameResult, clock: { now: number }): SessionDiagnostic[] {
  const found: SessionDiagnostic[] = [];
  for (const effect of result.effects) {
    if (effect.type !== "initState") continue;
    found.push(...surface.applyState({ type: "snapshot", revision: 1, state: effect.defaults, operationId: effect.operationId }).diagnostics);
  }
  for (let i = 0; i < 20; i++) {
    clock.now += 100;
    found.push(...surface.tick().diagnostics);
  }
  return found;
}

function outcome(mode: string, surface: Surface, end: FrameResult, previewOwn: SessionDiagnostic[], previewDrawn: boolean, clock: { now: number }): Outcome {
  const after = end.status === "ready" ? settle(surface, end, clock) : [];
  const frame = surface.current();
  return {
    mode,
    status: surface.status(),
    nodes: frame?.stats.nodes ?? 0,
    diagnostics: end.diagnostics,
    previewOwn,
    previewDrawn,
    dropped: { props: frame?.stats.droppedProps ?? 0, events: frame?.stats.droppedEvents ?? 0, unknown: frame?.stats.unknownComponents ?? 0 },
    after,
  };
}

/** Streamed: appendSource in chunks of `size` (a tick between the chunks, as the page's
 *  scheduler would), then finishSource with the length the server stored. */
export function runStreamed(prepared: Prepared, source: string, size: number): Outcome {
  const clock = { now: 1000 };
  const surface = chatSurface(prepared, () => clock.now);
  try {
    const previewOwn: SessionDiagnostic[] = [];
    const step = size === 0 ? Math.max(source.length, 1) : size;
    for (let offset = 0; offset < source.length; offset += step) {
      const result = surface.appendSource({ revision: 1, offset, text: source.slice(offset, offset + step) });
      previewOwn.push(...result.diagnostics.filter((d) => d.incomplete !== true));
      clock.now += 16;
      previewOwn.push(...surface.tick().diagnostics.filter((d) => d.incomplete !== true));
    }
    const previewDrawn = surface.current() !== null;
    const end = surface.finishSource({ revision: 1, length: source.length });
    return outcome(size === 0 ? "stream/whole" : `stream/${size}`, surface, end, previewOwn, previewDrawn, clock);
  } finally {
    surface.dispose();
  }
}

/** One step: the `source` prop of SproutSurface (setSource finished). */
export function runOneShot(prepared: Prepared, source: string): Outcome {
  const clock = { now: 1000 };
  const surface = chatSurface(prepared, () => clock.now);
  try {
    const end = surface.setSource({ revision: 1, source, finished: true });
    return outcome("oneshot", surface, end, [], false, clock);
  } finally {
    surface.dispose();
  }
}

export function runAll(prepared: Prepared, source: string): Outcome[] {
  return [...CHUNKINGS.map((size) => runStreamed(prepared, source, size)), runOneShot(prepared, source)];
}

export const describeDiagnostic = (d: SessionDiagnostic): string =>
  `${d.code} [${d.phase}${d.line === undefined ? "" : `, line ${d.line}`}] ${d.message}`;

export function report(name: string, outcomes: readonly Outcome[]): string {
  const lines: string[] = [];
  for (const o of outcomes) {
    const ok = o.status === "ready" && o.nodes > 0 && o.diagnostics.length === 0;
    lines.push(`${ok ? "ok  " : "FAIL"} ${name} ${o.mode}: ${o.status}, ${o.nodes} nodes, dropped props ${o.dropped.props} / events ${o.dropped.events} / unknown ${o.dropped.unknown}${o.previewDrawn ? ", preview drawn" : ""}`);
    for (const d of o.diagnostics) lines.push(`       finish: ${describeDiagnostic(d)}`);
    for (const d of [...new Map(o.previewOwn.map((x) => [describeDiagnostic(x), x])).values()].slice(0, 6)) lines.push(`       preview: ${describeDiagnostic(d)}`);
    for (const d of [...new Map(o.after.map((x) => [describeDiagnostic(x), x])).values()].slice(0, 6)) lines.push(`       after: ${describeDiagnostic(d)}`);
  }
  return lines.join("\n");
}
