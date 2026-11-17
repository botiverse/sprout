import { beforeAll, describe, expect, it } from "vitest";
import type { EventArgumentsKind, JsonValue } from "@genui/protocol";
import { checkHandlerArguments, eventArgumentsKind } from "@genui/validator";
import { prepare } from "../src/index";
import type { Effect, FrameResult, Prepared, StateReceipt, Surface, SurfaceOptions } from "../src/index";
import { PROTOTYPE_CATALOG, find, textOf } from "./helpers";
import vectors from "../../protocol/vectors/session-semantic.json";

// vectors/session-semantic.json is HAND-DERIVED: every expectation was written from the
// text of the rulings (SPEC section 15), not produced by this session. This file is only
// the interpreter of its steps. What a step does not state is not compared.
interface Expect {
  status?: string;
  inert?: boolean;
  changed?: boolean;
  /** Every diagnostic code of the call, as a multiset. */
  codes?: string[];
  /** Codes that must be among the call's diagnostics (others may be there too). */
  codesInclude?: string[];
  /** Codes that must not be among them. */
  codesExclude?: string[];
  /** Substrings, each of which some diagnostic message of the call contains. */
  messagesInclude?: string[];
  /** The text of the tree the surface holds after the call (all text nodes, in order). */
  text?: string;
  /** The surface holds no tree items. */
  emptyTree?: boolean;
  /** The effects of the call, in order: each a subset the real effect must match. */
  effects?: Record<string, unknown>[];
  inertReason?: string;
  stalePreview?: boolean;
  uncertain?: boolean;
  /** runtimeEpoch of the frame the surface holds. */
  epoch?: number;
  /** stateRevision of the frame the surface holds. */
  stateRevision?: number;
  /** surfaceGeneration of the held frame's envelope; null: the envelope has no such field. */
  generation?: number | null;
  /** Operations not answered yet (sent or waiting to be sent). */
  pending?: number;
  /** How many operations the call handed back as dropped (FrameResult.droppedOperations). */
  droppedCount?: number;
  /** Exact reason of each dropped operation, in order. */
  droppedReasons?: string[];
  /** Length of draftOperations on each dropped operation (null when absent), in order. */
  droppedDraftLengths?: (number | null)[];
  /** All operation and request ids emitted so far in the scenario: this many, all different. */
  allIdsDistinct?: number;
}
interface Step {
  do: "setSource" | "feed" | "finish" | "abandon" | "append" | "retry" | "click" | "dispatch" | "tick" | "visibility" | "state" | "result" | "remount";
  expect?: Expect;
  [key: string]: unknown;
}
interface Scenario {
  name: string;
  ruling: string;
  options?: { initialState?: { revision: number; state: Record<string, JsonValue> }; limits?: SurfaceOptions["limits"]; surfaceGeneration?: number; stateGuarantees?: { revisionFence?: boolean } };
  sources?: Record<string, string>;
  steps: Step[];
}

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

function run(scenario: Scenario): void {
  let now = 0;
  const make = (): Surface => prepared.createSurface({ surfaceId: "s1", catalog: PROTOTYPE_CATALOG, host: { now: () => now }, ...scenario.options });
  let surface = make();
  /** operationId of every proposeState effect and requestId of every emitAction so far, in order. */
  const operationIds: string[] = [];
  const requestIds: string[] = [];
  const source = (step: Step): string => (typeof step.source === "string" ? step.source : scenario.sources![step.sourceName as string]!);
  const node = (label: string) => {
    const tree = surface.current()?.tree ?? [];
    const hit = find(tree, (n) => Object.keys(n.e).length > 0 && textOf(n) === label) ?? find(tree, (n) => n.p.label === label);
    if (!hit) throw new Error(`no node "${label}"`);
    return hit;
  };
  const resolve = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith("$op:")) return operationIds[Number(value.slice(4))];
    if (typeof value === "string" && value.startsWith("$request:")) return requestIds[Number(value.slice(9))];
    if (Array.isArray(value)) return value.map(resolve);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
    return value;
  };
  scenario.steps.forEach((step, index) => {
    const at = `step ${index + 1} (${step.do})`;
    if (typeof step.advance === "number") now += step.advance;
    let result: FrameResult;
    if (step.do === "setSource") result = surface.setSource({ revision: step.revision as number, source: source(step), finished: step.finished === true });
    else if (step.do === "feed") {
      // The source in chunks of `chunk` characters; the expectation is on the last chunk.
      const text = source(step);
      const size = step.chunk as number;
      result = surface.appendSource({ revision: step.revision as number, offset: 0, text: text.slice(0, size) });
      for (let offset = size; offset < text.length; offset += size) result = surface.appendSource({ revision: step.revision as number, offset, text: text.slice(offset, offset + size) });
    } else if (step.do === "finish") result = surface.finishSource({ revision: step.revision as number });
    else if (step.do === "abandon") result = surface.abandonSource({ revision: step.revision as number, state: step.state as "cancelled" | "error", ...(typeof step.message === "string" ? { message: step.message } : {}) });
    else if (step.do === "append") result = surface.appendSource({ revision: step.revision as number, offset: step.offset as number, text: step.text as string });
    else if (step.do === "click" || step.do === "dispatch") {
      const frame = surface.current()!;
      const target = node(step.label as string);
      const name = (step.name as string | undefined) ?? "click";
      const stale = (step.stale ?? {}) as Record<string, unknown>;
      result = surface.dispatch({
        surfaceId: frame.envelope.surfaceId, epoch: frame.envelope.runtimeEpoch, frameRevision: frame.envelope.frameRevision, nodeId: target.i, name, handler: target.e[name]!.h,
        ...(step.args === undefined ? {} : { args: step.args as unknown[] }),
        ...stale,
      });
    } else if (step.do === "tick") result = surface.tick();
    else if (step.do === "retry") result = surface.retryState();
    else if (step.do === "visibility") result = surface.setVisibility(step.visibility as { visible?: boolean; foreground?: boolean });
    else if (step.do === "state") result = surface.applyState(resolve(step.receipt) as StateReceipt);
    else if (step.do === "result") result = surface.applyResult(resolve(step.receipt) as { requestId: string; status: string });
    else {
      // A reload: the surface is disposed and made again (same id, same engine).
      surface.dispose();
      surface = make();
      return;
    }
    for (const effect of result.effects as Effect[]) {
      if (effect.type === "proposeState") operationIds.push(effect.operationId);
      if (effect.type === "emitAction") requestIds.push(effect.requestId);
    }
    const expected = step.expect;
    if (!expected) return;
    const got = result.diagnostics.map((d) => d.code);
    if (expected.codes) expect([...got].sort(), `${at}: codes ${JSON.stringify(result.diagnostics.map((d) => d.message))}`).toEqual([...expected.codes].sort());
    for (const code of expected.codesInclude ?? []) expect(got, at).toContain(code);
    for (const code of expected.codesExclude ?? []) expect(got, at).not.toContain(code);
    for (const part of expected.messagesInclude ?? []) expect(result.diagnostics.some((d) => d.message.includes(part)), `${at}: a message with "${part}" in ${JSON.stringify(result.diagnostics.map((d) => d.message))}`).toBe(true);
    if (expected.status !== undefined) expect(result.status, at).toBe(expected.status);
    if (expected.inert !== undefined) expect(result.inert, at).toBe(expected.inert);
    if (expected.uncertain !== undefined) expect(result.uncertain !== undefined, at).toBe(expected.uncertain);
    if (expected.inertReason !== undefined) expect(result.inertReason, at).toBe(expected.inertReason);
    if (expected.stalePreview !== undefined) expect(result.stalePreview === true, at).toBe(expected.stalePreview);
    if (expected.changed !== undefined) expect(result.changed, at).toBe(expected.changed);
    if (expected.text !== undefined) expect((surface.current()?.tree ?? []).map(textOf).join(""), at).toBe(expected.text);
    if (expected.emptyTree !== undefined) expect(surface.current() !== null && surface.current()!.tree.length === 0, at).toBe(expected.emptyTree);
    if (expected.effects) {
      expect(result.effects.length, `${at}: effects ${JSON.stringify(result.effects)}`).toBe(expected.effects.length);
      expected.effects.forEach((effect, i) => expect(result.effects[i], `${at}: effect ${i}`).toMatchObject(resolve(effect) as object));
    }
    if (expected.epoch !== undefined) expect(surface.current()!.envelope.runtimeEpoch, at).toBe(expected.epoch);
    if (expected.stateRevision !== undefined) expect(surface.current()!.envelope.stateRevision, at).toBe(expected.stateRevision);
    if (expected.generation !== undefined) {
      const envelope = surface.current()!.envelope;
      expect("surfaceGeneration" in envelope ? envelope.surfaceGeneration : null, at).toBe(expected.generation);
    }
    if (expected.pending !== undefined) expect(surface.pendingOperations().length, at).toBe(expected.pending);
    if (expected.droppedCount !== undefined) expect(result.droppedOperations?.length ?? 0, at).toBe(expected.droppedCount);
    if (expected.droppedReasons !== undefined) expect((result.droppedOperations ?? []).map((d) => d.reason), at).toEqual(expected.droppedReasons);
    if (expected.droppedDraftLengths !== undefined) expect((result.droppedOperations ?? []).map((d) => d.draftOperations?.length ?? null), at).toEqual(expected.droppedDraftLengths);
    if (expected.allIdsDistinct !== undefined) {
      const all = [...operationIds, ...requestIds];
      expect(all.length, at).toBe(expected.allIdsDistinct);
      expect(new Set(all).size, `${at}: ${all.join(" ")}`).toBe(all.length);
    }
  });
  surface.dispose();
}

describe("vectors/session-semantic.json (hand-derived)", () => {
  expect(vectors.handDerived).toBe(true);
  it.each((vectors.scenarios as unknown as Scenario[]).map((s) => [`${s.ruling}: ${s.name}`, s] as const))("%s", (_name, scenario) => run(scenario));
});

describe("vectors/session-semantic.json: event arguments (hand-derived)", () => {
  const table = vectors.eventArguments;
  it.each(Object.entries(table.kinds))("the arguments of %s are of kind %s", (name, kind) => {
    expect(eventArgumentsKind({ components: {} }, "h", "div", name)).toBe(kind);
  });
  it.each(table.cases.map((c, index) => [index, c.kind, JSON.stringify(c.args).slice(0, 60), c] as const))("case %i: %s %s", (_i, _k, _a, c) => {
    const checked = checkHandlerArguments(c.kind as EventArgumentsKind, c.args);
    expect(checked.ok, checked.ok ? "" : checked.reason).toBe(c.valid);
    // Valid arguments cross exactly as given: nothing is cut or left out.
    if (checked.ok) expect(checked.args).toEqual(c.args);
  });
});
