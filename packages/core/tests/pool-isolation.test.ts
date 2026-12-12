import { beforeAll, describe, expect, it } from "vitest";
import type { ActorIdentity, SharedOpRequest } from "@sprout-build/protocol";
import { SandboxPool, SproutRuntime, initEngine } from "../src/index";
import { AUTHOR_ACTOR as AUTHOR, HARDENING_COMPONENTS as CATALOG, textContent as textOf } from "./helpers";

const MEMBER_B: ActorIdentity = {
  actorId: "user_bob",
  displayName: "Bob",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

describe("@sprout-build/core security: sandbox pool key isolation, host-owned attribution & dispose non-reuse", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("allocates strictly distinct pooled QuickJS sandboxes even when two runtimes share the exact same scopeId", () => {
    const pool = new SandboxPool({ maxActive: 8 });
    const rtA = new SproutRuntime({
      messageId: "msg_card_a",
      scopeId: "sc_",
      components: CATALOG,
      actor: AUTHOR,
      pool,
    });
    const rtB = new SproutRuntime({
      messageId: "msg_card_b",
      scopeId: "sc_",
      components: CATALOG,
      actor: MEMBER_B,
      pool,
    });

    try {
      const resA = rtA.updateSource(`
        export default function CardA() {
          const [n, setN] = useState(0);
          try { globalThis.__crossCardSecret = "from_A"; } catch {}
          return (
            <div>
              <span data-id="a">A:{n}:{typeof globalThis.__crossCardSecret === "string" ? globalThis.__crossCardSecret : "none"}</span>
              <button onClick={() => setN((v) => v + 1)}>incA</button>
            </div>
          );
        }
      `);
      expect(resA.error).toBeUndefined();
      expect(pool.stats().active).toBe(1);

      const resB = rtB.updateSource(`
        export default function CardB() {
          const [n, setN] = useState(0);
          const leaked = typeof globalThis.__crossCardSecret === "string" ? globalThis.__crossCardSecret : "isolated";
          try { globalThis.__crossCardSecret = "from_B"; } catch {}
          return (
            <div>
              <span data-id="b">B:{n}:{leaked}</span>
              <button onClick={() => setN((v) => v + 10)}>incB</button>
            </div>
          );
        }
      `);
      expect(resB.error).toBeUndefined();
      expect(pool.stats().active).toBe(2);
      expect(textOf(resB.frame!.root[0]!)).toContain("B:0:isolated");

      // Clicking Card B must not mutate or evict Card A's live sandbox state.
      const btnB = resB.frame!.root[0];
      const btnBId =
        typeof btnB === "object" && btnB && btnB.children
          ? (btnB.children[1] as { events?: Record<string, string> }).events?.click
          : undefined;
      expect(btnBId).toBeDefined();
      const dispB = rtB.dispatch(btnBId!, [{ $event: { isTrusted: true, type: "click" } }]);
      expect(dispB.error).toBeUndefined();
      expect(textOf(dispB.frame!.root[0]!)).toContain("B:10:from_B");
      expect(textOf(dispB.frame!.root[0]!)).not.toContain("from_A");

      const btnA = resA.frame!.root[0];
      const btnAId =
        typeof btnA === "object" && btnA && btnA.children
          ? (btnA.children[1] as { events?: Record<string, string> }).events?.click
          : undefined;
      expect(btnAId).toBeDefined();
      const dispA = rtA.dispatch(btnAId!, [{ $event: { isTrusted: true, type: "click" } }]);
      expect(dispA.error).toBeUndefined();
      expect(textOf(dispA.frame!.root[0]!)).toContain("A:1:");
      expect(textOf(dispA.frame!.root[0]!)).not.toContain("from_B");
    } finally {
      rtA.dispose();
      rtB.dispose();
    }
    expect(pool.stats().active).toBe(0);
  });

  it("attributes shared-state ops strictly to the host-mounted runtime messageId and actor even when scopeId collides", () => {
    const pool = new SandboxPool({ maxActive: 8 });
    const opsA: SharedOpRequest[] = [];
    const opsB: SharedOpRequest[] = [];

    const sharedCardSrc = (tag: string) => `
      export const shared = {
        choice: { kind: "perUser", value: "string<=32", aggregate: "count", write: "channelMembers" },
      };
      export default function Vote() {
        const vote = useShared("choice");
        return (
          <div id="spv2_1_spoof_${tag}">
            <button onClick={() => vote.set("opt_${tag}")}>vote_${tag}</button>
          </div>
        );
      }
    `;

    const rtA = new SproutRuntime({
      messageId: "msg_victim",
      scopeId: "spv2_1_",
      components: CATALOG,
      actor: AUTHOR,
      pool,
      callbacks: { onSharedOp: (op) => opsA.push(op) },
    });
    const rtB = new SproutRuntime({
      messageId: "msg_attacker",
      scopeId: "spv2_1_",
      components: CATALOG,
      actor: MEMBER_B,
      pool,
      callbacks: { onSharedOp: (op) => opsB.push(op) },
    });

    try {
      const fA = rtA.updateSource(sharedCardSrc("A"));
      const fB = rtB.updateSource(sharedCardSrc("B"));
      expect(fA.error).toBeUndefined();
      expect(fB.error).toBeUndefined();
      expect(pool.stats().active).toBe(2);

      const rootB = fB.frame!.root[0];
      const btnBHandler =
        typeof rootB === "object" && rootB && rootB.children
          ? (rootB.children[0] as { events?: Record<string, string> }).events?.click
          : undefined;
      expect(btnBHandler).toBeDefined();

      const disp = rtB.dispatch(btnBHandler!, [{ $event: { isTrusted: true, type: "click" } }]);
      expect(disp.error).toBeUndefined();
      expect(opsA).toHaveLength(0);
      expect(opsB).toHaveLength(1);
      expect(opsB[0]!.messageId).toBe("msg_attacker");
      expect(opsB[0]!.op).toEqual({ type: "set", value: "opt_B" });
      expect(rtA.getSemanticView({ mode: "passive_context" }).states.choice).toEqual({
        kind: "perUser",
        counts: {},
        total: 0,
      });
    } finally {
      rtA.dispose();
      rtB.dispose();
    }
  });

  it("destroys a disposed runtime's QuickJS sandbox on unmount and never recycles it for a subsequent mount", () => {
    const pool = new SandboxPool({ maxActive: 1 });
    const rt1 = new SproutRuntime({
      messageId: "msg_reused_id",
      scopeId: "sc_",
      components: CATALOG,
      actor: AUTHOR,
      pool,
    });

    const res1 = rt1.updateSource(`
      let moduleCounter = 0;
      export default function FirstMount() {
        moduleCounter += 1;
        try { globalThis.__disposedLeak = "leaked_from_rt1"; } catch {}
        return <div>first:{moduleCounter}</div>;
      }
    `);
    expect(res1.error).toBeUndefined();
    expect(pool.stats().active).toBe(1);
    const firstPoolIds = [...pool.stats().activeIds];

    rt1.dispose();
    expect(pool.stats().active).toBe(0);

    const rt2 = new SproutRuntime({
      messageId: "msg_reused_id",
      scopeId: "sc_",
      components: CATALOG,
      actor: AUTHOR,
      pool,
    });
    try {
      const res2 = rt2.updateSource(`
        export default function SecondMount() {
          const saw = typeof globalThis.__disposedLeak === "string" ? globalThis.__disposedLeak : "clean";
          return <div>second:{saw}</div>;
        }
      `);
      expect(res2.error).toBeUndefined();
      expect(textOf(res2.frame!.root[0]!)).toBe("second:clean");
      expect(pool.stats().active).toBe(1);
      expect(pool.stats().rehydrations).toBe(0);
      expect(pool.stats().activeIds).not.toEqual(firstPoolIds);
    } finally {
      rt2.dispose();
    }
    expect(pool.stats().active).toBe(0);
  });
});
