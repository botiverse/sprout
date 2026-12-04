import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applySharedOp,
  createInitialSnapshot,
  generateOrderKey,
  hasPersonalizedVisibility,
  isTransitionIrreversible,
  projectSnapshotForViewer,
  renderPlainTextFallback,
  validateOrderKey,
  validateSchemaUpgrade,
  validateSharedSchema,
} from "../src/index.js";
import type {
  SharedOpContext,
  SharedOpRequest,
  SharedSchema,
  SharedSnapshot,
  StageStateSpec,
  StoredListState,
  ViewerContext,
  ViewerPerUserState,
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
        for (const expected of c.expectCodes) {
          expect(codes).toContain(expected);
        }
      }
    });
  }

  for (const c of vec.upgrades) {
    it(c.id, () => {
      const res = validateSchemaUpgrade(c.prev, c.next);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) {
          expect(codes).toContain(expected);
        }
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
        expectNewlyLocked?: string[];
        expectDestroyAnonKeys?: string[];
        expectTriggeredWakeCount?: number;
      }>;
    }>;
  }
  const vec = loadVector<ReducerVectors>("reducer-ops.vectors.json");

  for (const scenario of vec.scenarios) {
    it(scenario.id, () => {
      expect(validateSharedSchema(scenario.schema).ok).toBe(true);
      let snapshot = createInitialSnapshot(scenario.schema);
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
    });
  }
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
        }
      >;
      expectFallback?: string;
    }>;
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
          if (exp.entriesHaveUserId === false) {
            expect(actual.entries?.every((e) => e.userId === undefined)).toBe(true);
          }
        }
      }

      if (c.expectFallback !== undefined) {
        expect(renderPlainTextFallback(vec.schema, projected)).toBe(c.expectFallback);
      }
    });
  }
});
