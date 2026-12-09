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
  ActorIdentity,
  LocalPendingOp,
  SharedOpContext,
  SharedOpLogEntry,
  SharedOpRequest,
  SharedSchema,
  SharedSnapshot,
  StageStateSpec,
  StoredListState,
  ComponentRegistryPolicy,
  ViewerContext,
  ViewerSnapshot,
  WakeRule,
} from "../src/index.js";

const vectorsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");

function loadVector<T>(filename: string): T {
  return JSON.parse(readFileSync(join(vectorsDir, filename), "utf8")) as T;
}

/**
 * Fails immediately if a JSON vector object contains any unrecognized key,
 * preventing typos in expectation keys from being silently ignored.
 */
function assertOnlyKnownKeys(obj: object, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(obj).filter((k) => !allowedSet.has(k));
  expect(unknown, `${label} contains unknown vector keys: ${unknown.join(", ")}`).toEqual([]);
}

/**
 * Splits a string using the exact Unicode line-boundary set of Python `str.splitlines()`
 * (`\n`, `\r`, `\r\n`, `\v`, `\f`, `\x1c`, `\x1d`, `\x1e`, `\x85`, `\u2028`, `\u2029`).
 */
function unicodeSplitLines(str: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    const isBreak =
      c === 0x0a ||
      c === 0x0b ||
      c === 0x0c ||
      c === 0x0d ||
      c === 0x1c ||
      c === 0x1d ||
      c === 0x1e ||
      c === 0x85 ||
      c === 0x2028 ||
      c === 0x2029;
    if (isBreak) {
      lines.push(str.slice(start, i));
      if (c === 0x0d && i + 1 < str.length && str.charCodeAt(i + 1) === 0x0a) {
        i++;
      }
      start = i + 1;
    }
  }
  lines.push(str.slice(start));
  return lines;
}

describe("cross-platform JSON vectors: fractional-index", () => {
  interface FiVectors {
    protocolVersion: number;
    suite: string;
    alphabet: string;
    generate: Array<{ id: string; before: string | null; after: string | null; expected: string }>;
    invalid: Array<{ id: string; before: string | null; after: string | null }>;
  }
  const vec = loadVector<FiVectors>("fractional-index.vectors.json");

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(
      vec,
      ["protocolVersion", "suite", "alphabet", "generate", "invalid"],
      "fractional-index",
    );
    expect(vec.alphabet).toBe("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");
  });

  for (const c of vec.generate) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "before", "after", "expected"], c.id);
      const actual = generateOrderKey(c.before, c.after);
      expect(actual).toBe(c.expected);
      expect(validateOrderKey(actual)).toBe(true);
      if (c.before !== null) expect(c.before < actual).toBe(true);
      if (c.after !== null) expect(actual < c.after).toBe(true);
    });
  }

  for (const c of vec.invalid) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "before", "after"], c.id);
      expect(() => generateOrderKey(c.before, c.after)).toThrow();
    });
  }
});

describe("cross-platform JSON vectors: schema-validation", () => {
  interface SvVectors {
    protocolVersion: number;
    suite: string;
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
      prev: unknown;
      next: unknown;
      prevWake?: unknown;
      nextWake?: unknown;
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

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(
      vec,
      ["protocolVersion", "suite", "schemas", "wakeRules", "upgrades", "irreversible"],
      "schema-validation",
    );
  });

  for (const c of vec.schemas) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "schema", "expectOk", "expectCodes"], c.id);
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
      assertOnlyKnownKeys(c, ["id", "schema", "wake", "expectOk", "expectCodes"], c.id);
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
      assertOnlyKnownKeys(
        c,
        ["id", "prev", "next", "prevWake", "nextWake", "expectOk", "expectCodes"],
        c.id,
      );
      const res = validateSchemaUpgrade(c.prev, c.next, c.prevWake, c.nextWake);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }

  for (const c of vec.irreversible) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "spec", "from", "to", "expected"], c.id);
      expect(isTransitionIrreversible(c.spec, c.from, c.to)).toBe(c.expected);
    });
  }
});

describe("cross-platform JSON vectors: reducer-ops", () => {
  interface ReducerVectors {
    protocolVersion: number;
    suite: string;
    scenarios: Array<{
      id: string;
      schema: SharedSchema;
      initialSnapshot?: SharedSnapshot;
      wakeRules?: WakeRule[];
      steps: Array<{
        name: string;
        request: unknown;
        ctx: Omit<SharedOpContext, "seenOpIds" | "wakeRules">;
        expectOk: boolean;
        expectSeq?: number;
        expectCode?: string;
        expectIdempotent?: boolean;
        expectRebalanced?: boolean;
        expectState?: unknown;
        expectConflict?: unknown;
        expectEventActorId?: string | null;
        expectListOrder?: string[];
        expectOrderKeys?: string[];
        expectNewlyLocked?: string[];
        expectDestroyAnonKeys?: string[];
        expectTriggeredWakeCount?: number;
      }>;
      expectFinalSnapshot: SharedSnapshot;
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

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(
      vec,
      ["protocolVersion", "suite", "scenarios", "snapshotTooLarge"],
      "reducer-ops",
    );
  });

  for (const scenario of vec.scenarios) {
    it(scenario.id, () => {
      assertOnlyKnownKeys(
        scenario,
        ["id", "schema", "initialSnapshot", "wakeRules", "steps", "expectFinalSnapshot"],
        scenario.id,
      );
      expect(scenario.expectFinalSnapshot, `${scenario.id} must specify expectFinalSnapshot`).toBeDefined();
      expect(validateSharedSchema(scenario.schema).ok).toBe(true);
      if (scenario.wakeRules) {
        expect(validateWakeRules(scenario.schema, scenario.wakeRules).ok).toBe(true);
      }
      let snapshot = scenario.initialSnapshot ?? createInitialSnapshot(scenario.schema);
      const seenOpIds = new Set<string>();

      for (const step of scenario.steps) {
        assertOnlyKnownKeys(
          step,
          [
            "name",
            "request",
            "ctx",
            "expectOk",
            "expectSeq",
            "expectCode",
            "expectIdempotent",
            "expectRebalanced",
            "expectState",
            "expectConflict",
            "expectEventActorId",
            "expectListOrder",
            "expectOrderKeys",
            "expectNewlyLocked",
            "expectDestroyAnonKeys",
            "expectTriggeredWakeCount",
          ],
          `${scenario.id}/${step.name}`,
        );
        const res = applySharedOp(scenario.schema, snapshot, step.request as SharedOpRequest, {
          ...step.ctx,
          seenOpIds,
          wakeRules: scenario.wakeRules,
        });

        expect(res.ok, `step failed: ${step.name}`).toBe(step.expectOk);
        if (res.ok) {
          const req = step.request as SharedOpRequest;
          snapshot = res.snapshot;
          if (!res.idempotent) seenOpIds.add(req.opId);
          if (step.expectSeq !== undefined) expect(res.seq).toBe(step.expectSeq);
          if (step.expectIdempotent !== undefined) expect(res.idempotent).toBe(step.expectIdempotent);
          if (step.expectRebalanced !== undefined) {
            expect(Boolean(res.rebalanced)).toBe(step.expectRebalanced);
            expect(Boolean(res.event?.rebalanced)).toBe(step.expectRebalanced);
          }
          if (step.expectState !== undefined) {
            expect(snapshot.states[req.state]).toEqual(step.expectState);
          }
          if (step.expectEventActorId !== undefined) {
            expect(res.event?.actorId).toBe(step.expectEventActorId);
          }
          if (step.expectListOrder !== undefined) {
            const list = snapshot.states[req.state] as StoredListState;
            expect(list.items.map((it) => it.id)).toEqual(step.expectListOrder);
          }
          if (step.expectOrderKeys !== undefined) {
            const list = snapshot.states[req.state] as StoredListState;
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

      // Every reducer scenario MUST assert exact full final snapshot equality.
      expect(snapshot).toEqual(scenario.expectFinalSnapshot);
    });
  }

  it(vec.snapshotTooLarge.id, () => {
    const cfg = vec.snapshotTooLarge;
    assertOnlyKnownKeys(
      cfg,
      ["id", "schema", "itemChar", "itemCharCount", "expectRejectOnAppendNumber", "expectCode"],
      cfg.id,
    );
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
    protocolVersion: number;
    suite: string;
    schema: SharedSchema;
    expectPersonalized: boolean;
    openSnapshot: SharedSnapshot;
    closedSnapshot: SharedSnapshot;
    cases: Array<{
      id: string;
      snapshotKey: "openSnapshot" | "closedSnapshot";
      viewer: ViewerContext;
      expectSnapshot: ViewerSnapshot;
      expectFallback: string;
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

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(
      vec,
      [
        "protocolVersion",
        "suite",
        "schema",
        "expectPersonalized",
        "openSnapshot",
        "closedSnapshot",
        "cases",
        "eventProjection",
        "truncation",
        "canonicalJson",
        "agentFormatting",
      ],
      "visibility-and-fallback",
    );
  });

  it("hasPersonalizedVisibility matches vector", () => {
    expect(hasPersonalizedVisibility(vec.schema)).toBe(vec.expectPersonalized);
  });

  for (const c of vec.cases) {
    it(c.id, () => {
      assertOnlyKnownKeys(
        c,
        ["id", "snapshotKey", "viewer", "expectSnapshot", "expectFallback"],
        c.id,
      );
      const snap = vec[c.snapshotKey];
      const projected = projectSnapshotForViewer(vec.schema, snap, c.viewer);

      // Every visibility case MUST assert exact full ViewerSnapshot equality.
      expect(projected).toEqual(c.expectSnapshot);
      expect(renderPlainTextFallback(vec.schema, projected)).toBe(c.expectFallback);

      // Agent output MUST stay strictly 2 lines even under full Unicode splitlines().
      const agentOut = formatSharedStateForAgent(vec.schema, projected, { messageId: "m_vis" });
      const lines = unicodeSplitLines(agentOut);
      expect(lines.length).toBe(2);
      const parsed = JSON.parse(lines[1]!) as { kind: string; snapshot: ViewerSnapshot };
      expect(parsed.kind).toBe("sprout_shared_state_untrusted_data");
      expect(parsed.snapshot).toEqual(projected);
    });
  }

  for (const ev of vec.eventProjection) {
    it(ev.id, () => {
      assertOnlyKnownKeys(
        ev,
        ["id", "snapshotKey", "event", "eventActorKey", "viewer", "expect"],
        ev.id,
      );
      const snap = vec[ev.snapshotKey];
      const out = projectEventForViewer(vec.schema, snap, ev.event, ev.viewer, ev.eventActorKey);
      expect(out).toEqual(ev.expect);
    });
  }

  for (const tr of vec.truncation) {
    it(tr.id, () => {
      assertOnlyKnownKeys(tr, ["id", "input", "maxCodePoints", "expected"], tr.id);
      expect(truncateByCodePoints(tr.input, tr.maxCodePoints)).toBe(tr.expected);
    });
  }

  for (const cj of vec.canonicalJson) {
    it(cj.id, () => {
      assertOnlyKnownKeys(cj, ["id", "input", "expectedJson", "expectedUtf8Bytes"], cj.id);
      const encoded = canonicalJsonStringify(cj.input);
      expect(encoded).toBe(cj.expectedJson);
      expect(utf8ByteLength(encoded)).toBe(cj.expectedUtf8Bytes);
      expect(unicodeSplitLines(encoded).length).toBe(1);
    });
  }

  it(vec.agentFormatting.id, () => {
    const af = vec.agentFormatting;
    assertOnlyKnownKeys(
      af,
      [
        "id",
        "snapshotKey",
        "messageId",
        "viewer",
        "expectLineCount",
        "expectHeader",
        "expectPayloadKind",
        "expectEscapedSubstring",
      ],
      af.id,
    );
    const projected = projectSnapshotForViewer(vec.schema, vec[af.snapshotKey], af.viewer);
    const out = formatSharedStateForAgent(vec.schema, projected, { messageId: af.messageId });
    const lines = unicodeSplitLines(out);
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
    protocolVersion: number;
    suite: string;
    schema: SharedSchema;
    cases: Array<{
      id: string;
      actor: ActorIdentity;
      confirmed: ViewerSnapshot;
      pendingOps: unknown[];
      expectProjection: {
        snapshot: ViewerSnapshot;
        pendingStates: string[];
        pendingNodeIds: string[];
        pendingStageOpIds: string[];
        pendingRedactedOpIds: string[];
        rejectedLocalOps: Array<{ opId: string; state: string; code: string }>;
      };
    }>;
  }
  const vec = loadVector<OptVectors>("optimistic.vectors.json");

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(vec, ["protocolVersion", "suite", "schema", "cases"], "optimistic");
  });

  for (const c of vec.cases) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "actor", "confirmed", "pendingOps", "expectProjection"], c.id);
      assertOnlyKnownKeys(
        c.expectProjection,
        [
          "snapshot",
          "pendingStates",
          "pendingNodeIds",
          "pendingStageOpIds",
          "pendingRedactedOpIds",
          "rejectedLocalOps",
        ],
        `${c.id}.expectProjection`,
      );
      const proj = projectOptimisticSnapshot(
        vec.schema,
        c.confirmed,
        c.pendingOps as LocalPendingOp[],
        c.actor,
      );
      expect({
        snapshot: proj.snapshot,
        pendingStates: proj.pendingStates,
        pendingNodeIds: proj.pendingNodeIds,
        pendingStageOpIds: proj.pendingStageOps.map((p) => p.opId),
        pendingRedactedOpIds: proj.pendingRedactedOps.map((p) => p.opId),
        rejectedLocalOps: proj.rejectedLocalOps.map((r) => ({
          opId: r.opId,
          state: r.state,
          code: r.code,
        })),
      }).toEqual(c.expectProjection);
    });
  }
});

describe("cross-platform JSON vectors: vnode", () => {
  interface VNodeVectors {
    protocolVersion: number;
    suite: string;
    defaultComponents: ComponentRegistryPolicy;
    cases: Array<{
      id: string;
      components?: ComponentRegistryPolicy | null;
      tree: unknown;
      expectOk: boolean;
      expectCodes?: string[];
    }>;
  }
  const vec = loadVector<VNodeVectors>("vnode.vectors.json");

  it("vector root contains only known keys", () => {
    assertOnlyKnownKeys(
      vec,
      ["protocolVersion", "suite", "defaultComponents", "cases"],
      "vnode",
    );
  });

  for (const c of vec.cases) {
    it(c.id, () => {
      assertOnlyKnownKeys(c, ["id", "components", "tree", "expectOk", "expectCodes"], c.id);
      const components = Object.hasOwn(c, "components")
        ? (c.components as unknown as ComponentRegistryPolicy)
        : vec.defaultComponents;
      const res = validateVNodeTree(c.tree, components);
      expect(res.ok).toBe(c.expectOk);
      if (!res.ok && c.expectCodes) {
        const codes = res.diagnostics.map((d) => d.code);
        for (const expected of c.expectCodes) expect(codes).toContain(expected);
      }
    });
  }
});
