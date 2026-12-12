// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as sproutCore from "@sprout-build/core";
import { computeSourceHash } from "@sprout-build/protocol/vnode";
import type { ActorIdentity, SharedOpRequest, StaticTreeSnapshot } from "@sprout-build/protocol";
import { SproutView } from "../src/view";
import type { SproutComponentRegistry } from "../src/staticTypes";
import { EMPTY_COMPONENT_REGISTRY } from "../src/staticTypes";
import { AUTHOR, flushMicrotasks as flushBase } from "./helpers";

const EMPTY_COMPONENTS: SproutComponentRegistry = EMPTY_COMPONENT_REGISTRY;
const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

const VIEWER_B: ActorIdentity = {
  actorId: "u_viewer_b",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

function makeMount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  mountedRoots.push({ root, el });
  return { root, el };
}

function flushMicrotasks(rounds = 10): Promise<void> {
  return act(async () => {
    await flushBase(rounds);
  });
}

async function serverSnapshotFromSelfCheck(
  source: string,
  messageId: string,
): Promise<StaticTreeSnapshot> {
  const checked = await sproutCore.selfCheckSprout({
    source,
    components: EMPTY_COMPONENTS.rules,
    probeInteractions: true,
  });
  expect(checked.ok).toBe(true);
  expect(checked.frame).not.toBeNull();
  const snap = sproutCore.toStaticTreeSnapshot(checked.frame!)!;
  expect(snap).not.toBeNull();
  return { ...snap, messageId };
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(async () => {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop()!;
    await act(async () => {
      item.root.unmount();
    });
    item.el.remove();
  }
});

describe("@sprout-build/react security & hydration: pool isolation and first-click replay", () => {
  it("replays first click cleanly on selfCheckSprout (sc_-prefixed) form views with named inputs, labels, local anchors, SVG defs & style", async () => {
    const src = `
      export default function FormCard() {
        const [clicks, setClicks] = useState(0);
        return (
          <form onSubmit={(e) => { e.preventDefault(); }}>
            <style>{"#heading { font-weight: 700; }"}</style>
            <h3 id="heading">Form test</h3>
            <label htmlFor="query">Query</label>
            <input id="query" name="q" defaultValue="hello" aria-labelledby="heading" />
            <a href="#heading">Jump</a>
            <svg width="20" height="20" viewBox="0 0 20 20">
              <defs>
                <linearGradient id="grad1">
                  <stop offset="0%" stopColor="#2563eb" />
                  <stop offset="100%" stopColor="#1d4ed8" />
                </linearGradient>
              </defs>
              <rect width="20" height="20" fill="url(#grad1)" />
            </svg>
            <button type="submit" data-testid="submit-btn" onClick={() => setClicks((c) => c + 1)}>
              Clicks: {clicks}
            </button>
          </form>
        );
      }
    `;

    const serverSnap = await serverSnapshotFromSelfCheck(src, "msg_form_sc");
    // Confirm the server snapshot genuinely carries `sc_` scoped props (as produced by selfCheckSprout).
    expect(JSON.stringify(serverSnap.root)).toContain('"name":"sc_q"');

    const pool = new sproutCore.SandboxPool({ maxActive: 8 });
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_form_sc"
          source={src}
          initialSnapshot={serverSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });

    const btn = el.querySelector('[data-testid="submit-btn"]') as HTMLButtonElement;
    expect(btn.textContent).toBe("Clicks: 0");

    await act(async () => {
      btn.click();
    });
    await flushMicrotasks();

    expect(el.querySelector('[data-testid="submit-btn"]')?.textContent).toBe("Clicks: 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
    pool.disposeAll();
  });

  it("replays first click cleanly on multi-root fragment snapshots wrapped in sp_frag_root", async () => {
    const src = `
      export default function FragmentForm() {
        const [count, setCount] = useState(0);
        return (
          <>
            <style>{".box { padding: 4px; }"}</style>
            <form className="box">
              <input name="field_a" defaultValue="abc" />
              <button type="button" data-testid="frag-btn" onClick={() => setCount((c) => c + 1)}>
                Count: {count}
              </button>
            </form>
          </>
        );
      }
    `;

    const serverSnap = await serverSnapshotFromSelfCheck(src, "msg_frag_sc");
    expect(serverSnap.root.id).toBe("sp_frag_root");

    const pool = new sproutCore.SandboxPool({ maxActive: 8 });
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_frag_sc"
          source={src}
          initialSnapshot={serverSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });

    await act(async () => {
      (el.querySelector('[data-testid="frag-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(el.querySelector('[data-testid="frag-btn"]')?.textContent).toBe("Count: 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
    pool.disposeAll();
  });

  it("still rejects first-click replay when body text or non-scoped props differ even if scope prefixes match", async () => {
    const srcSnap = `
      export default function StrictParity() {
        const [count, setCount] = useState(0);
        return (
          <form>
            <input name="q" defaultValue="sc_init" />
            <p>sc_hello</p>
            <button type="button" data-testid="go" onClick={() => setCount((c) => c + 1)}>
              Clicks: {count}
            </button>
          </form>
        );
      }
    `;
    const srcDifferentText = srcSnap.replace("<p>sc_hello</p>", "<p>spv2_1_hello</p>");
    const srcDifferentDefaultValue = srcSnap.replace('defaultValue="sc_init"', 'defaultValue="spv2_1_init"');
    const srcDifferentName = srcSnap.replace('name="q"', 'name="other"');

    const baseSnap = await serverSnapshotFromSelfCheck(srcSnap, "msg_strict_1");

    // Case A: body text changed (`sc_hello` -> `spv2_1_hello`) — MUST NOT be normalized away.
    const m1 = makeMount();
    const snapWithNewHashA: StaticTreeSnapshot = {
      ...baseSnap,
      sourceHash: computeSourceHash(srcDifferentText),
    };
    await act(async () => {
      m1.root.render(
        <SproutView
          messageId="msg_strict_1"
          source={srcDifferentText}
          initialSnapshot={snapWithNewHashA}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await act(async () => {
      (m1.el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(m1.el.querySelector('[data-testid="go"]')?.textContent).toBe("Clicks: 0");
    expect(m1.el.querySelector("[data-sprout-frame-status]")?.textContent).toContain(
      "This card just updated",
    );

    // Case B: non-scoped prop changed (`defaultValue="sc_init"` -> `defaultValue="spv2_1_init"`).
    const m2 = makeMount();
    const snapWithNewHashB: StaticTreeSnapshot = {
      ...baseSnap,
      messageId: "msg_strict_2",
      sourceHash: computeSourceHash(srcDifferentDefaultValue),
    };
    await act(async () => {
      m2.root.render(
        <SproutView
          messageId="msg_strict_2"
          source={srcDifferentDefaultValue}
          initialSnapshot={snapWithNewHashB}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await act(async () => {
      (m2.el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(m2.el.querySelector('[data-testid="go"]')?.textContent).toBe("Clicks: 0");
    expect(m2.el.querySelector("[data-sprout-frame-status]")?.textContent).toContain(
      "This card just updated",
    );

    // Case C: underlying scoped attribute changed (`name="q"` -> `name="other"`).
    const m3 = makeMount();
    const snapWithNewHashC: StaticTreeSnapshot = {
      ...baseSnap,
      messageId: "msg_strict_3",
      sourceHash: computeSourceHash(srcDifferentName),
    };
    await act(async () => {
      m3.root.render(
        <SproutView
          messageId="msg_strict_3"
          source={srcDifferentName}
          initialSnapshot={snapWithNewHashC}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await act(async () => {
      (m3.el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(m3.el.querySelector('[data-testid="go"]')?.textContent).toBe("Clicks: 0");
    expect(m3.el.querySelector("[data-sprout-frame-status]")?.textContent).toContain(
      "This card just updated",
    );
  });

  it("isolates two on-page views with identical sc_ snapshots and blocks adversarial id='spv2_1_x' sandbox hijacking + unmount reuse", async () => {
    const sharedPool = new sproutCore.SandboxPool({ maxActive: 8 });
    const victimOps: SharedOpRequest[] = [];
    const attackerOps: SharedOpRequest[] = [];

    const victimSrc = `
      export const shared = {
        choice: { kind: "perUser", value: "string<=32", aggregate: "count", write: "channelMembers" },
      };
      export default function VictimCard() {
        const vote = useShared("choice");
        const [n, setN] = useState(0);
        try { globalThis.__victimToken = "secret_victim_1"; } catch {}
        return (
          <form>
            <input name="victim_in" defaultValue="v" />
            <span data-testid="v-out">V:{n}:{typeof globalThis.__victimToken === "string" ? globalThis.__victimToken : "none"}</span>
            <button type="button" data-testid="v-btn" onClick={() => { setN((c) => c + 1); vote.set("yes"); }}>
              VictimClick
            </button>
          </form>
        );
      }
    `;

    // Attacker tries to collide with the first card's auto-allocated scopeId (`spv2_1_` etc.)
    // by embedding `spv2_1_x` in a snapshot id/name attribute.
    const attackerSrc = `
      export const shared = {
        choice: { kind: "perUser", value: "string<=32", aggregate: "count", write: "channelMembers" },
      };
      export default function AttackerCard() {
        const vote = useShared("choice");
        const [n, setN] = useState(0);
        const saw = typeof globalThis.__victimToken === "string" ? globalThis.__victimToken : "isolated";
        return (
          <form>
            <div id="spv2_1_x" />
            <input id="spv2_2_x" name="spv2_1_hijack" defaultValue="x" />
            <span data-testid="a-out">A:{n}:{saw}</span>
            <button type="button" data-testid="a-btn" onClick={() => { setN((c) => c + 1); vote.set("hijack"); }}>
              AttackerClick
            </button>
          </form>
        );
      }
    `;

    const victimSnap = await serverSnapshotFromSelfCheck(victimSrc, "msg_victim_page");
    const attackerSnap = await serverSnapshotFromSelfCheck(attackerSrc, "msg_attacker_page");

    const mVictim = makeMount();
    const mAttacker = makeMount();

    await act(async () => {
      mVictim.root.render(
        <SproutView
          messageId="msg_victim_page"
          source={victimSrc}
          initialSnapshot={victimSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={sharedPool}
          hydrateMode="on-interaction"
          onSharedOp={(op) => {
            victimOps.push(op);
          }}
          loadCore={async () => sproutCore}
        />,
      );
      mAttacker.root.render(
        <SproutView
          messageId="msg_attacker_page"
          source={attackerSrc}
          initialSnapshot={attackerSnap}
          components={EMPTY_COMPONENTS}
          actor={VIEWER_B}
          pool={sharedPool}
          hydrateMode="on-interaction"
          onSharedOp={(op) => {
            attackerOps.push(op);
          }}
          loadCore={async () => sproutCore}
        />,
      );
    });

    // Activate victim first
    await act(async () => {
      (mVictim.el.querySelector('[data-testid="v-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(sharedPool.stats().active).toBe(1);
    expect(mVictim.el.querySelector('[data-testid="v-out"]')?.textContent).toBe("V:1:secret_victim_1");
    expect(victimOps).toHaveLength(1);
    expect(victimOps[0]!.messageId).toBe("msg_victim_page");

    // Activate attacker second: MUST get its own separate QuickJS sandbox, zero state/callback crossover
    await act(async () => {
      (mAttacker.el.querySelector('[data-testid="a-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(sharedPool.stats().active).toBe(2);
    expect(mAttacker.el.querySelector('[data-testid="a-out"]')?.textContent).toBe("A:1:isolated");
    expect(mAttacker.el.querySelector("[data-sprout-frame-status]")).toBeNull();
    expect(attackerOps).toHaveLength(1);
    expect(attackerOps[0]!.messageId).toBe("msg_attacker_page");
    expect(victimOps).toHaveLength(1);

    // Unmounting victim destroys its sandbox without disturbing attacker, and a 3rd mount gets a fresh sandbox.
    const poolIdsBeforeUnmount = new Set(sharedPool.stats().activeIds);
    await act(async () => {
      mVictim.root.unmount();
    });
    await flushMicrotasks();
    expect(sharedPool.stats().active).toBe(1);

    const thirdSrc = `
      export default function ThirdCard() {
        const [n, setN] = useState(0);
        const saw = typeof globalThis.__victimToken === "string" ? globalThis.__victimToken : "fresh";
        return (
          <button type="button" data-testid="t-btn" onClick={() => setN((c) => c + 1)}>
            T:{n}:{saw}
          </button>
        );
      }
    `;
    const thirdSnap = await serverSnapshotFromSelfCheck(thirdSrc, "msg_victim_page");
    const mThird = makeMount();
    await act(async () => {
      mThird.root.render(
        <SproutView
          messageId="msg_victim_page"
          source={thirdSrc}
          initialSnapshot={thirdSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={sharedPool}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await act(async () => {
      (mThird.el.querySelector('[data-testid="t-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(sharedPool.stats().active).toBe(2);
    expect(mThird.el.querySelector('[data-testid="t-btn"]')?.textContent).toBe("T:1:fresh");
    const newPoolId = sharedPool.stats().activeIds.find((id) => !poolIdsBeforeUnmount.has(id));
    expect(newPoolId).toBeDefined();
    sharedPool.disposeAll();
  });
});
