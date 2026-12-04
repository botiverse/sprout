import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applySharedOp,
  canonicalJsonStringify,
  createInitialSnapshot,
  formatSharedStateForAgent,
  generateOrderKey,
  hasPersonalizedVisibility,
  isTransitionIrreversible,
  projectEventForViewer,
  projectOptimisticSnapshot,
  projectSnapshotForViewer,
  renderPlainTextFallback,
  truncateByCodePoints,
  utf8ByteLength,
  validateOrderKey,
  validateSchemaUpgrade,
  validateSharedSchema,
  validateVNodeTree,
  validateWakeRules,
} from "../src/index.js";
import type {
  LocalPendingOp,
  SharedOpContext,
  SharedOpLogEntry,
  SharedOpRequest,
  SharedSchema,
  SharedSnapshot,
  StageStateSpec,
  StoredListState,
  ViewerContext,
  ViewerCounterState,
  ViewerListState,
  ViewerPerUserState,
  ViewerSnapshot,
  ViewerStageState,
  WakeRule,
} from "../src/index.js";

const vectorsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");

function loadVector<T>(filename: string): T {
  return JSON.parse(readFileSync(join(vectorsDir, filename), "utf8")) as T;
}

describe("cross-platform JSON vectors: fractional-index", () => {
  interface FiVectors {
    generate: Array<{ id: string; before: string | null; after: string | null; expected: string }>;
    invalid: Array<{ id: string; before: string | null; after: string | null }>;
  }
  const vec = loadVector<FiVectors>("fractional-index.vectors.json");

  for (const c of vec.generate) {
    it(c.id, () => {
      const actual = generateOrderKey(c.before, c.after);
      expect(actual).toBe(c.expected);
      expect(validateOrderKey(actual)).toBe(true);
      if (c.before !== null) expect(c.before < actual).toBe(true);
      if (c.after !== null) expect(actual < c.after).toBe(true);
    });
  }

  for (const c of vec.invalid) {
    it(c.id, () => {
      expect(() => generateOrderKey(c.before, c.after)).toThrow();
    });
  }
});

describe("cross-platform JSON vectors: schema-validation", () => {
  interface SvVectors {
    schemas: Array<{ id: string; schema: unknown; expectOk: boolean; expectCodes?: string[] }>;
    wakeRules: Array<{
      id: string;
      schema: SharedSchema;
      wake: unknown;
      expectOk: boolean;
      expectCodes?: string[];
    }>;
    upgrades: Array<{
      id: string;
      prev: SharedSchema;
      next: SharedSchema;
      expectOk: boolean;
      expectCodes?: string[];
    }>;
    irreversible: Array<{
      id: string;
      spec: StageStateSpec;
      from: string;
      to: string;
      expected: boolean;
    }>;
  }
  const vec = loadVector<SvVectors>("schema-validation.vectors.json");

  for (const c of vec.schemas) {
    it(c.id, () => {
      const res = validateSharedSchema(c.schema);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }

  for (const c of vec.wakeRules) {
    it(c.id, () => {
      const res = validateWakeRules(c.schema, c.wake);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }

  for (const c of vec.upgrades) {
    it(c.id, () => {
      const res = validateSchemaUpgrade(c.prev, c.next);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }

  for (const c of vec.irreversible) {
    it(c.id, () => {
      expect(isTransitionIrreversible(c.spec, c.from, c.to)).toBe(c.expected);
    });
  }
});

describe("cross-platform JSON vectors: reducer-ops", () => {
  interface ReducerVectors {
    scenarios: Array<{
      id: string;
      schema: SharedSchema;
      initialSnapshot?: SharedSnapshot;
      wakeRules?: WakeRule[];
      steps: Array<{
        name: string;
        request: SharedOpRequest;
        ctx: Omit<SharedOpContext, "seenOpIds" | "wakeRules">;
        expectOk: boolean;
        expectSeq?: number;
        expectCode?: string;
        expectIdempotent?: boolean;
        expectState?: unknown;
        expectConflict?: unknown;
        expectEventActorId?: string | null;
        expectListOrder?: string[];
        expectOrderKeys?: string[];
        expectNewlyLocked?: string[];
        expectDestroyAnonKeys?: string[];
        expectTriggeredWakeCount?: number;
      }>;
      expectFinalSnapshot?: SharedSnapshot;
    }>;
    snapshotTooLarge: {
      id: string;
      schema: SharedSchema;
      itemChar: string;
      itemCharCount: number;
      expectRejectOnAppendNumber: number;
      expectCode: string;
    };
  }
  const vec = loadVector<ReducerVectors>("reducer-ops.vectors.json");

  for (const scenario of vec.scenarios) {
    it(scenario.id, () => {
      expect(validateSharedSchema(scenario.schema).ok).toBe(true);
      if (scenario.wakeRules) {
        expect(validateWakeRules(scenario.schema, scenario.wakeRules).ok).toBe(true);
      }
      let snapshot = scenario.initialSnapshot ?? createInitialSnapshot(scenario.schema);
      const seenOpIds = new Set<string>();

      for (const step of scenario.steps) {
        const res = applySharedOp(scenario.schema, snapshot, step.request, {
          ...step.ctx,
          seenOpIds,
          wakeRules: scenario.wakeRules,
        });

        expect(res.ok, `step failed: ${step.name}`).toBe(step.expectOk);
        if (res.ok) {
          snapshot = res.snapshot;
          if (!res.idempotent) seenOpIds.add(step.request.opId);
          if (step.expectSeq !== undefined) expect(res.seq).toBe(step.expectSeq);
          if (step.expectIdempotent !== undefined) expect(res.idempotent).toBe(step.expectIdempotent);
          if (step.expectState !== undefined) {
            expect(snapshot.states[step.request.state]).toEqual(step.expectState);
          }
          if (step.expectEventActorId !== undefined) {
            expect(res.event?.actorId).toBe(step.expectEventActorId);
          }
          if (step.expectListOrder !== undefined) {
            const list = snapshot.states[step.request.state] as StoredListState;
            expect(list.items.map((it) => it.id)).toEqual(step.expectListOrder);
          }
          if (step.expectOrderKeys !== undefined) {
            const list = snapshot.states[step.request.state] as StoredListState;
            expect(list.items.map((it) => it.orderKey)).toEqual(step.expectOrderKeys);
          }
          if (step.expectNewlyLocked !== undefined) {
            expect(res.newlyLockedStates).toEqual(step.expectNewlyLocked);
          }
          if (step.expectDestroyAnonKeys !== undefined) {
            expect(res.destroyAnonymousKeysFor).toEqual(step.expectDestroyAnonKeys);
          }
          if (step.expectTriggeredWakeCount !== undefined) {
            expect(res.triggeredWakes.length).toBe(step.expectTriggeredWakeCount);
          }
        } else {
          if (step.expectCode !== undefined) expect(res.code).toBe(step.expectCode);
          if (step.expectConflict !== undefined) expect(res.conflict).toEqual(step.expectConflict);
        }
      }

      if (scenario.expectFinalSnapshot !== undefined) {
        expect(snapshot).toEqual(scenario.expectFinalSnapshot);
      }
    });
  }

  it(vec.snapshotTooLarge.id, () => {
    const cfg = vec.snapshotTooLarge;
    let snap = createInitialSnapshot(cfg.schema);
    const text = cfg.itemChar.repeat(cfg.itemCharCount);
    for (let n = 1; n <= cfg.expectRejectOnAppendNumber; n++) {
      const res = applySharedOp(
        cfg.schema,
        snap,
        { messageId: "m_big", state: "items", op: { type: "append", item: { text } }, opId: `big_${n}` },
        { actorId: "u1", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: n, generatedItemId: `b_${n}` },
      );
      if (n < cfg.expectRejectOnAppendNumber) {
        expect(res.ok, `append ${n} should fit under 64 KiB`).toBe(true);
        if (res.ok) snap = res.snapshot;
      } else {
        expect(res.ok, `append ${n} should exceed 64 KiB`).toBe(false);
        if (!res.ok) expect(res.code).toBe(cfg.expectCode);
      }
    }
  });
});

describe("cross-platform JSON vectors: visibility-and-fallback", () => {
  interface VisVectors {
    schema: SharedSchema;
    expectPersonalized: boolean;
    openSnapshot: SharedSnapshot;
    closedSnapshot: SharedSnapshot;
    cases: Array<{
      id: string;
      snapshotKey: "openSnapshot" | "closedSnapshot";
      viewer: ViewerContext;
      expect: Record<
        string,
        {
          mine: unknown;
          total: number;
          counts?: Record<string, number>;
          hasCounts?: boolean;
          hasEntries?: boolean;
          entryCount?: number;
          entriesHaveUserId?: boolean;
          exactEntries?: unknown[];
        }
      >;
      expectFallback?: string;
    }>;
    eventProjection: Array<{
      id: string;
      snapshotKey: "openSnapshot" | "closedSnapshot";
      event: SharedOpLogEntry;
      eventActorKey?: string;
      viewer: ViewerContext;
      expect: unknown;
    }>;
    truncation: Array<{
      id: string;
      input: string;
      maxCodePoints: number;
      expected: string;
    }>;
    canonicalJson: Array<{
      id: string;
      input: unknown;
      expectedJson: string;
      expectedUtf8Bytes: number;
    }>;
    agentFormatting: {
      id: string;
      snapshotKey: "openSnapshot" | "closedSnapshot";
      messageId: string;
      viewer: ViewerContext;
      expectLineCount: number;
      expectHeader: string;
      expectPayloadKind: string;
      expectEscapedSubstring: string;
    };
  }
  const vec = loadVector<VisVectors>("visibility-and-fallback.vectors.json");

  it("hasPersonalizedVisibility matches vector", () => {
    expect(hasPersonalizedVisibility(vec.schema)).toBe(vec.expectPersonalized);
  });

  for (const c of vec.cases) {
    it(c.id, () => {
      const snap = vec[c.snapshotKey];
      const projected = projectSnapshotForViewer(vec.schema, snap, c.viewer);

      for (const [stateName, exp] of Object.entries(c.expect)) {
        const actual = projected.states[stateName] as ViewerPerUserState;
        expect(actual.mine).toBe(exp.mine);
        expect(actual.total).toBe(exp.total);
        if (exp.counts !== undefined) expect(actual.counts).toEqual(exp.counts);
        if (exp.hasCounts === false) expect(actual.counts).toBeUndefined();
        if (exp.hasEntries === false) expect(actual.entries).toBeUndefined();
        if (exp.hasEntries === true) {
          expect(actual.entries).toBeDefined();
          if (exp.entryCount !== undefined) expect(actual.entries?.length).toBe(exp.entryCount);
          if (exp.entriesHaveUserId === true) {
            expect(actual.entries?.every((e) => typeof e.userId === "string")).toBe(true);
          }
          if (exp.exactEntries !== undefined) {
            expect(actual.entries).toEqual(exp.exactEntries);
          }
        }
      }

      if (c.expectFallback !== undefined) {
        expect(renderPlainTextFallback(vec.schema, projected)).toBe(c.expectFallback);
      }

      // Agent output MUST always stay a 2-line envelope (header + single-line JSON),
      // even when user fields contain newlines and fake delimiter strings.
      const agentOut = formatSharedStateForAgent(vec.schema, projected, { messageId: "m_vis" });
      const lines = agentOut.split("\n");
      expect(lines.length).toBe(2);
      const parsed = JSON.parse(lines[1]!) as { kind: string; snapshot: ViewerSnapshot };
      expect(parsed.kind).toBe("sprout_shared_state_untrusted_data");
      expect(parsed.snapshot).toEqual(projected);
    });
  }

  for (const ev of vec.eventProjection) {
    it(ev.id, () => {
      const snap = vec[ev.snapshotKey];
      const out = projectEventForViewer(vec.schema, snap, ev.event, ev.viewer, ev.eventActorKey);
      expect(out).toEqual(ev.expect);
    });
  }

  for (const tr of vec.truncation) {
    it(tr.id, () => {
      expect(truncateByCodePoints(tr.input, tr.maxCodePoints)).toBe(tr.expected);
    });
  }

  for (const cj of vec.canonicalJson) {
    it(cj.id, () => {
      const encoded = canonicalJsonStringify(cj.input);
      expect(encoded).toBe(cj.expectedJson);
      expect(utf8ByteLength(encoded)).toBe(cj.expectedUtf8Bytes);
    });
  }

  it(vec.agentFormatting.id, () => {
    const af = vec.agentFormatting;
    const projected = projectSnapshotForViewer(vec.schema, vec[af.snapshotKey], af.viewer);
    const out = formatSharedStateForAgent(vec.schema, projected, { messageId: af.messageId });
    const lines = out.split("\n");
    expect(lines.length).toBe(af.expectLineCount);
    expect(lines[0]).toBe(af.expectHeader);
    expect(lines[1]).toContain(af.expectEscapedSubstring);
    const parsed = JSON.parse(lines[1]!) as { kind: string; snapshot: ViewerSnapshot };
    expect(parsed.kind).toBe(af.expectPayloadKind);
    expect(parsed.snapshot).toEqual(projected);
  });
});

describe("cross-platform JSON vectors: optimistic", () => {
  interface OptVectors {
    schema: SharedSchema;
    cases: Array<{
      id: string;
      viewerId: string;
      confirmed: ViewerSnapshot;
      pendingOps: LocalPendingOp[];
      expectCounterValue?: number;
      expectVoteMine?: unknown;
      expectVoteCounts?: Record<string, number>;
      expectListOrder?: string[];
      expectOrderKeys?: string[];
      expectStageCurrent?: string;
      expectPendingStageCount?: number;
      expectRejected?: Array<{ opId: string; state: string; code: string }>;
      expectPendingNodeIds?: string[];
    }>;
  }
  const vec = loadVector<OptVectors>("optimistic.vectors.json");

  for (const c of vec.cases) {
    it(c.id, () => {
      const proj = projectOptimisticSnapshot(vec.schema, c.confirmed, c.pendingOps, c.viewerId);
      if (c.expectCounterValue !== undefined) {
        expect((proj.snapshot.states.spots as ViewerCounterState).value).toBe(c.expectCounterValue);
      }
      if (c.expectVoteMine !== undefined) {
        expect((proj.snapshot.states.vote as ViewerPerUserState).mine).toBe(c.expectVoteMine);
      }
      if (c.expectVoteCounts !== undefined) {
        expect((proj.snapshot.states.vote as ViewerPerUserState).counts).toEqual(c.expectVoteCounts);
      }
      if (c.expectListOrder !== undefined) {
        expect((proj.snapshot.states.items as ViewerListState).items.map((it) => it.id)).toEqual(
          c.expectListOrder,
        );
      }
      if (c.expectOrderKeys !== undefined) {
        expect(
          (proj.snapshot.states.items as ViewerListState).items.map((it) => it.orderKey),
        ).toEqual(c.expectOrderKeys);
      }
      if (c.expectStageCurrent !== undefined) {
        expect((proj.snapshot.states.phase as ViewerStageState).current).toBe(c.expectStageCurrent);
      }
      if (c.expectPendingStageCount !== undefined) {
        expect(proj.pendingStageOps.length).toBe(c.expectPendingStageCount);
      }
      if (c.expectRejected !== undefined) {
        expect(
          proj.rejectedLocalOps.map((r) => ({ opId: r.opId, state: r.state, code: r.code })),
        ).toEqual(c.expectRejected);
      }
      if (c.expectPendingNodeIds !== undefined) {
        expect(proj.pendingNodeIds).toEqual(c.expectPendingNodeIds);
      }
    });
  }
});

describe("cross-platform JSON vectors: vnode", () => {
  interface VNodeVectors {
    cases: Array<{
      id: string;
      allowedComponents?: string[];
      tree: unknown;
      expectOk: boolean;
      expectCodes?: string[];
    }>;
  }
  const vec = loadVector<VNodeVectors>("vnode.vectors.json");

  for (const c of vec.cases) {
    it(c.id, () => {
      const res = validateVNodeTree(c.tree, {
        ...(c.allowedComponents ? { allowedComponents: new Set(c.allowedComponents) } : {}),
      });
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }
});
