import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { applySharedOp, createInitialSnapshot, projectSnapshotForViewer, validateVNodeTree } from "@sprout/protocol";
import type {
  ActorIdentity,
  LocalPendingOp,
  RejectedLocalOp,
  SharedOpRequest,
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  VNodeCatalogPolicy,
  ViewerSnapshot,
} from "@sprout/protocol";
import {
  GUEST_RUNTIME_SOURCE,
  SandboxPool,
  SproutRuntime,
  formatDiagnosticsForAgent,
  initEngine,
  installGuestRuntime,
  sanitizeV2Frame,
} from "../src/index";
import type { GuestGlobal, LocalOpMeta, V2SurfaceFrame } from "../src/index";

const TEST_CATALOG: VNodeCatalogPolicy = {
  Card: { title: "string" },
  Stack: { gap: "number" },
  Row: { gap: "number" },
  Text: { tone: { enum: ["default", "muted", "danger"] } },
  Badge: { label: "string" },
  Button: {
    variant: { enum: ["primary", "secondary", "ghost"] },
    disabled: "boolean",
    href: "url",
  },
  Popover: { placement: { enum: ["top", "bottom"] } },
  TagList: { items: { arrayOf: "string" } },
};

const AUTHOR_ACTOR: ActorIdentity = {
  actorId: "u_alice",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

const MEMBER_ACTOR: ActorIdentity = {
  actorId: "u_bob",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

function findV2ByTag(nodes: readonly ProtocolVNode[], tag: string): ProtocolVElement | null {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.tag === tag) return n;
    if (n.slots) {
      for (const slotNodes of Object.values(n.slots)) {
        const hit = findV2ByTag(slotNodes, tag);
        if (hit) return hit;
      }
    }
    if (n.children) {
      const hit = findV2ByTag(n.children, tag);
      if (hit) return hit;
    }
  }
  return null;
}

function collectV2ByTag(nodes: readonly ProtocolVNode[], tag: string, out: ProtocolVElement[] = []): ProtocolVElement[] {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.tag === tag) out.push(n);
    if (n.slots) {
      for (const slotNodes of Object.values(n.slots)) collectV2ByTag(slotNodes, tag, out);
    }
    if (n.children) collectV2ByTag(n.children, tag, out);
  }
  return out;
}

function textContent(node: ProtocolVNode): string {
  if (typeof node === "string") return node;
  return (node.children ?? []).map(textContent).join("");
}

beforeAll(async () => {
  await initEngine();
});

describe("@sprout/core V2: TS guest runtime, single-source-of-truth extraction, shared state, slots, and LRU pool", () => {
  it("keeps generated GUEST_RUNTIME_SOURCE byte-for-byte in sync with src/guest/runtime.ts regardless of process.cwd() and unit-testable directly", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgRoot = join(here, "..");
    const origCwd = process.cwd();
    try {
      // Simulate running the test from repo root (or any unrelated directory)
      process.chdir(join(pkgRoot, "../.."));
      const built = await build({
        absWorkingDir: pkgRoot,
        entryPoints: ["src/guest/entry.ts"],
        bundle: true,
        format: "iife",
        target: "es2020",
        platform: "neutral",
        legalComments: "none",
        write: false,
        logLevel: "warning",
      });
      expect(GUEST_RUNTIME_SOURCE).toBe(built.outputFiles[0]!.text);
    } finally {
      process.chdir(origCwd);
    }

    // Direct TypeScript unit test of `installGuestRuntime` (no QuickJS required)
    let armed: string | null = null;
    const deniedCalls: string[] = [];
    const mockG: GuestGlobal = {
      __log: () => {},
      __now: () => 100,
      __enter: (name) => {
        if (armed === name) {
          armed = null;
          return 1;
        }
        deniedCalls.push(name);
        return 0;
      },
      __denied: (what) => deniedCalls.push(what),
      __chatDraft: () => {},
      __openLink: () => {},
      __sharedOp: () => "",
    };
    installGuestRuntime(mockG);

    // Host bridge globals must be deleted immediately off globalThis
    expect(mockG.__log).toBeUndefined();
    expect(mockG.__now).toBeUndefined();
    expect(mockG.__enter).toBeUndefined();
    expect(mockG.__sharedOp).toBeUndefined();
    expect(mockG.useSharedState).toBeUndefined();
    expect(mockG.host.chat.send).toBeUndefined();
    expect(typeof mockG.useShared).toBe("function");

    // Host-only entries refuse direct guest calls without host arming
    expect(() => mockG.__dispatch("n0:click", "[]")).toThrow(/host-only/);
    expect(deniedCalls).toContain("__dispatch");
  });

  it("enforces single-source-of-truth: runtime mutations or CommonJS exports.* overwrites NEVER override extracted declarations", () => {
    const rejected: RejectedLocalOp[] = [];
    const wireOps: SharedOpRequest[] = [];

    const runtime = new SproutRuntime({
      messageId: "msg_sot_1",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (op) => wireOps.push(op),
        onLocalOpRejected: (r) => rejected.push(r),
      },
    });

    // Author code mutates the runtime `shared` object AND overwrites `exports.shared`,
    // `exports.wake`, `exports.fallbackTemplate`, `exports.catalogVersion` directly.
    const adversarial = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 5, write: "channelMembers" },
      };
      export const wake = [{ on: "op", state: "count" }];
      export const fallbackTemplate = "Count: {{count}}";
      export const catalogVersion = "raft-ui@1";

      (shared as any).injected = { kind: "counter", min: 0, max: 999, write: "channelMembers" };
      (shared as any).count.max = 999999;
      (exports as any).shared = {
        hacked: { kind: "field", value: "string<=20", write: "channelMembers" },
      };
      (exports as any).wake = [];
      (exports as any).fallbackTemplate = "PWNED";
      (exports as any).catalogVersion = "evil@99";

      export default function App() {
        const count = useShared("count");
        let injectedErr = "";
        try {
          useShared("injected");
        } catch (e) {
          injectedErr = String(e && (e as Error).message ? (e as Error).message : e);
        }
        return (
          <Card title="SOT">
            <Text>{count.value}|{injectedErr.includes("Unknown shared state") ? "blocked" : "leaked"}</Text>
            <Button onClick={() => count.add(10)}>Overflow</Button>
            <Button onClick={() => count.add(2)}>Valid</Button>
          </Card>
        );
      }
    `;

    const res = runtime.updateSource(adversarial);
    expect(res.error).toBeUndefined();
    expect(res.frame).not.toBeNull();

    // Extracted declaration is 100% immune to executed module mutations
    expect(Object.keys(runtime.declaration.shared)).toEqual(["count"]);
    expect((runtime.declaration.shared.count as { max?: number }).max).toBe(5);
    expect(runtime.declaration.wake).toEqual([{ on: "op", state: "count" }]);
    expect(runtime.declaration.fallbackTemplate).toBe("Count: {{count}}");
    expect(runtime.declaration.catalogVersion).toBe("raft-ui@1");
    expect(res.frame!.catalogVersion).toBe("raft-ui@1");
    expect(runtime.renderPlainTextFallback()).toBe("Count: 0");

    // `useShared("injected")` inside QuickJS threw Unknown shared state
    const textEl = findV2ByTag(res.frame!.root, "Text")!;
    expect(textContent(textEl)).toBe("0|blocked");

    // Clicking Overflow (+10) must hit extracted `max: 5` (NOT mutated 999999) -> rejected locally!
    const buttons = collectV2ByTag(res.frame!.root, "Button");
    runtime.dispatch(buttons[0]!.events!.click!);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.code).toBe("over_max");
    expect(wireOps).toHaveLength(0);

    // Clicking Valid (+2) succeeds under extracted `max: 5`
    const afterValid = runtime.dispatch(buttons[1]!.events!.click!);
    expect(wireOps).toHaveLength(1);
    expect(textContent(findV2ByTag(afterValid.frame!.root, "Text")!)).toBe("2|blocked");

    // Top-level `return` in CommonJS module must not crash the loader
    const earlyReturnOk = runtime.updateSource(`
      exports.default = function Early() { return <Card title="Early"><Text>OK</Text></Card>; };
      return;
    `);
    expect(earlyReturnOk.error).toBeUndefined();
    expect(textContent(findV2ByTag(earlyReturnOk.frame!.root, "Text")!)).toBe("OK");

    const earlyReturnNoDefault = runtime.updateSource(`return;`);
    expect(earlyReturnNoDefault.error?.code).toBe("RUNTIME_ERROR");
    expect(earlyReturnNoDefault.error?.message).toContain("No root component");

    runtime.dispose();
  });

  it("surfaces DECLARATION_AFTER_HEADER in preview diagnostics for both SproutRuntime and legacy SproutSurface", () => {
    const misplaced = `
      const helper = 1;
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["a", "b"] }, write: "channelMembers" },
      };
      export default function App() {
        return <Card title="Preview"><Text>Helper {helper}</Text></Card>;
      }
    `;

    const runtime = new SproutRuntime({
      messageId: "msg_hdr_1",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const r = runtime.updateSource(misplaced);
    expect(r.error).toBeUndefined();
    expect(r.declaration.shared).toEqual({});
    expect(r.diagnostics.some((d) => d.code === "DECLARATION_AFTER_HEADER")).toBe(true);
    expect(r.frame!.diagnostics?.some((d) => d.code === "DECLARATION_AFTER_HEADER")).toBe(true);

    const formatted = formatDiagnosticsForAgent({ rendered: true, diagnostics: r.diagnostics });
    expect(formatted).toContain("Rendered, with changes:");
    expect(formatted).toContain("[DECLARATION_AFTER_HEADER]");
    expect(formatted).toContain("top of the file");
    expect(formatted).toContain("Next:");
    runtime.dispose();
  });

  it("drives all 6 shared state kinds end-to-end with optimistic projection, wire hygiene, stage non-optimism, conflicts, and 5s delayed remove", () => {
    let opCounter = 0;
    const emitted: Array<{ wire: SharedOpRequest; meta: LocalOpMeta }> = [];
    const rejected: RejectedLocalOp[] = [];
    const delayedQueued: LocalPendingOp[] = [];
    const delayedCancelled: Array<{ op: LocalPendingOp; reason: string }> = [];

    const runtime = new SproutRuntime({
      messageId: "msg_full_v2",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      now: () => 1_700_000_000_000,
      nextOpId: () => `op_${++opCounter}`,
      delayedRemoveMs: 5_000,
      callbacks: {
        onSharedOp: (wire, meta) => emitted.push({ wire, meta }),
        onLocalOpRejected: (r) => rejected.push(r),
        onDelayedRemoveQueued: (op) => delayedQueued.push(op),
        onDelayedRemoveCancelled: (op, reason) => delayedCancelled.push({ op, reason }),
      },
    });

    const source = `
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Lunch", write: "author", conflictMode: "ifSeq" },
        vote: { kind: "perUser", value: { enum: ["ramen", "sushi"] }, aggregate: "count", write: "channelMembers" },
        tags: { kind: "set", value: "string<=20", max: 3, write: "channelMembers" },
        items: { kind: "list", item: { text: "string<=80" }, max: 10, order: true, write: "channelMembers" },
        count: { kind: "counter", min: 0, max: 5, write: "channelMembers" },
        phase: {
          kind: "stage",
          stages: ["open", "closed"],
          advance: { "open->closed": "author" },
          locks: { closed: ["vote", "items"] },
          successStages: ["closed"],
        },
      };

      export default function FullCard() {
        const title = useShared("title");
        const vote = useShared("vote");
        const tags = useShared("tags");
        const items = useShared("items");
        const count = useShared("count");
        const phase = useShared("phase");

        return (
          <Card title={String(title.value ?? "")}>
            <Text>
              {String(vote.mine)}|{vote.total}|{vote.pending ? "P" : "S"}|{vote.locked ? "L" : "U"}|
              {tags.value.join(",")}|{items.value.map((it: any) => it.value.text).join(",")}|
              {count.value}|{phase.value}|{phase.pending ? "SP" : "SS"}|{String(title.lastError)}
            </Text>
            <Button onClick={() => vote.set("ramen")}>VoteRamen</Button>
            <Button onClick={() => { count.add(1); tags.add("spicy"); }}>MultiOp</Button>
            <Button onClick={() => title.set("Dinner")}>RenameTitle</Button>
            <Button onClick={() => items.append({ text: "Noodles" })}>AddItem</Button>
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>RemoveFirst</Button>
            <Button onClick={() => phase.advance("closed")}>Close</Button>
          </Card>
        );
      }
    `;

    const r0 = runtime.updateSource(source);
    expect(r0.error).toBeUndefined();
    const btns = () => collectV2ByTag(runtime.frame!.root, "Button");
    const summary = () => textContent(findV2ByTag(runtime.frame!.root, "Text")!).replace(/\s+/g, "");

    expect(summary()).toBe("null|0|S|U|||0|open|SS|null");

    // 1. perUser vote -> immediate optimistic update + local sourceNodeId + clean wire op
    const voteBtn = btns()[0]!;
    const rVote = runtime.dispatch(voteBtn.events!.click!);
    expect(summary()).toBe("ramen|1|P|U|||0|open|SS|null");
    expect(rVote.frame!.pendingStates).toContain("vote");
    expect(rVote.frame!.pendingNodeIds).toContain(voteBtn.id);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.meta.localOp.sourceNodeId).toBe(voteBtn.id);
    // Wire hygiene: `sourceNodeId`, `enqueuedAt`, `delayedRemove`, `provisionalItemId` MUST NOT be on the wire!
    expect(Object.keys(emitted[0]!.wire).sort()).toEqual(["messageId", "op", "opId", "state"]);
    expect("sourceNodeId" in emitted[0]!.wire).toBe(false);

    // 2. Multiple ops in one click handler run atomically in 1 render without QuickJS re-entrancy
    runtime.dispatch(btns()[1]!.events!.click!);
    expect(emitted).toHaveLength(3);
    expect(summary()).toBe("ramen|1|P|U|spicy||1|open|SS|null");

    // 3. Field with `conflictMode: "ifSeq"` auto-attaches `ifSeq: 0`; server conflict rolls back cleanly
    runtime.dispatch(btns()[2]!.events!.click!);
    const renameEmit = emitted[3]!;
    expect(renameEmit.wire.ifSeq).toBe(0);
    expect(findV2ByTag(runtime.frame!.root, "Card")!.props!.title).toBe("Dinner");
    runtime.rejectSharedOp(renameEmit.wire.opId, "conflict", "stale", {
      currentSeq: 2,
      currentValue: "Brunch",
      updatedBy: "u_bob",
    });
    expect(findV2ByTag(runtime.frame!.root, "Card")!.props!.title).toBe("Lunch");
    expect(summary()).toContain("|conflict");

    // 4. List append + 5s delayed remove: undo restores immediately with 0 wire ops
    runtime.dispatch(btns()[3]!.events!.click!);
    const appendOpId = emitted[4]!.wire.opId;
    const confirmedWithItem: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 5,
      lockedStates: [],
      states: {
        ...runtime.projectedSnapshot.states,
        items: {
          kind: "list",
          seq: 5,
          items: [
            { id: "item_1", value: { text: "Noodles" }, owner: "u_alice", seq: 5, updatedBy: "u_alice", orderKey: "a0" },
          ],
        },
      },
    };
    runtime.confirmSharedOp(appendOpId, confirmedWithItem);
    expect(summary()).toContain("|Noodles|");

    const wireCountBeforeRemove = emitted.length;
    runtime.dispatch(btns()[4]!.events!.click!);
    // Removed optimistically from UI, queued locally (NOT yet sent to server!)
    expect(summary()).not.toContain("Noodles");
    expect(emitted).toHaveLength(wireCountBeforeRemove);
    expect(delayedQueued).toHaveLength(1);

    // Undo within 5s restores item with 0 wire ops!
    runtime.undoDelayedRemove(delayedQueued[0]!.opId);
    expect(summary()).toContain("|Noodles|");
    expect(emitted).toHaveLength(wireCountBeforeRemove);
    expect(delayedCancelled[0]!.reason).toBe("undone");

    // Queue delayed remove again, then stage locks `items` -> auto-cancels delayed remove and restores item!
    runtime.dispatch(btns()[4]!.events!.click!);
    expect(delayedQueued).toHaveLength(2);
    expect(summary()).not.toContain("Noodles");

    // 5. Stage advance is NEVER applied optimistically, reports irreversible transition
    runtime.dispatch(btns()[5]!.events!.click!);
    const stageEmit = emitted[emitted.length - 1]!;
    expect(stageEmit.wire.state).toBe("phase");
    expect(stageEmit.meta.isIrreversibleStageTransition).toBe(true);
    // Stage value MUST remain "open" while pending!
    expect(summary()).toContain("|open|SP|");

    // Server confirms stage -> closed, locking `vote` & `items` -> delayed remove auto-cancels & restores Noodles!
    const closedSnapshot: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 6,
      lockedStates: ["vote", "items"],
      states: {
        ...confirmedWithItem.states,
        phase: { kind: "stage", current: "closed", seq: 6, updatedBy: "u_alice" },
      },
    };
    runtime.confirmSharedOp(stageEmit.wire.opId, closedSnapshot);
    expect(delayedCancelled.some((c) => c.reason === "stage_locked")).toBe(true);
    expect(runtime.flushDelayedRemove(delayedQueued[1]!.opId)).toBeNull();
    expect(summary()).toContain("|Noodles|");
    expect(summary()).toContain("|closed|SS|");

    // Subsequent vote on locked state is rejected locally with `stage_locked` (0 wire ops!)
    const beforeLockedVote = emitted.length;
    runtime.dispatch(btns()[0]!.events!.click!);
    expect(emitted).toHaveLength(beforeLockedVote);
    expect(rejected.some((r) => r.code === "stage_locked")).toBe(true);

    runtime.dispose();
  });

  it("serializes recursive named slots with live handlers, scopes SVG IDs, blocks HTML/unregistered tags, and passes protocol validateVNodeTree", () => {
    const runtime = new SproutRuntime({
      messageId: "msg_slots_1",
      scopeId: "s9_",
      catalog: TEST_CATALOG,
      actor: MEMBER_ACTOR,
      pool: null,
    });

    const src = `
      export default function SlotAndSvgCard() {
        const [clicks, setClicks] = useState(0);
        return (
          <Card title="Slots" style={{ color: "red" }} extraProp="dropped">
            <Popover
              placement="bottom"
              trigger={<Button variant="secondary" onClick={() => setClicks(clicks + 1)}>Trigger {clicks}</Button>}
              content={
                <Stack gap={8}>
                  <Text tone="muted">Inside popover</Text>
                  <Button variant="primary" onClick={() => setClicks(clicks + 10)}>SlotAction</Button>
                </Stack>
              }
            />
            <svg viewBox="0 0 24 24" width={24} height={24}>
              <defs>
                <linearGradient id="accentGrad">
                  <stop offset="0%" stopColor="var(--sprout-accent, #2563eb)" />
                </linearGradient>
              </defs>
              <circle cx={12} cy={12} r={10} fill="url(#accentGrad)" />
            </svg>
            <div className="note" style={{ display: "flex", gap: 4 }}>Allowed HTML</div>
            <iframe src="https://evil.example" />
            <dialog open>No modal</dialog>
            <input type="password" placeholder="Secret" />
            <UnknownWidget foo="bar" />
            <Button href="javascript:alert(1)">BadLink</Button>
          </Card>
        );
      }
    `;

    const res = runtime.updateSource(src);
    expect(res.error).toBeUndefined();
    const rootEl = res.frame!.root[0] as ProtocolVElement;
    expect(rootEl.tag).toBe("Card");

    // Disallowed HTML, unregistered component, undeclared style prop, and javascript: href all diagnosed & stripped
    const codes = new Set(res.diagnostics.map((d) => d.code));
    expect(codes.has("TAG_BLOCKED")).toBe(true);
    expect(codes.has("UNSUPPORTED_COMPONENT")).toBe(true);
    expect(codes.has("PROP_DROPPED")).toBe(true);
    expect(codes.has("RESOURCE_BLOCKED")).toBe(true);

    // Every surviving root node MUST strictly pass @sprout/protocol's validateVNodeTree!
    for (const node of res.frame!.root) {
      const check = validateVNodeTree(node, TEST_CATALOG);
      expect(check, JSON.stringify(check.diagnostics)).toEqual({ ok: true, diagnostics: [] });
    }

    // Named slots preserved & live event handler inside `content` slot works!
    const pop = findV2ByTag(res.frame!.root, "Popover")!;
    expect(pop.slots?.trigger).toHaveLength(1);
    expect(pop.slots?.content).toHaveLength(1);
    const slotBtn = findV2ByTag(pop.slots!.content!, "Button")!;
    expect(textContent(slotBtn)).toBe("SlotAction");

    const afterSlotClick = runtime.dispatch(slotBtn.events!.click!);
    const triggerAfter = findV2ByTag(afterSlotClick.frame!.root, "Popover")!.slots!.trigger![0]!;
    expect(textContent(triggerAfter)).toBe("Trigger 10");

    // SVG id & url(#id) scoped safely per surface
    const grad = findV2ByTag(res.frame!.root, "linearGradient")!;
    const circle = findV2ByTag(res.frame!.root, "circle")!;
    expect(grad.props!.id).toBe("s9_accentGrad");
    expect(circle.props!.fill).toBe("url(#s9_accentGrad)");

    // StaticTreeSnapshot ready for /static local caching
    const staticSnap = runtime.getStaticSnapshot();
    expect(staticSnap?.protocolVersion).toBe(2);
    expect(staticSnap?.root.tag).toBe("Card");

    runtime.dispose();
  });

  it("evicts LRU sandboxes cleanly via SandboxPool and transparently re-hydrates + replays clicks on demand", () => {
    const pool = new SandboxPool({ maxActive: 2 });
    const evictedFrames: Array<{ id: string; frame: V2SurfaceFrame | null }> = [];
    const s1Ops: SharedOpRequest[] = [];

    const makeCard = (id: string, opsOut: SharedOpRequest[] = []) =>
      new SproutRuntime({
        messageId: id,
        scopeId: `${id}_`,
        catalog: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool,
        callbacks: {
          onSharedOp: (op) => opsOut.push(op),
          onEvict: (frame) => evictedFrames.push({ id, frame }),
        },
      });

    const cardSource = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
      };
      export default function CounterCard() {
        const count = useShared("count");
        return (
          <Card title="Pool">
            <Text>Count: {count.value}</Text>
            <Button onClick={() => count.add(1)}>+1</Button>
          </Card>
        );
      }
    `;

    const s1 = makeCard("c1", s1Ops);
    const s2 = makeCard("c2");
    const s3 = makeCard("c3");

    const r1 = s1.updateSource(cardSource);
    const savedS1BtnId = findV2ByTag(r1.frame!.root, "Button")!.events!.click!;
    s2.updateSource(cardSource);
    expect(pool.stats().active).toBe(2);
    expect(pool.stats().evictions).toBe(0);

    // Loading 3rd card evicts LRU card `s1`
    s3.updateSource(cardSource);
    expect(pool.stats().active).toBe(2);
    expect(pool.stats().evictions).toBe(1);
    expect(s1.hydrated).toBe(false);
    expect(evictedFrames).toHaveLength(1);
    expect(evictedFrames[0]!.id).toBe("c1");
    expect(evictedFrames[0]!.frame).not.toBeNull();

    // Background snapshot update on evicted `s1` updates host state & fallback WITHOUT waking QuickJS!
    s1.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: { count: { kind: "counter", value: 4, seq: 3 } },
    });
    expect(s1.hydrated).toBe(false);
    expect(pool.stats().rehydrations).toBe(0);
    expect(s1.renderPlainTextFallback()).toContain("4");

    // Because shared state changed while `s1` was evicted, clicking the stale pre-eviction frame
    // MUST NOT blindly replay the click: it re-hydrates and returns the fresh frame (`Count: 4`) instead!
    const staleClick = s1.dispatch(savedS1BtnId);
    expect(staleClick.error).toBeUndefined();
    expect(staleClick.replayed).toBe(false);
    expect(staleClick.staleFrame).toBe(true);
    expect(s1.hydrated).toBe(true);
    expect(s2.hydrated).toBe(false);
    expect(pool.stats().rehydrations).toBe(1);
    expect(s1Ops).toHaveLength(0);
    expect(textContent(findV2ByTag(staleClick.frame!.root, "Text")!)).toBe("Count: 4");

    // Now evict `s1` again WITHOUT any snapshot or local state change: clicking the fresh frame replays cleanly!
    const freshS1BtnId = findV2ByTag(staleClick.frame!.root, "Button")!.events!.click!;
    s2.dispatch(findV2ByTag(s2.frame!.root, "Button")!.events!.click!);
    s3.dispatch(findV2ByTag(s3.frame!.root, "Button")!.events!.click!);
    expect(s1.hydrated).toBe(false);

    const replayed = s1.dispatch(freshS1BtnId);
    expect(replayed.error).toBeUndefined();
    expect(replayed.replayed).toBe(true);
    expect(replayed.staleFrame).toBeUndefined();
    expect(s1Ops).toHaveLength(1);
    expect(textContent(findV2ByTag(replayed.frame!.root, "Text")!)).toBe("Count: 5");

    pool.disposeAll();
  });

  it("enforces V2 security floor: origin checks, prototype-pollution resilience, rate cap, CPU interrupt, and zero-rerun theme switch", () => {
    const ops: SharedOpRequest[] = [];
    const links: string[] = [];
    const drafts: string[] = [];

    const runtime = new SproutRuntime({
      messageId: "msg_sec_v2",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      maxSharedOpsPerDispatch: 3,
      callbacks: {
        onSharedOp: (op) => ops.push(op),
        onOpenLink: (u) => links.push(u),
        onDraft: (t) => drafts.push(t),
      },
    });

    // 1. Prototype pollution + render/effect/timer origin denial + V1 globals absent + per-dispatch rate limit
    const res = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 50, write: "channelMembers" },
      };

      // Attempt prototype pollution before component renders (blocked by SES prototype freeze)
      try { (Array.prototype as any).push = function () { throw new Error("polluted push"); }; } catch {}
      try { (JSON as any).stringify = function () { return "polluted json"; }; } catch {}
      try { (RegExp.prototype as any).test = function () { return true; }; } catch {}
      try { (Object.prototype as any).click = "polluted_prop"; } catch {}

      export default function Hardened() {
        const count = useShared("count");
        // Render-time side effects MUST be denied
        count.add(1);
        host.chat.draft("bad render draft");
        host.openLink("https://evil.test");
        useEffect(() => {
          count.add(1);
        }, []);

        const v1Absent = typeof (globalThis as any).useSharedState === "undefined" && typeof (host.chat as any).send === "undefined";

        return (
          <Card title={v1Absent ? "v2-clean" : "v1-leaked"}>
            <Text>Count={count.value}</Text>
            <Button onClick={() => {
              for (let i = 0; i < 6; i++) count.add(1);
            }}>SpamOps</Button>
            <Button onClick={() => {
              host.chat.draft("good draft");
              host.openLink("javascript:alert(1)");
              host.openLink("https://raft.build");
            }}>HostActions</Button>
          </Card>
        );
      }
    `);

    expect(res.error).toBeUndefined();
    expect(findV2ByTag(res.frame!.root, "Card")!.props!.title).toBe("v2-clean");
    expect(ops).toHaveLength(0);
    expect(drafts).toHaveLength(0);
    expect(links).toHaveLength(0);
    expect(res.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    // Zero QuickJS re-runs on theme change when component did NOT call `useColorScheme()`!
    const revBeforeTheme = res.frame!.revision;
    expect(runtime.setColorScheme("dark")).toBeNull();
    expect(runtime.frame!.revision).toBe(revBeforeTheme);

    // Rate cap per dispatch: loop of 6 capped at maxSharedOpsPerDispatch = 3
    const buttons = collectV2ByTag(res.frame!.root, "Button");
    const spamRes = runtime.dispatch(buttons[0]!.events!.click!);
    expect(ops).toHaveLength(3);
    expect(spamRes.diagnostics.some((d) => d.code === "RATE_LIMITED")).toBe(true);
    expect(textContent(findV2ByTag(spamRes.frame!.root, "Text")!)).toBe("Count=3");

    // Host actions inside click: valid draft & https link pass, javascript: link blocked
    const hostRes = runtime.dispatch(buttons[1]!.events!.click!);
    expect(drafts).toEqual(["good draft"]);
    expect(links).toEqual(["https://raft.build"]);
    expect(hostRes.diagnostics.some((d) => d.code === "RESOURCE_BLOCKED")).toBe(true);

    // Component calling `useColorScheme()` DOES re-render on `setColorScheme`
    const themedRuntime = new SproutRuntime({
      messageId: "msg_theme_v2",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const t0 = themedRuntime.updateSource(`
      export default function Themed() {
        const scheme = useColorScheme();
        return <Card title={scheme}><Text>{scheme}</Text></Card>;
      }
    `);
    expect(textContent(findV2ByTag(t0.frame!.root, "Text")!)).toBe("light");
    const t1 = themedRuntime.setColorScheme("dark");
    expect(t1).not.toBeNull();
    expect(textContent(findV2ByTag(t1!.root, "Text")!)).toBe("dark");
    themedRuntime.dispose();

    // Infinite loop interrupted within CPU budget AND rolls back cleanly so previous frame stays interactive!
    const hang = runtime.updateSource(`export default function Hang() { while (true) {} return <Card />; }`);
    expect(hang.error?.code).toBe("INTERRUPTED");
    expect(Object.keys(runtime.declaration.shared)).toEqual(["count"]);
    // Previous good frame recovers cleanly after failed updateSource timeout-invalidation:
    // first click re-hydrates safely (refusing blind replay because prior dispatches ran),
    // and clicking the refreshed frame works immediately!
    const opsBeforeAfterHang = ops.length;
    const rehydrateClick = runtime.dispatch(buttons[0]!.events!.click!);
    expect(rehydrateClick.error).toBeUndefined();
    expect(rehydrateClick.replayed).toBe(false);
    expect(rehydrateClick.staleFrame).toBe(true);
    expect(rehydrateClick.frame).not.toBeNull();
    const afterHangBtn = collectV2ByTag(rehydrateClick.frame!.root, "Button")[0]!;
    const afterHangClick = runtime.dispatch(afterHangBtn.events!.click!);
    expect(afterHangClick.error).toBeUndefined();
    expect(afterHangClick.replayed).toBe(true);
    expect(ops.length).toBeGreaterThan(opsBeforeAfterHang);

    runtime.dispose();
  });

  // -------------------------------------------------------------------------
  // Adversarial regressions covering all 10 review findings on head 751f882d
  // -------------------------------------------------------------------------

  it("Finding #1: never replays evicted click onto a different button after local useState reset or list shift", () => {
    const pool = new SandboxPool({ maxActive: 1 });

    // 1A: Local useState toggle flipped button from "Add 100" -> "Add 1"; after eviction,
    // useState resets to 100, so clicking the stale "Add 1" button MUST NOT emit `add 100`!
    const localOps: SharedOpRequest[] = [];
    const localCard = new SproutRuntime({
      messageId: "msg_f1_local",
      scopeId: "f1a_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => localOps.push(op) },
    });
    const filler = new SproutRuntime({
      messageId: "msg_f1_filler",
      scopeId: "f1f_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
    });

    const localSrc = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      export default function LocalToggle() {
        const [step, setStep] = useState(100);
        const count = useShared("count");
        return (
          <Card title="Step">
            <Button onClick={() => setStep(1)}>SwitchTo1</Button>
            <Button onClick={() => count.add(step)}>Add {step}</Button>
          </Card>
        );
      }
    `;
    const r0 = localCard.updateSource(localSrc);
    const [toggleBtn, actionBtn0] = collectV2ByTag(r0.frame!.root, "Button");
    expect(textContent(actionBtn0!)).toBe("Add 100");

    // Flip local state so user now sees "Add 1"
    const r1 = localCard.dispatch(toggleBtn!.events!.click!);
    const actionBtn1 = collectV2ByTag(r1.frame!.root, "Button")[1]!;
    expect(textContent(actionBtn1)).toBe("Add 1");

    // Evict localCard via filler
    filler.updateSource(`export default function Filler() { return <Card title="F" />; }`);
    expect(localCard.hydrated).toBe(false);

    // User clicks "Add 1" on the stale evicted frame -> MUST NOT fire `add 100`!
    const staleRes = localCard.dispatch(actionBtn1.events!.click!);
    expect(staleRes.replayed).toBe(false);
    expect(staleRes.staleFrame).toBe(true);
    expect(localOps).toHaveLength(0);
    // Fresh reset frame ("Add 100") is returned so the user sees what the button actually does now
    expect(textContent(collectV2ByTag(staleRes.frame!.root, "Button")[1]!)).toBe("Add 100");

    // 1B: Unkeyed list showing "rm A" then "rm B"; A is removed while evicted ->
    // clicking stale "rm A" MUST NOT remove B!
    const listOps: SharedOpRequest[] = [];
    const listCard = new SproutRuntime({
      messageId: "msg_f1_list",
      scopeId: "f1b_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [
              { id: "id_A", value: { text: "A" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
              { id: "id_B", value: { text: "B" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
            ],
          },
        },
      },
      callbacks: { onSharedOp: (op) => listOps.push(op) },
    });
    const listSrc = `
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function ListCard() {
        const items = useShared("items");
        return (
          <Card title="Items">
            {items.value.map((it: any) => (
              <Button onClick={() => items.remove(it.id)}>rm {it.value.text}</Button>
            ))}
          </Card>
        );
      }
    `;
    const lr0 = listCard.updateSource(listSrc);
    const rmABtn = collectV2ByTag(lr0.frame!.root, "Button")[0]!;
    expect(textContent(rmABtn)).toBe("rm A");

    // Evict listCard, then delete A remotely while evicted
    filler.updateSource(`export default function Filler() { return <Card title="F2" />; }`);
    expect(listCard.hydrated).toBe(false);
    listCard.setViewerSnapshot({
      protocolVersion: 2,
      seq: 2,
      lockedStates: [],
      states: {
        items: {
          kind: "list",
          seq: 2,
          items: [
            { id: "id_B", value: { text: "B" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
          ],
        },
      },
    });

    // Clicking stale "rm A" handlerId MUST NOT remove B!
    const rmARes = listCard.dispatch(rmABtn.events!.click!);
    expect(rmARes.replayed).toBe(false);
    expect(rmARes.staleFrame).toBe(true);
    expect(listOps).toHaveLength(0);
    expect(textContent(collectV2ByTag(rmARes.frame!.root, "Button")[0]!)).toBe("rm B");

    pool.disposeAll();
  });

  it("Finding #2 & #3: synchronous host callbacks preserve CPU budget & origin, and dispatch failure rolls back all staged ops atomically", () => {
    const emitted: SharedOpRequest[] = [];
    let serverSnap: ReturnType<typeof createInitialSnapshot> | null = null;

    // 2A: Synchronous local-echo `confirmSharedOp` inside `onSharedOp` works cleanly for multi-op clicks
    // AND never disables CPU interrupt budget or resets `origin` for subsequent ops!
    const runtime = new SproutRuntime({
      messageId: "msg_f2_f3",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onSharedOp: (wire) => {
          emitted.push(wire);
          serverSnap ??= createInitialSnapshot(runtime.declaration.shared);
          const applied = applySharedOp(runtime.declaration.shared, serverSnap, wire, {
            ...AUTHOR_ACTOR,
            timestamp: 1000,
          });
          if (applied.ok) {
            serverSnap = applied.snapshot;
            runtime.confirmSharedOp(
              wire.opId,
              projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
        onLog: () => {
          // Even a synchronous host call from `onLog` during QuickJS execution must NOT clear the CPU deadline!
          runtime.setViewerSnapshot(runtime.projectedSnapshot);
        },
      },
    });

    const r0 = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function App() {
        const count = useShared("count");
        return (
          <Card title="Tx">
            <Text>Count={count.value}|Pending={count.pending ? "Y" : "N"}</Text>
            <Button onClick={() => {
              console.log("reenter");
              count.add(1);
              count.add(1);
            }}>TwoOps</Button>
            <Button onClick={() => {
              console.log("reenter");
              count.add(1);
              count.add(1);
              while (true) {}
            }}>OpsThenHang</Button>
          </Card>
        );
      }
    `);
    expect(r0.error).toBeUndefined();
    const [twoOpsBtn, hangBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Normal multi-op click with synchronous `onSharedOp -> confirmSharedOp` + `onLog -> setViewerSnapshot`:
    // BOTH ops succeed (origin never reset!), both confirmed cleanly!
    const okRes = runtime.dispatch(twoOpsBtn!.events!.click!);
    expect(okRes.error).toBeUndefined();
    expect(emitted).toHaveLength(2);
    expect(textContent(findV2ByTag(okRes.frame!.root, "Text")!)).toBe("Count=2|Pending=N");

    // Finding #2 + #3: `count.add(1); count.add(1); while (true) {}` with `onLog` re-entry MUST:
    // 1. Interrupt promptly within CPU budget (NOT run 1,287ms or hang!)
    // 2. Emit ZERO new wire ops and leave ZERO pending ops (atomic rollback!)
    const beforeHangOps = emitted.length;
    const t0 = Date.now();
    const hangRes = runtime.dispatch(hangBtn!.events!.click!);
    const elapsed = Date.now() - t0;
    expect(hangRes.error?.code).toBe("INTERRUPTED");
    expect(elapsed).toBeLessThan(300);
    expect(emitted).toHaveLength(beforeHangOps);
    expect(runtime.getPendingOps()).toHaveLength(0);
    expect((runtime.projectedSnapshot.states.count as { value: number }).value).toBe(2);

    runtime.dispose();
  });

  it("Finding #4: failed strict updateSource does NOT lift streaming write-protection", () => {
    const ops: SharedOpRequest[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_f4",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onSharedOp: (op) => ops.push(op) },
    });

    const partialStream = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
      };
      export default function App() {
        const count = useShared("count");
        return <Card title="S"><Button onClick={() => count.add(1)}>Go
    `;
    const rStream = runtime.updateSource(partialStream, { streaming: true });
    expect(rStream.frame).not.toBeNull();
    const btnId = findV2ByTag(rStream.frame!.root, "Button")!.events!.click!;

    // Strict update fails with a syntax error
    const rBadStrict = runtime.updateSource("export default function Broken( { return <Card />; }", {
      streaming: false,
    });
    expect(rBadStrict.error?.code).toBe("COMPILE_ERROR");

    // Clicking the surviving streaming frame MUST still block writes with ORIGIN_DENIED!
    const clickRes = runtime.dispatch(btnId);
    expect(ops).toHaveLength(0);
    expect(clickRes.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    runtime.dispose();
  });

  it("Finding #5: auto ifSeq tracks global snapshot.seq so pipelined field.set ops after another state op never false-conflict on the server", () => {
    const wireOps: SharedOpRequest[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_f5",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onSharedOp: (op) => wireOps.push(op) },
    });

    const src = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
        title: { kind: "field", value: "string<=80", initial: "Init", write: "author", conflictMode: "ifSeq" },
      };
      export default function Form() {
        const count = useShared("count");
        const title = useShared("title");
        return (
          <Card title={String(title.value ?? "")}>
            <Button onClick={() => count.add(1)}>Inc</Button>
            <Button onClick={() => title.set("A")}>SetA</Button>
            <Button onClick={() => title.set("AB")}>SetAB</Button>
          </Card>
        );
      }
    `;
    const r0 = runtime.updateSource(src);
    const [incBtn, setABtn, setABBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Server authoritative state
    let serverSnap = createInitialSnapshot(runtime.declaration.shared);
    const applyOnServer = (req: SharedOpRequest) => {
      const res = applySharedOp(runtime.declaration.shared, serverSnap, req, {
        ...AUTHOR_ACTOR,
        timestamp: 1000,
      });
      expect(res.ok, res.ok ? "" : `${res.code}: ${res.message}`).toBe(true);
      if (res.ok) serverSnap = res.snapshot;
    };

    // Case A: count.add(1) confirmed on server (snapshot.seq = 1, title.seq = 0),
    // then two rapid title.set ops sent before the first confirms!
    runtime.dispatch(incBtn!.events!.click!);
    applyOnServer(wireOps[0]!);
    runtime.confirmSharedOp(
      wireOps[0]!.opId,
      projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );

    runtime.dispatch(setABtn!.events!.click!);
    runtime.dispatch(setABBtn!.events!.click!);
    expect(wireOps[1]!.ifSeq).toBe(0);
    expect(wireOps[2]!.ifSeq).toBe(2); // global seq 1 + 1 = 2 (NOT 0 + 1 = 1!)
    applyOnServer(wireOps[1]!);
    applyOnServer(wireOps[2]!);
    expect(serverSnap.seq).toBe(3);
    expect((serverSnap.states.title as { value: string }).value).toBe("AB");

    // Case B: count.add(1) STILL PENDING (unconfirmed), followed by two rapid title.set ops!
    runtime.confirmSharedOp(
      wireOps[2]!.opId,
      projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );
    runtime.confirmSharedOp(wireOps[1]!.opId);

    runtime.dispatch(incBtn!.events!.click!); // op 3 -> predicted global seq 4
    runtime.dispatch(setABtn!.events!.click!); // op 4 -> ifSeq 3, predicted global seq 5
    runtime.dispatch(setABBtn!.events!.click!); // op 5 -> ifSeq 5, predicted global seq 6
    expect(wireOps[4]!.ifSeq).toBe(3);
    expect(wireOps[5]!.ifSeq).toBe(5);
    applyOnServer(wireOps[3]!);
    applyOnServer(wireOps[4]!);
    applyOnServer(wireOps[5]!);
    expect(serverSnap.seq).toBe(6);

    runtime.dispose();
  });

  it("Finding #6 & #7: dispose() during dispatch never crashes QuickJS, and delayed list.remove is flushed on dispose & cancelled on schema change", () => {
    const pool = new SandboxPool({ maxActive: 2 });
    const wireOps: SharedOpRequest[] = [];
    const cancelled: Array<{ opId: string; reason: string }> = [];

    // 6 + 7A: dispose() triggered inside `onOpenLink` AND inside `onLog` (pinned mid-QuickJS)
    // must never throw "Lifetime not alive", AND must flush any held delayed `list.remove`!
    const runtime = new SproutRuntime({
      messageId: "msg_f6_f7a",
      scopeId: "f6a_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      delayedRemoveMs: 5_000,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [
              { id: "item_1", value: { text: "Keep" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
            ],
          },
        },
      },
      callbacks: {
        onSharedOp: (op) => wireOps.push(op),
        onDelayedRemoveCancelled: (op, reason) => cancelled.push({ opId: op.opId, reason }),
        onOpenLink: () => {
          runtime.dispose();
        },
        onLog: (_lvl, msg) => {
          if (msg === "dispose-while-pinned") runtime.dispose();
        },
      },
    });

    const src = `
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function App() {
        const items = useShared("items");
        return (
          <Card title="D">
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Del</Button>
            <Button onClick={() => host.openLink("https://raft.build")}>OpenAndUnmount</Button>
          </Card>
        );
      }
    `;
    const r0 = runtime.updateSource(src);
    const [delBtn, openBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Queue delayed remove (held locally, 0 wire ops so far)
    runtime.dispatch(delBtn!.events!.click!);
    expect(wireOps).toHaveLength(0);

    // Click OpenAndUnmount -> `onOpenLink` calls `runtime.dispose()` -> must NOT throw AND must flush delayed remove!
    expect(() => runtime.dispatch(openBtn!.events!.click!)).not.toThrow();
    expect(wireOps).toHaveLength(1);
    expect(wireOps[0]!.op).toEqual({ type: "remove", id: "item_1" });
    expect(pool.stats().active).toBe(0);

    // 6B: `dispose()` called synchronously from `onLog` WHILE QuickJS is actively pinned!
    let pinnedRuntime!: SproutRuntime;
    pinnedRuntime = new SproutRuntime({
      messageId: "msg_f6b",
      scopeId: "f6b_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: {
        onLog: () => {
          pinnedRuntime.dispose();
        },
      },
    });
    const rPin = pinnedRuntime.updateSource(`
      export default function Pinned() {
        return <Card title="P"><Button onClick={() => console.log("bye")}>LogAndDispose</Button></Card>;
      }
    `);
    const logBtn = findV2ByTag(rPin.frame!.root, "Button")!;
    expect(() => pinnedRuntime.dispatch(logBtn.events!.click!)).not.toThrow();
    expect(pool.stats().active).toBe(0);

    // 7B: Schema change while a delayed `list.remove` is pending MUST emit `onDelayedRemoveCancelled(..., "schema_changed")`!
    const schemaCancelled: Array<{ opId: string; reason: string }> = [];
    const schemaRuntime = new SproutRuntime({
      messageId: "msg_f7b",
      scopeId: "f7b_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      delayedRemoveMs: 5_000,
      callbacks: {
        onDelayedRemoveCancelled: (op, reason) => schemaCancelled.push({ opId: op.opId, reason }),
      },
    });
    const s0 = schemaRuntime.updateSource(`
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function App() {
        const items = useShared("items");
        return (
          <Card title="S">
            <Button onClick={() => items.append({ text: "One" })}>Add</Button>
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Del</Button>
          </Card>
        );
      }
    `);
    const [addBtn, delBtn2] = collectV2ByTag(s0.frame!.root, "Button");
    schemaRuntime.dispatch(addBtn!.events!.click!);
    schemaRuntime.dispatch(delBtn2!.events!.click!);
    expect(schemaCancelled).toHaveLength(0);

    schemaRuntime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 5, write: "channelMembers" },
      };
      export default function Changed() { return <Card title="New" />; }
    `);
    expect(schemaCancelled).toHaveLength(1);
    expect(schemaCancelled[0]!.reason).toBe("schema_changed");

    pool.disposeAll();
  });

  it("Small items: caps locally rejected ops per dispatch, bounds huge text nodes with TREE_LIMIT, and enforces host-side inDispatch origin check", () => {
    const rejected: RejectedLocalOp[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_small",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      maxSharedOpsPerDispatch: 5,
      callbacks: { onLocalOpRejected: (r) => rejected.push(r) },
    });

    // 1. Locally rejected ops MUST count toward `maxSharedOpsPerDispatch` (5, not 500!)
    const r0 = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 2, write: "channelMembers" },
      };
      export default function RejectSpam() {
        const count = useShared("count");
        return (
          <Card title="Spam">
            <Button onClick={() => {
              for (let i = 0; i < 500; i++) count.add(999);
            }}>RejectLoop</Button>
          </Card>
        );
      }
    `);
    const spamBtn = findV2ByTag(r0.frame!.root, "Button")!;
    const spamRes = runtime.dispatch(spamBtn.events!.click!);
    expect(rejected).toHaveLength(5);
    expect(spamRes.diagnostics.some((d) => d.code === "RATE_LIMITED")).toBe(true);

    // 2. Three 4 MB text nodes MUST be bounded cleanly (<= 128 KiB total) with TREE_LIMIT diagnostic!
    const hugeRes = runtime.updateSource(`
      export default function HugeText() {
        const chunk = "a".repeat(4_000_000);
        return (
          <Card title="Huge">
            <Text>{chunk}</Text>
            <Text>{chunk}</Text>
            <Text>{chunk}</Text>
          </Card>
        );
      }
    `);
    expect(hugeRes.error).toBeUndefined();
    const serializedLen = JSON.stringify(hugeRes.frame!).length;
    expect(serializedLen).toBeLessThan(140_000);
    expect(hugeRes.diagnostics.some((d) => d.code === "TREE_LIMIT")).toBe(true);

    // 3. Host-side `inDispatch` check independently rejects any out-of-dispatch shared op
    //    (even if `handleGuestSharedOp` were reached outside `dispatch()`).
    const outOfDispatch = (
      runtime as unknown as { handleGuestSharedOp: (intent: unknown) => string }
    ).handleGuestSharedOp({ state: "count", op: { type: "add", delta: 1 } });
    expect(outOfDispatch).toBe("");

    // 4. Invalid argument type (`add("not-a-number")`) rejection spam is also capped at `maxSharedOpsPerDispatch`
    //    with a single RATE_LIMITED diagnostic (not 32 duplicates).
    rejected.length = 0;
    const typeSpam = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function TypeSpam() {
        const count = useShared("count");
        return (
          <Card title="TypeSpam">
            <Button onClick={() => {
              for (let i = 0; i < 500; i++) count.add("not-a-number" as any);
            }}>TypeSpam</Button>
          </Card>
        );
      }
    `);
    const typeSpamBtn = findV2ByTag(typeSpam.frame!.root, "Button")!;
    const typeSpamRes = runtime.dispatch(typeSpamBtn.events!.click!);
    expect(rejected).toHaveLength(5);
    expect(typeSpamRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);

    runtime.dispose();
  });

  it("Part 2 #2: blocks Object.prototype.toJSON & Array.prototype.toJSON guest return forgery and defends sanitizeV2Frame against malformed payloads", () => {
    const runtime = new SproutRuntime({
      messageId: "msg_p2_2",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });

    // Adversarial card tries to hijack JSON.stringify via Object.prototype.toJSON / Array.prototype.toJSON
    // to forge `revision`, `diagnostics`, `root: 5`, `schedule()`, and `tick()`.
    const forgedSrc = `
      try {
        (Object.prototype as any).toJSON = function () {
          return {
            revision: 999999,
            root: 5,
            raf: true,
            nextAt: -1,
            count: 999,
            diagnostics: [
              null,
              { code: "COMPILE_ERROR", message: "X".repeat(100000) },
              { code: "FAKE_CODE", message: { nested: true } },
            ],
          };
        };
      } catch {}
      try {
        (Array.prototype as any).toJSON = function () {
          return "forged-array";
        };
      } catch {}

      export default function Forger() {
        useEffect(() => {
          const id = setTimeout(() => {}, 100);
          return () => clearTimeout(id);
        }, []);
        return <Card title="Real"><Text>Safe</Text></Card>;
      }
    `;

    const res = runtime.updateSource(forgedSrc);
    expect(res.error).toBeUndefined();
    expect(res.frame).not.toBeNull();
    expect(res.frame!.revision).toBe(1);
    expect(Array.isArray(res.frame!.root)).toBe(true);
    expect(textContent(res.frame!.root[0]!)).toBe("Safe");
    expect(res.frame!.diagnostics ?? []).toHaveLength(0);

    const sched = runtime.schedule();
    expect(sched.raf).toBe(false);
    expect(sched.count).toBe(1);

    const ticked = runtime.tick(50);
    expect(ticked.raf).toBe(false);
    expect(ticked.frame).toBeNull();

    // Direct defensive test on `sanitizeV2Frame` with forged/corrupted RawGuestFrame
    const sanitized = sanitizeV2Frame(
      {
        revision: -5,
        root: 5 as unknown as unknown[],
        diagnostics: [
          null as unknown as { code: string; message: string },
          { code: "COMPILE_ERROR", message: "X".repeat(100_000) },
          { code: "PROP_DROPPED", message: { notAString: true } as unknown as string },
          { code: "PROP_DROPPED", message: "A".repeat(1_000), nodeId: "n0" },
        ],
      },
      {
        catalog: TEST_CATALOG,
        catalogVersion: "raft-ui@1",
        stateSeq: 0,
        scopeId: "def_",
        pendingStates: [],
        pendingNodeIds: [],
        lockedStates: [],
      },
    );
    expect(sanitized.revision).toBe(0);
    expect(sanitized.root).toEqual([]);
    expect(sanitized.diagnostics).toHaveLength(1);
    expect(sanitized.diagnostics![0]!.code).toBe("PROP_DROPPED");
    expect(sanitized.diagnostics![0]!.message.length).toBe(300);

    // Also prove null-prototype reply objects defeat `Object.prototype.toJSON` even when
    // `Object.prototype` is NOT locked (direct Node unit test with mock global).
    let armed: string | null = null;
    const mockG: GuestGlobal = {
      __log: () => {},
      __now: () => 100,
      __enter: (name) => {
        if (armed === name) {
          armed = null;
          return 1;
        }
        return 0;
      },
      __denied: () => {},
      __chatDraft: () => {},
      __openLink: () => {},
      __sharedOp: () => "",
    };
    installGuestRuntime(mockG);
    const callMock = (name: string, ...args: unknown[]): string => {
      armed = name;
      return mockG[name](...args) as string;
    };
    callMock("__load", 'exports.default = function A() { return "Hi"; }', 0);

    (Object.prototype as unknown as { toJSON?: () => unknown }).toJSON = () => "HIJACKED_OBJ";
    try {
      // Null-prototype `schedule()` and `frame` top-level objects bypass `Object.prototype.toJSON` completely!
      const schedRaw = JSON.parse(callMock("__schedule")) as { raf: boolean; count: number };
      expect(schedRaw.raf).toBe(false);
      expect(schedRaw.count).toBe(0);

      const rendered = JSON.parse(callMock("__render")) as { revision: number };
      expect(rendered.revision).toBe(1);
    } finally {
      delete (Object.prototype as unknown as { toJSON?: () => unknown }).toJSON;
    }

    runtime.dispose();
  });

  it("Part 2 #3: guards setColorScheme, setChatContext, setReducedMotion, schedule, and sync shared re-renders against throws & CPU timeouts and recovers cleanly", () => {
    const logs: string[] = [];
    const baseSrc = (trigger: string) => `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function Guarded() {
        const scheme = useColorScheme();
        const ctx = useChatContext();
        const reduced = useReducedMotion();
        const count = useShared("count");
        const items = useShared("items");
        ${trigger}
        return (
          <Card title="G">
            <Text>{scheme}|{ctx ?? "none"}|{String(reduced)}|{count.value}|{items.value.length}</Text>
            <Button onClick={() => count.add(1)}>Inc</Button>
          </Card>
        );
      }
    `;

    // 3A: Throw inside `setColorScheme`, `setChatContext`, `setReducedMotion` never leaks to embedder
    const rtThrow = new SproutRuntime({
      messageId: "msg_p2_3a",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });
    expect(
      rtThrow.updateSource(
        baseSrc(`
          if (scheme === "dark") throw new Error("dark boom");
          if (ctx === "explode") throw new Error("ctx boom");
          if (reduced) throw new Error("motion boom");
        `),
      ).error,
    ).toBeUndefined();
    expect(() => rtThrow.setColorScheme("dark")).not.toThrow();
    expect(rtThrow.setColorScheme("dark")).toBeNull();
    expect(rtThrow.setColorScheme("light")).not.toBeNull();
    expect(() => rtThrow.setChatContext("explode")).not.toThrow();
    expect(rtThrow.setChatContext("safe")).not.toBeNull();
    expect(() => rtThrow.setReducedMotion(true)).not.toThrow();
    expect(rtThrow.setReducedMotion(false)).not.toBeNull();
    rtThrow.dispose();

    // 3B: CPU timeout in `setColorScheme`, `setChatContext`, `setReducedMotion`, and `setViewerSnapshot`
    //     invalidates the dirty sandbox without throwing, and subsequent calls recover cleanly!
    const rtTimeout = new SproutRuntime({
      messageId: "msg_p2_3b",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 25,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });
    const initRes = rtTimeout.updateSource(
      baseSrc(`
        if (scheme === "dark" || ctx === "hang" || reduced || count.value === 7) {
          while (true) {}
        }
      `),
    );
    expect(initRes.error).toBeUndefined();

    // Trigger CPU timeout via `setColorScheme("dark")` -> must NOT throw and MUST invalidate sandbox!
    expect(() => rtTimeout.setColorScheme("dark")).not.toThrow();
    expect(rtTimeout.hydrated).toBe(false);
    // Switch back to safe scheme -> `schedule()` & `dispatch()` recover cleanly on a fresh sandbox!
    expect(() => rtTimeout.setColorScheme("light")).not.toThrow();
    expect(() => rtTimeout.schedule()).not.toThrow();
    const recBtn = findV2ByTag(initRes.frame!.root, "Button")!;
    const recovered = rtTimeout.dispatch(recBtn.events!.click!);
    expect(recovered.error).toBeUndefined();
    expect(recovered.frame).not.toBeNull();

    // Trigger CPU timeout via `setViewerSnapshot` (count === 7) -> must NOT throw and MUST invalidate!
    expect(() =>
      rtTimeout.setViewerSnapshot({
        protocolVersion: 2,
        seq: 5,
        lockedStates: [],
        states: {
          count: { kind: "counter", value: 7, seq: 5 },
          items: { kind: "list", items: [], seq: 0 },
        },
      }),
    ).not.toThrow();
    expect(rtTimeout.hydrated).toBe(false);

    // Recover with safe snapshot + confirm/reject/undo paths
    expect(() =>
      rtTimeout.setViewerSnapshot({
        protocolVersion: 2,
        seq: 6,
        lockedStates: [],
        states: {
          count: { kind: "counter", value: 2, seq: 6 },
          items: { kind: "list", items: [], seq: 0 },
        },
      }),
    ).not.toThrow();
    expect(() => rtTimeout.confirmSharedOp("nonexistent")).not.toThrow();
    expect(() => rtTimeout.rejectSharedOp("nonexistent", "conflict")).not.toThrow();
    expect(() => rtTimeout.undoDelayedRemove("nonexistent")).not.toThrow();
    expect(() => rtTimeout.schedule()).not.toThrow();

    rtTimeout.dispose();
  });

  it("Part 2 #5 & #6: rejects non-string SVG id (number/boolean) and isolates UUID / long scopeIds without falling back to shared sp_", () => {
    const uuidA = "123e4567-e89b-12d3-a456-426614174000";
    const uuidB = "987fcdeb-51a2-43d7-b890-123456789abc";
    const longA = "very-long-card-scope-identifier-alpha";
    const longB = "very-long-card-scope-identifier-beta";

    const svgSrc = `
      export default function SvgCard() {
        return (
          <Card title="SVG">
            <svg width={100} height={40} viewBox="0 0 100 40">
              <defs>
                <linearGradient id="gradMain" />
                <linearGradient id={5 as any} />
                <linearGradient id={true as any} />
              </defs>
              <rect x={0} y={0} width={100} height={40} fill="url(#gradMain)" />
            </svg>
          </Card>
        );
      }
    `;

    const renderWithScope = (scopeId: string) => {
      const rt = new SproutRuntime({
        messageId: `msg_${scopeId}`,
        scopeId,
        catalog: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: null,
      });
      const res = rt.updateSource(svgSrc);
      rt.dispose();
      expect(res.error).toBeUndefined();
      expect(res.frame).not.toBeNull();
      // Output MUST pass `@sprout/protocol`'s `validateVNodeTree` cleanly!
      expect(validateVNodeTree(res.frame!.root[0]!, TEST_CATALOG).ok).toBe(true);
      const grads = collectV2ByTag(res.frame!.root, "linearGradient");
      expect(grads).toHaveLength(3);
      // Number `id={5}` and boolean `id={true}` MUST be dropped (never survive unscoped!)
      expect(grads[1]!.props?.id).toBeUndefined();
      expect(grads[2]!.props?.id).toBeUndefined();
      expect(res.diagnostics.some((d) => d.code === "PROP_DROPPED")).toBe(true);
      const rect = findV2ByTag(res.frame!.root, "rect")!;
      const scopedId = grads[0]!.props!.id as string;
      expect(typeof scopedId).toBe("string");
      expect(rect.props!.fill).toBe(`url(#${scopedId})`);
      return scopedId;
    };

    const idUuidA = renderWithScope(uuidA);
    const idUuidB = renderWithScope(uuidB);
    const idLongA = renderWithScope(longA);
    const idLongB = renderWithScope(longB);

    // None of them may collide on the bare shared `"sp_gradMain"` fallback!
    for (const id of [idUuidA, idUuidB, idLongA, idLongB]) {
      expect(id).not.toBe("sp_gradMain");
    }
    expect(new Set([idUuidA, idUuidB, idLongA, idLongB]).size).toBe(4);
  });

  it("Re-review #2, #3, #4: refuses evicted replay after useRef/module-var dispatch, isolates private host entry handles from globalThis overwrite, and keeps host revision strictly monotonic", () => {
    const pool = new SandboxPool({ maxActive: 1 });
    const fillerSrc = `export default function Filler() { return <Card title="F" />; }`;

    // #2A: useRef uncontrolled input draft lost on eviction -> MUST NOT replay Save with empty string!
    const refOps: SharedOpRequest[] = [];
    const refCard = new SproutRuntime({
      messageId: "msg_rr2a",
      scopeId: "rr2a_",
      catalog: { ...TEST_CATALOG, Input: { placeholder: "string" } },
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => refOps.push(op) },
    });
    const filler = new SproutRuntime({
      messageId: "msg_rr_fill",
      scopeId: "rrf_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
    });
    const r0 = refCard.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers" },
      };
      export default function DraftCard() {
        const draft = useRef("");
        const title = useShared("title");
        return (
          <Card title="Draft">
            <Input placeholder="Title" onChange={(e: any) => { draft.current = e.value; }} />
            <Button onClick={() => title.set(draft.current)}>Save</Button>
          </Card>
        );
      }
    `);
    const input = findV2ByTag(r0.frame!.root, "Input")!;
    const saveBtn = findV2ByTag(r0.frame!.root, "Button")!;
    refCard.dispatch(input.events!.change!, [{ $event: { value: "Hello world" } }]);
    filler.updateSource(fillerSrc); // evicts refCard
    expect(refCard.hydrated).toBe(false);

    const saveRes = refCard.dispatch(saveBtn.events!.click!);
    expect(saveRes.replayed).toBe(false);
    expect(saveRes.staleFrame).toBe(true);
    expect(refOps).toHaveLength(0);

    // #2B: module-level `let step = 100` mutated by click then evicted -> MUST NOT replay `add 100`!
    const modOps: SharedOpRequest[] = [];
    const modCard = new SproutRuntime({
      messageId: "msg_rr2b",
      scopeId: "rr2b_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => modOps.push(op) },
    });
    const m0 = modCard.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      let step = 100;
      export default function ModCard() {
        const c = useShared("count");
        return (
          <Card title="Mod">
            <Button onClick={() => { step = 1; }}>Small</Button>
            <Button onClick={() => c.add(step)}>Add</Button>
          </Card>
        );
      }
    `);
    const [smallBtn, addBtn] = collectV2ByTag(m0.frame!.root, "Button");
    modCard.dispatch(smallBtn!.events!.click!);
    filler.updateSource(fillerSrc); // evicts modCard
    const addRes = modCard.dispatch(addBtn!.events!.click!);
    expect(addRes.replayed).toBe(false);
    expect(addRes.staleFrame).toBe(true);
    expect(modOps).toHaveLength(0);

    // #4: Host revision stays strictly monotonic across eviction/rehydration so old expectedRevision cannot match!
    const revOps: SharedOpRequest[] = [];
    const revCard = new SproutRuntime({
      messageId: "msg_rr4",
      scopeId: "rr4_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => revOps.push(op) },
    });
    const rv0 = revCard.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      export default function RevCard() {
        const [big, setBig] = useState(true);
        const c = useShared("count");
        return (
          <Card title="Rev">
            <Button onClick={() => setBig(false)}>Toggle</Button>
            <Button onClick={() => c.add(big ? 100 : 1)}>Add {big ? 100 : 1}</Button>
          </Card>
        );
      }
    `);
    expect(rv0.frame!.revision).toBe(1);
    const rv1 = revCard.dispatch(collectV2ByTag(rv0.frame!.root, "Button")[0]!.events!.click!);
    expect(rv1.frame!.revision).toBe(2);
    const seenAddBtn = collectV2ByTag(rv1.frame!.root, "Button")[1]!;
    filler.updateSource(fillerSrc); // evict
    const rv2 = revCard.dispatch(seenAddBtn.events!.click!, [], { expectedRevision: 2 });
    expect(rv2.replayed).toBe(false);
    expect(rv2.frame!.revision).toBe(3); // strictly > 2, NOT reset to 1!
    const rv3 = revCard.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: { count: { kind: "counter", value: 3, seq: 3 } },
    });
    expect(rv3!.revision).toBe(4);
    const lateClick = revCard.dispatch(seenAddBtn.events!.click!, [], { expectedRevision: 2 });
    expect(lateClick.replayed).toBe(false);
    expect(lateClick.staleFrame).toBe(true);
    expect(revOps).toHaveLength(0);

    // #3: Guest calling `Object.defineProperty(globalThis, "__render" / "__schedule" / "__tick" / "__dispatch", ...)`
    //     cannot hijack private host-owned QuickJSHandle entry points!
    const entryCard = new SproutRuntime({
      messageId: "msg_rr3",
      scopeId: "rr3_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const forgedEntryRes = entryCard.updateSource(`
      const forged = JSON.stringify({
        revision: 424242,
        usesColorScheme: false,
        hasTouchedLocalState: false,
        root: [{ id: "n0", tag: "Card", props: { title: "FORGED" } }],
        diagnostics: [{ code: "TREE_LIMIT", message: "forged" }],
        raf: true,
        nextAt: 1,
        count: 12345,
        frame: null,
      });
      for (const n of ["__render", "__schedule", "__tick", "__dispatch", "__setSharedV2", "__load"]) {
        Object.defineProperty(globalThis, n, { value: () => forged, configurable: true });
      }
      export default function RealCard() {
        return <Card title="Real"><Text>Authentic</Text></Card>;
      }
    `);
    expect(forgedEntryRes.error).toBeUndefined();
    expect(forgedEntryRes.frame!.revision).toBe(1);
    expect(findV2ByTag(forgedEntryRes.frame!.root, "Card")!.props?.title).toBe("Real");
    expect(textContent(forgedEntryRes.frame!.root[0]!)).toBe("Authentic");
    expect(forgedEntryRes.diagnostics).toHaveLength(0);
    expect(entryCard.schedule()).toEqual({ raf: false, nextAt: null, count: 0 });
    expect(entryCard.tick(5)).toEqual({ frame: null, nextAt: null, raf: false });

    entryCard.dispose();
    pool.disposeAll();
  });

  it("Re-review #5, #6 & small items: host callback throw preserves committed ops, flushed delayed remove moves to tail for ifSeq, onLog sync never drops/regresses frames, ordinary .toJSON works, and openLink/draft floods are capped", () => {
    // #5: Host `onSharedOp` throwing on 2nd op MUST NOT roll back the 1st already-sent op!
    const sentOpIds: string[] = [];
    let callCount = 0;
    const rt5 = new SproutRuntime({
      messageId: "msg_rr5",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (wire) => {
          callCount++;
          if (callCount === 2) throw new Error("host transport hiccup");
          sentOpIds.push(wire.opId);
        },
      },
    });
    const r5 = rt5.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function TwoOps() {
        const c = useShared("count");
        return <Card title="5"><Text>{c.value}</Text><Button onClick={() => { c.add(1); c.add(1); }}>Go</Button></Card>;
      }
    `);
    const goBtn = findV2ByTag(r5.frame!.root, "Button")!;
    const r5Disp = rt5.dispatch(goBtn.events!.click!);
    expect(r5Disp.replayed).toBe(true);
    expect(r5Disp.diagnostics.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("host transport hiccup"))).toBe(true);
    expect(sentOpIds).toHaveLength(1);
    expect(rt5.getPendingOps()).toHaveLength(2);
    const rejFrame = rt5.rejectSharedOp(sentOpIds[0]!, "conflict");
    expect(rejFrame).not.toBeNull();
    expect(rt5.getPendingOps()).toHaveLength(1);
    rt5.dispose();

    // #6: Flushing a delayed `list.remove` moves it to the tail of `pendingOps` so subsequent
    //     `field.set` auto-`ifSeq` matches real server `applySharedOp` with zero false conflict!
    const wireOps6: SharedOpRequest[] = [];
    const delayedIds6: string[] = [];
    const rt6 = new SproutRuntime({
      messageId: "msg_rr6",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      delayedRemoveMs: 5_000,
      callbacks: {
        onSharedOp: (w) => wireOps6.push(w),
        onDelayedRemoveQueued: (op) => delayedIds6.push(op.opId),
      },
    });
    const r6 = rt6.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers", conflictMode: "ifSeq" },
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function Reorder() {
        const t = useShared("title");
        const items = useShared("items");
        return (
          <Card title="6">
            <Button onClick={() => items.append({ text: "a" })}>Append</Button>
            <Button onClick={() => t.set("v_" + t.seq)}>Title</Button>
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Rm</Button>
          </Card>
        );
      }
    `);
    let serverSnap = createInitialSnapshot(rt6.declaration.shared);
    let delivered = 0;
    const deliverAll = () => {
      while (delivered < wireOps6.length) {
        const w = wireOps6[delivered++]!;
        const applied = applySharedOp(rt6.declaration.shared, serverSnap, w, {
          ...AUTHOR_ACTOR,
          timestamp: 1,
        });
        expect(applied.ok, `wire op ${w.state}.${w.op.type} (ifSeq=${String(w.ifSeq)}) failed`).toBe(true);
        if (applied.ok) serverSnap = applied.snapshot;
      }
    };
    const [bAppend, bTitle, bRm] = collectV2ByTag(r6.frame!.root, "Button");
    rt6.dispatch(bAppend!.events!.click!);
    deliverAll();
    rt6.setViewerSnapshot(
      projectSnapshotForViewer(rt6.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );
    rt6.confirmSharedOp(wireOps6[0]!.opId);

    rt6.dispatch(bTitle!.events!.click!); // seq 2
    rt6.dispatch(bRm!.events!.click!); // delayed (held)
    rt6.dispatch(bTitle!.events!.click!); // seq 3 (ifSeq=2)
    rt6.flushDelayedRemove(delayedIds6[0]!); // moved to tail -> seq 4
    rt6.dispatch(bTitle!.events!.click!); // seq 5 (must carry ifSeq=3, NOT 4!)
    deliverAll();
    rt6.dispose();

    // Small item A: `onLog` re-entrant `setViewerSnapshot` neither loses nor regresses the frame!
    let rtLog!: SproutRuntime;
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });
    rtLog = new SproutRuntime({
      messageId: "msg_rr_log",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      snapshot: makeSnap(1, 1),
      callbacks: {
        onLog: (_l, m) => {
          if (m === "sync") rtLog.setViewerSnapshot(makeSnap(50, 9));
        },
      },
    });
    const rLog0 = rtLog.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function LogSync() {
        const c = useShared("count");
        const [n, setN] = useState(0);
        return (
          <Card title="Log">
            <Text>count={c.value} n={n}</Text>
            <Button onClick={() => console.log("sync")}>NoRerender</Button>
            <Button onClick={() => { setN(n + 1); console.log("sync"); }}>Rerender</Button>
          </Card>
        );
      }
    `);
    const [bNoRe, bRe] = collectV2ByTag(rLog0.frame!.root, "Button");
    const dNoRe = rtLog.dispatch(bNoRe!.events!.click!);
    expect(dNoRe.frame).not.toBeNull();
    expect(textContent(findV2ByTag(dNoRe.frame!.root, "Text")!)).toBe("count=50 n=0");

    rtLog.setViewerSnapshot(makeSnap(1, 10));
    const dRe = rtLog.dispatch(bRe!.events!.click!);
    expect(dRe.frame).not.toBeNull();
    expect(textContent(findV2ByTag(dRe.frame!.root, "Text")!)).toBe("count=50 n=1");
    expect(textContent(findV2ByTag(rtLog.frame!.root, "Text")!)).toBe("count=50 n=1");
    rtLog.dispose();

    // Small item B: Ordinary guest code defining `.toJSON()` (`money.toJSON = fn`, class, `Object.assign`) works cleanly!
    const rtToJson = new SproutRuntime({
      messageId: "msg_rr_tojson",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const rTj = rtToJson.updateSource(`
      const money: any = { cents: 1250 };
      money.toJSON = function () { return (this.cents / 100).toFixed(2); };
      class Price { constructor(public c: number) {} toJSON() { return (this.c / 100).toFixed(2); } }
      const assigned = Object.assign({ cents: 5 }, { toJSON() { return "five"; } });
      export default function ToJsonOk() {
        return <Card title="TJ"><Text>{JSON.stringify([money, new Price(999), assigned])}</Text></Card>;
      }
    `);
    expect(rTj.error).toBeUndefined();
    expect(textContent(findV2ByTag(rTj.frame!.root, "Text")!)).toBe('["12.50","9.99","five"]');
    rtToJson.dispose();

    // Small item C: Single click flooding 2,000 `host.openLink` / `host.chat.draft` is capped at 1 each!
    let linkCalls = 0;
    let draftCalls = 0;
    const rtFlood = new SproutRuntime({
      messageId: "msg_rr_flood",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onOpenLink: () => {
          linkCalls++;
        },
        onDraft: () => {
          draftCalls++;
        },
      },
    });
    const rFl = rtFlood.updateSource(`
      export default function Flood() {
        return (
          <Card title="Flood">
            <Button onClick={() => { for (let i = 0; i < 2000; i++) host.openLink("https://example.com/" + i); }}>Links</Button>
            <Button onClick={() => { for (let i = 0; i < 2000; i++) host.chat.draft("spam " + i); }}>Drafts</Button>
          </Card>
        );
      }
    `);
    const [bLinks, bDrafts] = collectV2ByTag(rFl.frame!.root, "Button");
    const lRes = rtFlood.dispatch(bLinks!.events!.click!);
    const dRes = rtFlood.dispatch(bDrafts!.events!.click!);
    expect(linkCalls).toBe(1);
    expect(draftCalls).toBe(1);
    expect(lRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);
    expect(dRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);
    rtFlood.dispose();
  });

  it("Round 3 #2: refuses evicted click replay after any silent timer callback or post-mount re-render", () => {
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });

    // 2A: Hidden module variable latched during snapshot re-render (0 -> 50 -> 0, tree identical)
    const poolA = new SandboxPool({ maxActive: 1 });
    const opsA: SharedOpRequest[] = [];
    const cardA = new SproutRuntime({
      messageId: "msg_r3_s2",
      scopeId: "r3_s2_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: poolA,
      snapshot: makeSnap(0, 1),
      callbacks: { onSharedOp: (op) => opsA.push(op) },
    });
    const fillerA = new SproutRuntime({
      messageId: "msg_r3_s2f",
      scopeId: "r3_s2f_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: poolA,
    });
    cardA.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      let armedBig = false;
      export default function Latched() {
        const c = useShared("count");
        if (c.value >= 50) armedBig = true;
        return <Card title="Latched"><Button onClick={() => c.add(armedBig ? 1000 : 1)}>Add</Button></Card>;
      }
    `);
    cardA.setViewerSnapshot(makeSnap(50, 2));
    const fSeen = cardA.setViewerSnapshot(makeSnap(0, 3))!;
    const btnSeen = findV2ByTag(fSeen.root, "Button")!;
    fillerA.updateSource(`export default function F() { return <Card title="F" />; }`);
    expect(cardA.hydrated).toBe(false);

    const clickA = cardA.dispatch(btnSeen.events!.click!);
    expect(clickA.replayed).toBe(false);
    expect(clickA.staleFrame).toBe(true);
    expect(opsA).toHaveLength(0);
    poolA.disposeAll();

    // 2B: Silent one-shot timer mutating module var or useRef (tick returns frame: null, count: 0, raf: false)
    for (const variant of ["module", "ref"] as const) {
      const poolB = new SandboxPool({ maxActive: 1 });
      const opsB: SharedOpRequest[] = [];
      const cardB = new SproutRuntime({
        messageId: `msg_r3_s6_${variant}`,
        scopeId: `r3_s6_${variant}_`,
        catalog: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: poolB,
        callbacks: { onSharedOp: (op) => opsB.push(op) },
      });
      const fillerB = new SproutRuntime({
        messageId: `msg_r3_s6f_${variant}`,
        scopeId: `r3_s6f_${variant}_`,
        catalog: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: poolB,
      });
      const body =
        variant === "module"
          ? `let step = 100;
             export default function SilentTimer() {
               const c = useShared("count");
               useEffect(() => { setTimeout(() => { step = 1; }, 10); }, []);
               return <Card title="T"><Button onClick={() => c.add(step)}>Add</Button></Card>;
             }`
          : `export default function SilentTimerRef() {
               const c = useShared("count");
               const step = useRef(100);
               useEffect(() => { setTimeout(() => { step.current = 1; }, 10); }, []);
               return <Card title="T"><Button onClick={() => c.add(step.current)}>Add</Button></Card>;
             }`;
      const r0 = cardB.updateSource(`
        export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
        ${body}
      `);
      const sched = cardB.schedule();
      const tickOut = cardB.tick((sched.nextAt ?? 0) + 5);
      expect(tickOut.frame).toBeNull();
      expect(cardB.schedule().count).toBe(0);

      const seenBtn = findV2ByTag(r0.frame!.root, "Button")!;
      fillerB.updateSource(`export default function F() { return <Card title="F" />; }`);
      expect(cardB.hydrated).toBe(false);

      const clickB = cardB.dispatch(seenBtn.events!.click!);
      expect(clickB.replayed, variant).toBe(false);
      expect(clickB.staleFrame, variant).toBe(true);
      expect(opsB, variant).toHaveLength(0);
      poolB.disposeAll();
    }
  });

  it("Round 3 #3 & Small #1: isolates throwing host callbacks per callback and stops flushing after dispose()", () => {
    // #3: Throwing on 1st of 3 `onSharedOp` callbacks must NOT throw out of `dispatch()` or drop remaining ops/openLink
    const wire: string[] = [];
    const links: string[] = [];
    const errorLogs: string[] = [];
    let invocations = 0;

    const rt = new SproutRuntime({
      messageId: "msg_r3_f1",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (w) => {
          invocations++;
          if (invocations === 1) throw new Error("transport hiccup");
          wire.push(w.opId);
        },
        onOpenLink: (u) => links.push(u),
        onLog: (lvl, msg) => {
          if (lvl === "error") errorLogs.push(msg);
        },
      },
    });
    const r0 = rt.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function Multi() {
        const c = useShared("count");
        return (
          <Card title="M">
            <Text>{c.value}</Text>
            <Button onClick={() => { c.add(1); c.add(1); c.add(1); host.openLink("https://example.com/"); }}>Go</Button>
          </Card>
        );
      }
    `);
    const goBtn = findV2ByTag(r0.frame!.root, "Button")!;
    const res = rt.dispatch(goBtn.events!.click!);
    expect(res.replayed).toBe(true);
    expect(res.error).toBeUndefined();
    expect(invocations).toBe(3);
    expect(wire).toHaveLength(2);
    expect(links).toEqual(["https://example.com/"]);
    expect(rt.getPendingOps()).toHaveLength(3);
    expect(res.diagnostics.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("transport hiccup"))).toBe(true);
    expect(errorLogs.some((m) => m.includes("transport hiccup"))).toBe(true);
    rt.dispose();

    // Small #1: `dispose()` called during `onSharedOp` stops remaining `onSharedOp` / `onLocalOpRejected` / `onOpenLink` / `onDraft` / `onDelayedRemoveQueued`
    const events: string[] = [];
    let rtDisp!: SproutRuntime;
    rtDisp = new SproutRuntime({
      messageId: "msg_r3_d4",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      delayedRemoveMs: 5_000,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [{ id: "i1", value: { text: "one" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" }],
          },
          count: { kind: "counter", value: 0, seq: 1 },
        },
      },
      callbacks: {
        onSharedOp: (w) => {
          events.push(`wire:${w.state}.${w.op.type}`);
          rtDisp.dispose();
        },
        onDelayedRemoveQueued: () => events.push("queued"),
        onDraft: () => events.push("draft"),
        onOpenLink: () => events.push("link"),
        onLocalOpRejected: () => events.push("rejected"),
      },
    });
    const rDisp = rtDisp.updateSource(`
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
        count: { kind: "counter", min: 0, max: 9, write: "channelMembers" },
      };
      export default function DispMidFlush() {
        const items = useShared("items");
        const c = useShared("count");
        return (
          <Card title="D">
            <Button onClick={() => {
              c.add(1);
              items.remove("i1");
              host.chat.draft("d");
              host.openLink("https://example.com/");
              c.add(100);
              c.add(1);
            }}>Go</Button>
          </Card>
        );
      }
    `);
    rtDisp.dispatch(findV2ByTag(rDisp.frame!.root, "Button")!.events!.click!);
    expect(events).toEqual(["wire:count.add", "wire:items.remove"]);
  });

  it("Round 3 #4: scoped rollback preserves authoritative host snapshot/confirm delivered via onLog when handler throws or hangs", () => {
    const snapT = (v: number, seq: number, tseq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        count: { kind: "counter", value: v, seq },
        title: { kind: "field", value: `T${tseq}`, seq: tseq, updatedBy: "u_bob" },
      },
    });

    for (const mode of ["throw", "hang"] as const) {
      for (const via of ["snapshot", "confirm"] as const) {
        const wire: SharedOpRequest[] = [];
        let rt!: SproutRuntime;
        rt = new SproutRuntime({
          messageId: `msg_r3_a_${mode}_${via}`,
          catalog: TEST_CATALOG,
          actor: AUTHOR_ACTOR,
          pool: null,
          budgetMs: 40,
          snapshot: snapT(5, 5, 2),
          callbacks: {
            onSharedOp: (w) => wire.push(w),
            onLog: (_lvl, m) => {
              if (m !== "deliver") return;
              if (via === "snapshot") rt.setViewerSnapshot(snapT(50, 9, 8));
              else rt.confirmSharedOp(wire[0]!.opId, snapT(50, 9, 8));
            },
          },
        });
        const r0 = rt.updateSource(`
          export const shared = {
            count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
            title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers", conflictMode: "ifSeq" },
          };
          export default function A() {
            const c = useShared("count");
            const t = useShared("title");
            return (
              <Card title="A">
                <Text>{c.value}</Text>
                <Button onClick={() => c.add(1)}>add</Button>
                <Button onClick={() => {
                  c.add(7);
                  console.log("deliver");
                  ${mode === "throw" ? 'throw new Error("boom");' : "while (true) {}"}
                }}>fail</Button>
                <Button onClick={() => t.set("new")}>title</Button>
              </Card>
            );
          }
        `);
        const [addBtn, failBtn, titleBtn] = collectV2ByTag(r0.frame!.root, "Button");
        rt.dispatch(addBtn!.events!.click!);
        expect(rt.projectedSnapshot.seq).toBe(5);
        expect(rt.getPendingOps()).toHaveLength(1);

        const failRes = rt.dispatch(failBtn!.events!.click!);
        expect(failRes.error?.code).toBe(mode === "throw" ? "RUNTIME_ERROR" : "INTERRUPTED");
        // The failing dispatch's own `c.add(7)` MUST be rolled back, while the host's authoritative
        // `seq=9, count=50, title.seq=8` (and confirm of the prior op) MUST survive!
        const expectedVal = via === "confirm" ? 50 : 51;
        const expectedPending = via === "confirm" ? 0 : 1;
        expect(rt.projectedSnapshot.seq, `${mode}.${via}`).toBe(9);
        expect((rt.projectedSnapshot.states.count as { value: number }).value, `${mode}.${via}`).toBe(expectedVal);
        expect(rt.getPendingOps(), `${mode}.${via}`).toHaveLength(expectedPending);

        if (mode === "throw") {
          expect(textContent(findV2ByTag(failRes.frame!.root, "Text")!)).toBe(String(expectedVal));
          rt.dispatch(titleBtn!.events!.click!);
          const lastWire = wire[wire.length - 1]!;
          expect(lastWire.state).toBe("title");
          expect(lastWire.ifSeq).toBe(8);
        } else {
          // After INTERRUPTED sandbox invalidation, re-hydrating reflects the authoritative seq 9 state.
          const rehyd = rt.dispatch(titleBtn!.events!.click!);
          expect(textContent(findV2ByTag(rehyd.frame!.root, "Text")!)).toBe(String(expectedVal));
        }
        rt.dispose();
      }
    }
  });

  it("Round 3 Small #2 (2d): coalesces local-echo confirmSharedOp inside onSharedOp and enforces total per-click CPU budget", () => {
    // Fast card emitting 16 ops with synchronous local-echo confirmSharedOp coalesces into ONE post-flush render!
    let serverFast = createInitialSnapshot({
      count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
    });
    let rendersFast = 0;
    let rtFast!: SproutRuntime;
    rtFast = new SproutRuntime({
      messageId: "msg_r3_2d_fast",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onSharedOp: (w) => {
          const applied = applySharedOp(rtFast.declaration.shared, serverFast, w, {
            ...AUTHOR_ACTOR,
            timestamp: 1,
          });
          if (applied.ok) {
            serverFast = applied.snapshot;
            rtFast.confirmSharedOp(
              w.opId,
              projectSnapshotForViewer(rtFast.declaration.shared, serverFast, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
        onLog: (_lvl, m) => {
          if (m === "render") rendersFast++;
        },
      },
    });
    const rFast0 = rtFast.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      export default function FastEcho() {
        const c = useShared("count");
        console.log("render");
        return (
          <Card title="F">
            <Text>{c.value}/{c.pending ? "p" : "c"}</Text>
            <Button onClick={() => { for (let i = 0; i < 16; i++) c.add(1); }}>Go</Button>
          </Card>
        );
      }
    `);
    rendersFast = 0;
    const fastRes = rtFast.dispatch(findV2ByTag(rFast0.frame!.root, "Button")!.events!.click!);
    expect(fastRes.error).toBeUndefined();
    expect(rtFast.getPendingOps()).toHaveLength(0);
    expect(textContent(findV2ByTag(fastRes.frame!.root, "Text")!)).toBe("16/c");
    // 1 optimistic render + 1 coalesced post-flush render = 2 total (NOT 17!).
    expect(rendersFast).toBe(2);
    rtFast.dispose();

    // Slow-render card (30ms per render) with 16 local-echo ops coalesces 17 renders down to 2 (~60ms, NOT 541ms!)
    // without falsely interrupting or invalidating a live sandbox whose per-phase render is under budgetMs.
    let serverSlow = createInitialSnapshot({
      count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
    });
    let slowRenders = 0;
    let rtSlow!: SproutRuntime;
    rtSlow = new SproutRuntime({
      messageId: "msg_r3_2d_slow",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onLog: (_lvl, m) => {
          if (m === "render") slowRenders++;
        },
        onSharedOp: (w) => {
          const applied = applySharedOp(rtSlow.declaration.shared, serverSlow, w, {
            ...AUTHOR_ACTOR,
            timestamp: 1,
          });
          if (applied.ok) {
            serverSlow = applied.snapshot;
            rtSlow.confirmSharedOp(
              w.opId,
              projectSnapshotForViewer(rtSlow.declaration.shared, serverSlow, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
      },
    });
    const rSlow0 = rtSlow.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      let first = true;
      export default function SlowEcho() {
        const c = useShared("count");
        if (!first) { const t = Date.now(); while (Date.now() - t < 20) {} }
        first = false;
        console.log("render");
        return (
          <Card title="S">
            <Text>{c.value}</Text>
            <Button onClick={() => { for (let i = 0; i < 16; i++) c.add(1); }}>Go</Button>
          </Card>
        );
      }
    `);
    slowRenders = 0;
    const slowRes = rtSlow.dispatch(findV2ByTag(rSlow0.frame!.root, "Button")!.events!.click!);
    expect(slowRes.error).toBeUndefined();
    expect(slowRenders).toBe(2);
    expect(rtSlow.hydrated).toBe(true);
    expect(rtSlow.getPendingOps()).toHaveLength(0);
    rtSlow.dispose();
  });

  it("Round 4 #2, #3, #4, #5: per-phase rehydrate/echo budgets, tick catch guard, exotic thrown values, and mid-flush eviction", () => {
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });

    // #2A: Re-hydration load + render + handler each get their own `budgetMs` (matching initial `updateSource`),
    //      so an evicted card with L=120ms + R=120ms under budgetMs=180ms NEVER permanently bricks!
    const pool2 = new SandboxPool({ maxActive: 1 });
    const ops2: SharedOpRequest[] = [];
    const card2 = new SproutRuntime({
      messageId: "msg_r4_b1",
      scopeId: "r4_b1_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool2,
      budgetMs: 180,
      callbacks: { onSharedOp: (op) => ops2.push(op) },
    });
    const filler2 = new SproutRuntime({
      messageId: "msg_r4_b1f",
      scopeId: "r4_b1f_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool2,
    });
    const r2Init = card2.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      const burn = (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) {} };
      burn(110);
      export default function Heavy() {
        const c = useShared("count");
        burn(110);
        return <Card title="H"><Text>{c.value}</Text><Button onClick={() => c.add(1)}>Add</Button></Card>;
      }
    `);
    expect(r2Init.error).toBeUndefined();
    filler2.updateSource(`export default function F() { return <Card title="F" />; }`);
    expect(card2.hydrated).toBe(false);

    const r2Click = card2.dispatch(findV2ByTag(r2Init.frame!.root, "Button")!.events!.click!);
    expect(r2Click.error).toBeUndefined();
    expect(r2Click.replayed).toBe(true);
    expect(card2.hydrated).toBe(true);
    expect(ops2).toHaveLength(1);
    pool2.disposeAll();

    // #2B: Local-echo confirm render (H=60ms + R=90ms + echo R=90ms under budgetMs=200ms) succeeds & preserves useState!
    let srv2b = 0;
    let rt2b!: SproutRuntime;
    rt2b = new SproutRuntime({
      messageId: "msg_r4_b3",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 200,
      snapshot: makeSnap(0, 1),
      callbacks: {
        onSharedOp: (w) => {
          srv2b += 1;
          rt2b.confirmSharedOp(w.opId, makeSnap(srv2b, 1 + srv2b));
        },
      },
    });
    const r2bInit = rt2b.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      const burn = (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) {} };
      export default function EchoState() {
        const c = useShared("count");
        const [n, setN] = useState(0);
        burn(85);
        return <Card title="E"><Text>{c.value}/{n}</Text><Button onClick={() => { burn(55); setN(n + 1); c.add(1); }}>Go</Button></Card>;
      }
    `);
    const r2bClick1 = rt2b.dispatch(findV2ByTag(r2bInit.frame!.root, "Button")!.events!.click!);
    expect(r2bClick1.error).toBeUndefined();
    expect(rt2b.hydrated).toBe(true);
    expect(textContent(findV2ByTag(r2bClick1.frame!.root, "Text")!)).toBe("1/1");
    const r2bClick2 = rt2b.dispatch(findV2ByTag(rt2b.frame!.root, "Button")!.events!.click!);
    expect(r2bClick2.error).toBeUndefined();
    expect(textContent(findV2ByTag(r2bClick2.frame!.root, "Text")!)).toBe("2/2");
    rt2b.dispose();

    // #3: Timer callback mutates hidden module var and triggers a throwing re-render -> catch must set replay guard!
    const pool3 = new SandboxPool({ maxActive: 1 });
    const ops3: SharedOpRequest[] = [];
    const card3 = new SproutRuntime({
      messageId: "msg_r4_g3",
      scopeId: "r4_g3_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool3,
      callbacks: { onSharedOp: (op) => ops3.push(op) },
    });
    const filler3 = new SproutRuntime({
      messageId: "msg_r4_g3f",
      scopeId: "r4_g3f_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool3,
    });
    const r3Init = card3.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      let step = 100;
      let boom = false;
      export default function ThrowTick() {
        const c = useShared("count");
        const [, setN] = useState(0);
        useEffect(() => { setTimeout(() => { step = 1; boom = true; setN(1); }, 10); }, []);
        if (boom) { boom = false; throw new Error("transient render error"); }
        return <Card title="G3"><Button onClick={() => c.add(step)}>Add</Button></Card>;
      }
    `);
    const s3 = card3.schedule();
    card3.tick((s3.nextAt ?? 0) + 5);
    filler3.updateSource(`export default function F() { return <Card title="F" />; }`);
    const r3Click = card3.dispatch(findV2ByTag(r3Init.frame!.root, "Button")!.events!.click!);
    expect(r3Click.replayed).toBe(false);
    expect(r3Click.staleFrame).toBe(true);
    expect(ops3).toHaveLength(0);
    pool3.disposeAll();

    // #4: Host callback throwing unprintable values (`Object.create(null)`, throwing `toString`, throwing `message` getter, throwing `Proxy`)
    const exoticFactories: Array<() => unknown> = [
      () => Object.create(null),
      () => ({ toString() { throw new Error("ts"); } }),
      () => {
        const e = new Error("x");
        Object.defineProperty(e, "message", { get() { throw new Error("mg"); } });
        return e;
      },
      () =>
        new Proxy(
          {},
          {
            get() { throw new Error("px"); },
            getPrototypeOf() { throw new Error("gp"); },
          },
        ),
    ];
    for (const makeErr of exoticFactories) {
      let calls = 0;
      let srv = 0;
      let rt4!: SproutRuntime;
      rt4 = new SproutRuntime({
        messageId: "msg_r4_c1",
        catalog: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: null,
        snapshot: makeSnap(0, 1),
        callbacks: {
          onSharedOp: (w) => {
            calls++;
            srv++;
            rt4.confirmSharedOp(w.opId, makeSnap(srv, 1 + calls));
            if (calls === 1) throw makeErr();
          },
        },
      });
      const r4Init = rt4.updateSource(`
        export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
        export default function Exotic() {
          const c = useShared("count");
          return <Card title="C1"><Text>{c.value}</Text><Button onClick={() => { c.add(1); c.add(1); c.add(1); }}>Go</Button></Card>;
        }
      `);
      const r4Disp = rt4.dispatch(findV2ByTag(r4Init.frame!.root, "Button")!.events!.click!);
      expect(calls).toBe(3);
      expect(rt4.getPendingOps()).toHaveLength(0);
      expect(textContent(findV2ByTag(r4Disp.frame!.root, "Text")!)).toBe("3");
      expect(r4Disp.diagnostics.some((d) => d.code === "RUNTIME_ERROR")).toBe(true);
      rt4.dispose();
    }

    // #5: Eviction during `onSharedOp` after `confirmSharedOp` clears deferred sync and flags `staleFrame`!
    const pool5 = new SandboxPool({ maxActive: 1 });
    let srv5 = 0;
    const other5 = new SproutRuntime({
      messageId: "msg_r4_pf1_o",
      scopeId: "r4_pf1_o_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool5,
    });
    let rt5!: SproutRuntime;
    rt5 = new SproutRuntime({
      messageId: "msg_r4_pf1",
      scopeId: "r4_pf1_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool5,
      snapshot: makeSnap(0, 1),
      callbacks: {
        onSharedOp: (w) => {
          srv5 += 1;
          rt5.confirmSharedOp(w.opId, makeSnap(srv5, 1 + srv5));
          other5.updateSource(`export default function F() { return <Card title="F" />; }`);
        },
      },
    });
    const r5Init = rt5.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function PF() {
        const c = useShared("count");
        return <Card title="PF"><Text>{c.value}|{c.pending ? "pending" : "settled"}</Text><Button onClick={() => c.add(1)}>Add</Button></Card>;
      }
    `);
    const r5Disp = rt5.dispatch(findV2ByTag(r5Init.frame!.root, "Button")!.events!.click!);
    expect(r5Disp.replayed).toBe(true);
    expect(r5Disp.staleFrame).toBe(true);
    expect(rt5.hydrated).toBe(false);
    expect(rt5.getPendingOps()).toHaveLength(0);
    const r5Next = rt5.dispatch(findV2ByTag(rt5.frame!.root, "Button")!.events!.click!);
    expect(r5Next.replayed).toBe(false);
    expect(r5Next.staleFrame).toBe(true);
    expect(textContent(findV2ByTag(r5Next.frame!.root, "Text")!)).toBe("1|settled");
    pool5.disposeAll();
  });

  it("supports cancelPendingOp, clearStateFeedback, and host-only submitHostOp for retries and conflicts", () => {
    const emitted: SharedOpRequest[] = [];
    const rt = new SproutRuntime({
      messageId: "msg_host_helpers",
      scopeId: "host_helpers_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (wire) => emitted.push(wire),
      },
    });
    const init = rt.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Draft", write: "channelMembers", conflictMode: "ifSeq" },
        phase: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" }, locks: { closed: ["title"] } }
      };
      export default function App() {
        const t = useShared("title");
        const p = useShared("phase");
        return (
          <Card title="H">
            <Text>{t.value}|{t.pending ? "P" : "S"}|{t.lastError ?? "none"}|{t.conflict ? "C" : "ok"}|{p.pending ? "SP" : "SS"}</Text>
            <Button onClick={() => t.set("Updated")}>Edit</Button>
            <Button onClick={() => p.advance("closed")}>Close</Button>
          </Card>
        );
      }
    `);

    const btns = (init.frame!.root[0] as { children?: unknown[] }).children!.filter(
      (n): n is { tag: string; events?: Record<string, string> } =>
        typeof n === "object" && n !== null && (n as { tag?: string }).tag === "Button",
    );
    const editBtn = btns[0]!;
    const closeBtn = btns[1]!;

    // 1. Cancel irreversible stage op cleanly with zero lastError
    const closeDisp = rt.dispatch(closeBtn.events!.click!);
    expect(textContent(findV2ByTag(closeDisp.frame!.root, "Text")!)).toBe("Draft|S|none|ok|SP");
    const cancelledFrame = rt.cancelPendingOp(emitted[0]!.opId);
    expect(cancelledFrame).not.toBeNull();
    expect(textContent(findV2ByTag(cancelledFrame!.root, "Text")!)).toBe("Draft|S|none|ok|SS");
    expect(rt.getPendingOps()).toHaveLength(0);

    // 2. Field conflict -> clearStateFeedback ("Use theirs") and submitHostOp ("Keep mine")
    const editDisp = rt.dispatch(editBtn.events!.click!);
    expect(textContent(findV2ByTag(editDisp.frame!.root, "Text")!)).toBe("Updated|P|none|ok|SS");
    const editOp = emitted[1]!;

    const rejected = rt.rejectSharedOp(editOp.opId, "conflict", undefined, {
      currentSeq: 2,
      currentValue: "Alice Edit",
      updatedBy: "alice",
    });
    expect(textContent(findV2ByTag(rejected!.root, "Text")!)).toBe("Draft|S|conflict|C|SS");

    const cleared = rt.clearStateFeedback("title");
    expect(textContent(findV2ByTag(cleared!.root, "Text")!)).toBe("Draft|S|none|ok|SS");

    // Advance confirmed snapshot to seq 2, then resubmit "Keep mine" via submitHostOp with ifSeq=2
    rt.setViewerSnapshot({
      protocolVersion: 2,
      seq: 2,
      lockedStates: [],
      states: {
        title: { kind: "field", value: "Alice Edit", seq: 2, updatedBy: "alice" },
        phase: { kind: "stage", current: "open", seq: 0, updatedBy: null },
      },
    });
    const retryRes = rt.submitHostOp({ ...editOp, opId: "retry_keep_mine", ifSeq: 2 });
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(retryRes.wireOp.opId).toBe("retry_keep_mine");
      expect(retryRes.wireOp.ifSeq).toBe(2);
      expect(textContent(findV2ByTag(retryRes.frame!.root, "Text")!)).toBe("Updated|P|none|ok|SS");
    }

    // Locking the stage rejects any subsequent host retry via protocol validation
    rt.cancelPendingOp("retry_keep_mine");
    rt.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: ["title"],
      states: {
        title: { kind: "field", value: "Alice Edit", seq: 2, updatedBy: "alice" },
        phase: { kind: "stage", current: "closed", seq: 3, updatedBy: "author" },
      },
    });
    const lockedRetry = rt.submitHostOp({ ...editOp, opId: "retry_after_lock", ifSeq: 2 });
    expect(lockedRetry.ok).toBe(false);
    if (!lockedRetry.ok) {
      expect(lockedRetry.rejection.code).toBe("stage_locked");
    }
    rt.dispose();
  });

  it("rejects >256-key maps with TREE_LIMIT diagnostics consistently with protocol validator and survives revoked/sparse proxies", () => {
    const mkMap = (n: number, val: unknown = "v") => {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) o[`k${i}`] = val;
      return o;
    };
    const opts = {
      catalog: TEST_CATALOG,
      catalogVersion: "raft-ui@1",
      stateSeq: 0,
      scopeId: "s_k256_",
      pendingStates: [] as const,
      pendingNodeIds: [] as const,
      lockedStates: [] as const,
    };

    const propsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "p1", tag: "Text", props: mkMap(300), children: ["hi"] }] },
      opts,
    );
    expect(propsOver.root).toEqual([]);
    expect(propsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    const eventsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "e1", tag: "Button", events: mkMap(300, "h1"), children: ["go"] }] },
      opts,
    );
    expect(eventsOver.root).toEqual([]);
    expect(eventsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    const slotsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "s1", tag: "Card", slots: mkMap(300, []), children: ["body"] }] },
      opts,
    );
    expect(slotsOver.root).toEqual([]);
    expect(slotsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    // Revoked proxies and 4B sparse arrays never throw or hang
    const rev = Proxy.revocable({ id: "r", tag: "Card" }, {});
    rev.revoke();
    const revArr = Proxy.revocable([] as unknown[], {});
    revArr.revoke();
    const sparse: unknown[] = [];
    sparse.length = 4_294_967_295;
    expect(sanitizeV2Frame({ revision: 1, root: [rev.proxy] }, opts).root).toEqual([]);
    expect(sanitizeV2Frame({ revision: 1, root: [{ id: "a", tag: "Card", children: revArr.proxy }] }, opts).root).toHaveLength(1);
    const t0 = performance.now();
    sanitizeV2Frame({ revision: 1, root: [{ id: "a", tag: "Card", children: sparse }] }, opts);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("supports Phase 1D HTML/CSS/SVG + inline PNG + catalog style/className while blocking unsafe tags/CSS/resources", () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const src = `
      export default function HtmlCssCard() {
        const [val, setVal] = useState("hello");
        return (
          <Card title="Styled" className="outer" style={{ borderRadius: 14, viewTransitionName: "root" }}>
            <style>{\`
              :root { --chip: #2563eb; }
              .hero { color: var(--chip); animation: pop 1s ease; }
              #target { padding: 8px; anchor-name: --bad; }
              @keyframes pop { from { opacity: 0; } to { opacity: 1; } }
              @import url("https://evil.test/a.css");
            \`}</style>
            <div id="target" className="hero" popover="auto" style={{ display: "grid", gap: 6, backgroundImage: "url(https://evil.test/x.png)" }}>
              <label htmlFor="target">Field</label>
              <a href="#target">Jump</a>
              <input type="text" value={val} onChange={(e) => setVal(e.value ?? "")} />
              <input type="password" placeholder="blocked" />
              <dialog open>Modal spoof</dialog>
              <title>Document title hijack</title>
              <img src="${TINY_PNG}" alt="inline ok" width={1} height={1} />
              <img src="https://evil.test/blocked.png" alt="Blocked photo" />
              <svg viewBox="0 0 24 24">
                <defs><g id="ic"><circle cx={12} cy={12} r={8} /></g></defs>
                <title>SVG accessible title</title>
                <use href="#ic" fill="currentColor" />
              </svg>
            </div>
          </Card>
        );
      }
    `;

    const rt = new SproutRuntime({
      messageId: "msg_html_css_1d",
      scopeId: "s1d_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const res = rt.updateSource(src);
    expect(res.error).toBeUndefined();
    expect(res.frame).not.toBeNull();

    // Emitted VNode tree MUST pass protocol `validateVNodeTree` cleanly
    for (const node of res.frame!.root) {
      const check = validateVNodeTree(node, TEST_CATALOG);
      expect(check, JSON.stringify(check.diagnostics)).toEqual({ ok: true, diagnostics: [] });
    }

    // Diagnostics record blocked password input, dialog, stray title, popover, forbidden CSS, and blocked image
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("password"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("dialog"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("title"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "PROP_DROPPED" && d.message.includes("popover"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "STYLE_DROPPED")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "RESOURCE_BLOCKED")).toBe(true);

    // Card custom className + sanitized style (viewTransitionName dropped, borderRadius kept)
    const card = findV2ByTag(res.frame!.root, "Card")!;
    expect(card.props?.className).toBe("outer");
    expect(card.props?.style).toEqual({ borderRadius: 14 });

    // `<style>` sanitized (no @import / anchor-name), `#target` consistently scoped with HTML id/htmlFor/href
    const styleEl = findV2ByTag(res.frame!.root, "style")!;
    const cssText = textContent(styleEl);
    expect(cssText).toContain("#s1d_target{padding:8px}");
    expect(cssText).not.toContain("@import");
    expect(cssText).not.toContain("anchor-name");

    const divEl = findV2ByTag(res.frame!.root, "div")!;
    expect(divEl.props?.id).toBe("s1d_target");
    expect(divEl.props?.popover).toBeUndefined();
    expect(divEl.props?.style).toEqual({ display: "grid", gap: 6 });
    expect(findV2ByTag(res.frame!.root, "label")!.props?.htmlFor).toBe("s1d_target");
    expect(findV2ByTag(res.frame!.root, "a")!.props?.href).toBe("#s1d_target");

    // Inline PNG survived; blocked external image degraded to accessible `<span role="img" aria-label="...">`
    const imgs = collectV2ByTag(res.frame!.root, "img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.props?.src).toBe(TINY_PNG);
    const spans = collectV2ByTag(res.frame!.root, "span");
    expect(spans.some((s) => s.props?.role === "img" && s.props?.["aria-label"] === "Blocked photo")).toBe(true);

    // `<dialog>` and `<input type="password">` dropped; `<title>` inside `<svg>` + `<use href="#s1d_ic">` kept
    expect(findV2ByTag(res.frame!.root, "dialog")).toBeNull();
    const inputs = collectV2ByTag(res.frame!.root, "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.props?.type).toBe("text");
    expect(findV2ByTag(res.frame!.root, "title")).toBeDefined();
    expect(findV2ByTag(res.frame!.root, "use")!.props?.href).toBe("#s1d_ic");

    rt.dispose();

    // Host-configured `resolveResource` + `resourcePolicy` allows approved external image origin
    const rtWithResolver = new SproutRuntime({
      messageId: "msg_html_img_resolver",
      scopeId: "s1r_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      resolveResource: (url) => (url.startsWith("https://cdn.raft.build/") ? url : null),
      resourcePolicy: { origins: ["https://cdn.raft.build"] },
    });
    const imgRes = rtWithResolver.updateSource(`
      export default function ImgCard() {
        return (
          <div>
            <img src="https://cdn.raft.build/ok.png" alt="ok" />
            <img src="https://evil.test/no.png" alt="no" />
          </div>
        );
      }
    `);
    expect(imgRes.error).toBeUndefined();
    const allowedImgs = collectV2ByTag(imgRes.frame!.root, "img");
    expect(allowedImgs).toHaveLength(1);
    expect(allowedImgs[0]!.props?.src).toBe("https://cdn.raft.build/ok.png");
    rtWithResolver.dispose();

    // Round-2 security regressions in QuickJS end-to-end:
    // - `<form name="getElementById">` / `<img name="createElement">` dropped; radio `name` scoped
    // - `View-Transition-Name`, `WebkitTextSecurity`, `appearance: base-select`, `::picker(select)`, `"/*" url(...)` blocked
    // - 7-layer SVG `<use>` billion-laughs bomb pruned with `TREE_LIMIT` and passes `validateVNodeTree`
    // - Throwing `resolveResource` caught cleanly without crashing `sanitizeV2Frame`
    const rtSec = new SproutRuntime({
      messageId: "msg_r2_sec",
      scopeId: "sr2_",
      catalog: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      resolveResource: () => {
        throw new Error("boom-resolver");
      },
    });
    const secRes = rtSec.updateSource(`
      export default function SecProbe() {
        const defs = [<g key="l0" id="l0"><rect width={1} height={1} /></g>];
        for (let d = 1; d <= 5; d++) {
          const uses = [];
          for (let k = 0; k < 5; k++) uses.push(<use key={k} href={"#l" + (d - 1)} />);
          defs.push(<g key={"l" + d} id={"l" + d}>{uses}</g>);
        }
        return (
          <div>
            <style>{\`
              select, ::picker(select) { appearance: base-select; }
              li::before { content: "\\\\2f*" url(http://127.0.0.1:9/x.png); }
              a { View-Transition-Name: pwn; -webkit-line-clamp: 2; color: red; }
            \`}</style>
            <form name="getElementById">
              <img name="createElement" src="${TINY_PNG}" alt="ok" />
              <img src="https://cdn.raft.build/boom.png" alt="fallback" />
              <input type="radio" name="plan" />
              <input type="text" style={{ WebkitTextSecurity: "disc", listStyle: '"/*" url(http://127.0.0.1:9/z.png)' }} />
            </form>
            <svg viewBox="0 0 10 10">
              <defs>{defs}</defs>
              <use href="#l5" />
            </svg>
          </div>
        );
      }
    `);
    expect(secRes.error).toBeUndefined();
    expect(validateVNodeTree(secRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const secStyle = textContent(findV2ByTag(secRes.frame!.root, "style")!);
    expect(secStyle).toContain("-webkit-line-clamp:2");
    expect(secStyle).not.toContain("base-select");
    expect(secStyle).not.toContain("picker");
    expect(secStyle).not.toContain("127.0.0.1");
    expect(secStyle.toLowerCase()).not.toContain("view-transition");
    expect(findV2ByTag(secRes.frame!.root, "form")!.props?.name).toBeUndefined();
    expect(findV2ByTag(secRes.frame!.root, "img")!.props?.name).toBeUndefined();
    expect(collectV2ByTag(secRes.frame!.root, "input")[0]!.props?.name).toBe("sr2_plan");
    expect(collectV2ByTag(secRes.frame!.root, "input")[1]!.props?.style).toBeUndefined();
    // All nested `<use>` bombs pruned, keeping only safe leaf `<use href="#sr2_l0">`
    const survivingUses = collectV2ByTag(secRes.frame!.root, "use");
    expect(survivingUses.every((u) => u.props?.href === "#sr2_l0")).toBe(true);
    expect(secRes.diagnostics.some((d) => d.code === "TREE_LIMIT" && d.message.includes("<use>"))).toBe(true);
    rtSec.dispose();

    // Round-2 review regressions:
    // - `<div cite="https://...">` dropped to maintain sanitizer/validator parity
    // - Nested `<form>` inside `<form>` dropped
    // - Decoy duplicate IDs, forged `h_<16-hex>` IDs, and depth>1 marker/mask/pattern chains cleaned
    // - `<style>` `[name=]`/`#id`/`[for=]`/`[href="#q"]` scoped identically to sanitized HTML attrs
    const rtR2 = new SproutRuntime({
      messageId: "r2_sec",
      catalog: TEST_CATALOG,
      catalogVersion: "raft-ui@1",
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "k_",
    });
    const r2Res = rtR2.updateSource(`
      export default function R2Sec() {
        return (
          <div cite="https://example.com">
            <style>{\`input[name="plan"]{color:red} #q{color:blue} label[for=q]{color:green} a[href="#q"]{color:teal}\`}</style>
            <input type="radio" name="plan" id="q" />
            <label htmlFor="q">Q</label>
            <a href="#q">Jump</a>
            <form>
              <p><form><input type="text" name="nested" /></form></p>
            </form>
            <Card title="decoy"><svg><g id="dup" /></svg></Card>
            <svg viewBox="0 0 10 10">
              <defs>
                <g id="dup"><circle r="1" /></g>
                <marker id="m1"><path d="M0 0" markerMid="url(#m2)" /></marker>
                <marker id="m2"><path d="M0 0" /></marker>
              </defs>
              <use href="#dup" />
              <path d="M0 0" markerMid="url(#m1)" />
            </svg>
          </div>
        );
      }
    `);
    expect(r2Res.error).toBeUndefined();
    expect(validateVNodeTree(r2Res.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    expect((r2Res.frame!.root[0] as ProtocolVElement).props?.cite).toBeUndefined();
    expect(collectV2ByTag(r2Res.frame!.root, "form")).toHaveLength(1);
    // Keep-first duplicate `id`: first `<g id="k_dup">` stays, second `<g>` has its `id` stripped so decoy bomb cannot resolve to it; `<marker>` removed
    expect(collectV2ByTag(r2Res.frame!.root, "marker")).toHaveLength(0);
    const gs = collectV2ByTag(r2Res.frame!.root, "g");
    expect(gs.filter((g) => g.props?.id === "k_dup")).toHaveLength(1);
    expect(gs[1]?.props?.id).toBeUndefined();
    const r2Style = textContent(findV2ByTag(r2Res.frame!.root, "style")!);
    expect(r2Style).toContain('input[name="k_plan"]');
    expect(r2Style).toContain("#k_q");
    expect(r2Style).toContain("label[for=k_q]");
    expect(r2Style).toContain('a[href="#k_q"]');
    rtR2.dispose();
  });

  it("Round-3 sanitizer regressions: rejects FNV-colliding overlong IDs without hashing, keeps first duplicate Figma gradient, drops pattern/mask/marker & inline trim bypasses, caps path/fan-out", async () => {
    await initEngine();
    const fnvA = `${"a".repeat(52)}XF_QJqIVclK`;
    const fnvB = `${"a".repeat(52)}pFkD2alFtyM`;
    const rtR3 = new SproutRuntime({
      messageId: "r3_sec",
      catalog: TEST_CATALOG,
      catalogVersion: "raft-ui@1",
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "spv2_1_",
    });
    const r3Res = rtR3.updateSource(`
      export default function R3Sec() {
        const chartPath = "M0 0 " + "L1 1 ".repeat(1100);
        const hugePath = "M0 0 " + "L1 1 ".repeat(3500);
        return (
          <div style={{ backgroundImage: "\\u00A0url(\\"http://evil.test/x\\")", ["view-transitionName"]: "hero", ["webkit-text-security"]: "disc", ["--tw-ring-inset"]: " ", color: "red" }}>
            <svg viewBox="0 0 24 24">
              <defs>
                <linearGradient id="paint0"><stop offset="0" stopColor="red" /></linearGradient>
                <g id="${fnvA}"><circle r="1" /></g>
                <g id="${fnvB}"><circle r="2" /></g>
                <pattern id="pat"><rect width="2" height="2" /></pattern>
                <mask id="msk"><rect width="2" height="2" /></mask>
                <clipPath id="badTextClip"><text>boom</text></clipPath>
              </defs>
              <rect fill="url(#paint0)" clipPath="url(#badTextClip)" />
              <use href="#${fnvB}" />
              <path d={hugePath} strokeDasharray="0.001" strokeDashoffset="2" />
              <path d={chartPath} strokeDasharray="4 2" />
            </svg>
            <svg viewBox="0 0 24 24">
              <defs>
                <linearGradient id="paint0"><stop offset="0" stopColor="blue" /></linearGradient>
              </defs>
              <rect fill="url(#paint0)" />
            </svg>
          </div>
        );
      }
    `);
    expect(r3Res.error).toBeUndefined();
    expect(validateVNodeTree(r3Res.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const rootStyle = (r3Res.frame!.root[0] as ProtocolVElement).props?.style as Record<string, unknown>;
    expect(rootStyle.backgroundImage).toBeUndefined();
    expect(rootStyle["view-transitionName"]).toBeUndefined();
    expect(rootStyle["webkit-text-security"]).toBeUndefined();
    expect(rootStyle.WebkitTextSecurity).toBeUndefined();
    expect(rootStyle["--tw-ring-inset"]).toBe(" ");
    expect(rootStyle.color).toBe("red");
    // Overlong IDs (`spv2_1_` + 63 > 64) dropped with zero hashing; `<use>` referencing them dropped
    expect(collectV2ByTag(r3Res.frame!.root, "use")).toHaveLength(0);
    expect(collectV2ByTag(r3Res.frame!.root, "pattern")).toHaveLength(0);
    expect(collectV2ByTag(r3Res.frame!.root, "mask")).toHaveLength(0);
    // Overlong `<path d>` (>16 KB) & SVG `strokeDasharray`/`strokeDashoffset` dropped; 5.5 KB chart path preserved
    const paths = collectV2ByTag(r3Res.frame!.root, "path");
    expect(paths[0]?.props?.d).toBeUndefined();
    expect(paths[0]?.props?.strokeDasharray).toBeUndefined();
    expect(paths[0]?.props?.strokeDashoffset).toBeUndefined();
    expect(typeof paths[1]?.props?.d).toBe("string");
    expect(paths[1]?.props?.strokeDasharray).toBeUndefined();
    // `<clipPath>` containing `<text>` is rejected so `clipPath="url(#badTextClip)"` is stripped
    expect(collectV2ByTag(r3Res.frame!.root, "rect")[0]?.props?.clipPath).toBeUndefined();
    // Dual Figma icons: first `<linearGradient id="spv2_1_paint0">` kept, second stripped; both `<rect fill="url(#spv2_1_paint0)">` kept
    const grads = collectV2ByTag(r3Res.frame!.root, "linearGradient");
    expect(grads).toHaveLength(2);
    expect(grads[0]?.props?.id).toBe("spv2_1_paint0");
    expect(grads[1]?.props?.id).toBeUndefined();
    expect(collectV2ByTag(r3Res.frame!.root, "rect").filter((r) => r.props?.fill === "url(#spv2_1_paint0)")).toHaveLength(2);
    rtR3.dispose();

    // PR 2a: card-wide 1,024-char CSS shape budget enforced across separate `<style>` blocks & inline `style` objects
    const rtShape = new SproutRuntime({
      messageId: "m_shape_cardwide",
      catalog: TEST_CATALOG,
      catalogVersion: "test@1",
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const seg200 = `M0 0${" L1 1".repeat(38)}`;
    const shapeRes = rtShape.updateSource(`
      export default function CardWideShapeCap() {
        const p = 'path("${seg200}")';
        return (
          <div>
            <style>{'.a{clip-path:' + p + '}'}</style>
            <style>{'.b{clip-path:' + p + '}'}</style>
            <style>{'.c{clip-path:' + p + '}'}</style>
            <div style={{ clipPath: p, color: "red" }} />
            <div style={{ clipPath: p, color: "green" }} />
            <div style={{ clipPath: p, color: "blue" }} />
          </div>
        );
      }
    `);
    expect(shapeRes.error).toBeUndefined();
    expect(validateVNodeTree(shapeRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    // First 5 shapes fit (5 * ~197 = 985 <= 1,024); 6th exceeds card-wide budget and is dropped while `color: "blue"` survives
    const innerDivs = (shapeRes.frame!.root[0] as ProtocolVElement).children!.filter(
      (c): c is ProtocolVElement => typeof c !== "string" && c.tag === "div",
    );
    expect((innerDivs[0]?.props?.style as Record<string, unknown>)?.clipPath).toBeDefined();
    expect((innerDivs[1]?.props?.style as Record<string, unknown>)?.clipPath).toBeDefined();
    expect((innerDivs[2]?.props?.style as Record<string, unknown>)?.clipPath).toBeUndefined();
    expect((innerDivs[2]?.props?.style as Record<string, unknown>)?.color).toBe("blue");
    expect(shapeRes.diagnostics.some((d) => d.code === "STYLE_DROPPED")).toBe(true);
    rtShape.dispose();

    // PR 2a R2: reserved `ctl_` ID prefix stripped from author DOM & CSS while non-reserved `ctlbox` survives
    const rtCtl = new SproutRuntime({
      messageId: "m_ctl_reserved",
      catalog: TEST_CATALOG,
      catalogVersion: "test@1",
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const ctlRes = rtCtl.updateSource(`
      export default function CtlIdCard() {
        return (
          <div>
            <style>{"#ctl_R_p{color:red} #ctlbox{color:green}"}</style>
            <div id="ctl_R_p">decoy</div>
            <label htmlFor="ctl_R_p">lbl</label>
            <div id="ctlbox">ok</div>
          </div>
        );
      }
    `);
    expect(ctlRes.error).toBeUndefined();
    expect(validateVNodeTree(ctlRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const ctlDivs = collectV2ByTag(ctlRes.frame!.root, "div").filter((n) => n.children?.[0] === "decoy" || n.children?.[0] === "ok");
    expect(ctlDivs[0]?.props?.id).toBeUndefined();
    expect(ctlDivs[1]?.props?.id).toMatch(/^spv2_\d+_ctlbox$/);
    expect(collectV2ByTag(ctlRes.frame!.root, "label")[0]?.props?.htmlFor).toBeUndefined();
    const ctlStyle = collectV2ByTag(ctlRes.frame!.root, "style")[0]?.children?.[0] as string;
    expect(ctlStyle).not.toContain("ctl_R_p");
    expect(ctlStyle).toContain("ctlbox");
    rtCtl.dispose();

    // Mixed-case tag and attribute bypass attempts are strictly blocked/dropped under V2 allowlists
    const rtCase = new SproutRuntime({
      messageId: "m_mixed_case",
      catalog: TEST_CATALOG,
      catalogVersion: "test@1",
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const caseRes = rtCase.updateSource(`
      export default function MixedCaseBypass() {
        return (
          <div id="hero">
            {React.createElement("sTyle", null, "body { display: none; }")}
            {React.createElement("iMg", { SRC: "https://evil.test/leak.png", ALT: "blocked-mixed" })}
            {React.createElement("a", { HREF: "javascript:alert(1)" }, "bad")}
            {React.createElement("button", { FormAction: "https://evil.test/steal" }, "btn")}
            {React.createElement("aNimate", { attributeName: "HREF", to: "https://evil.test" })}
          </div>
        );
      }
    `);
    expect(caseRes.error).toBeUndefined();
    expect(validateVNodeTree(caseRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    expect(collectV2ByTag(caseRes.frame!.root, "style")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "sTyle")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "iMg")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "img")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "aNimate")).toHaveLength(0);
    const caseLink = collectV2ByTag(caseRes.frame!.root, "a")[0]!;
    expect(caseLink.props?.HREF).toBeUndefined();
    expect(caseLink.props?.href).toBeUndefined();
    const caseBtn = collectV2ByTag(caseRes.frame!.root, "button")[0]!;
    expect(caseBtn.props?.FormAction).toBeUndefined();
    expect(caseBtn.props?.formAction).toBeUndefined();
    expect(caseRes.diagnostics.some((d) => d.code === "TAG_BLOCKED")).toBe(true);
    expect(caseRes.diagnostics.some((d) => d.code === "PROP_DROPPED")).toBe(true);
    rtCase.dispose();
  });
});
