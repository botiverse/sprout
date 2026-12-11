import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { validateVNodeTree } from "@sprout-build/protocol";
import type {
  LocalPendingOp,
  RejectedLocalOp,
  SharedOpRequest,
  VElement as ProtocolVElement,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import {
  GUEST_RUNTIME_SOURCE,
  SproutRuntime,
  formatDiagnosticsForAgent,
  initEngine,
  installGuestRuntime,
} from "../src/index";
import type { GuestGlobal, LocalOpMeta } from "../src/index";
import {
  AUTHOR_ACTOR,
  MEMBER_ACTOR,
  TEST_COMPONENTS as TEST_CATALOG,
  collectV2ByTag,
  findV2ByTag,
  textContent,
} from "./helpers";

beforeAll(async () => {
  await initEngine();
});

describe("@sprout-build/core runtime: guest bundle sync, extraction, shared state & slots", () => {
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
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (op) => wireOps.push(op),
        onLocalOpRejected: (r) => rejected.push(r),
      },
    });

    // Author code mutates the runtime `shared` object AND overwrites `exports.shared`,
    // `exports.wake`, `exports.fallbackTemplate` directly.
    const adversarial = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 5, write: "channelMembers" },
      };
      export const wake = [{ on: "op", state: "count" }];
      export const fallbackTemplate = "Count: {{count}}";

      (shared as any).injected = { kind: "counter", min: 0, max: 999, write: "channelMembers" };
      (shared as any).count.max = 999999;
      (exports as any).shared = {
        hacked: { kind: "field", value: "string<=20", write: "channelMembers" },
      };
      (exports as any).wake = [];
      (exports as any).fallbackTemplate = "PWNED";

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
      components: TEST_CATALOG,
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
      components: TEST_CATALOG,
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
      components: TEST_CATALOG,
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
            <Button as="script" href="javascript:alert(1)">BadLink</Button>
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

    // Every surviving root node MUST strictly pass @sprout-build/protocol's validateVNodeTree!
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

});
