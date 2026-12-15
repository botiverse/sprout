// @vitest-environment jsdom
import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as sproutCore from "@sprout-build/core";
import type { ActorIdentity, StaticTreeSnapshot } from "@sprout-build/protocol";
import { VIEW_HOST_COPY } from "../src/constants";
import { SproutView } from "../src/view";
import type { SproutCoreModule } from "../src/view";
import { EMPTY_COMPONENT_REGISTRY } from "../src/staticTypes";
import { AUTHOR, flushMicrotasks as flushBase } from "./helpers";

const COUNTER_SRC = `
export default function Counter() {
  const [n, setN] = useState(0);
  return (
    <button data-testid="inc" onClick={() => setN((v) => v + 1)}>
      Count {n}
    </button>
  );
}
`;

const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function makeMount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  mountedRoots.push({ root, el });
  return { root, el };
}

function flushMicrotasks(rounds = 12): Promise<void> {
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
    components: EMPTY_COMPONENT_REGISTRY.rules,
    probeInteractions: true,
  });
  expect(checked.ok).toBe(true);
  expect(checked.frame).not.toBeNull();
  const snap = sproutCore.toStaticTreeSnapshot(checked.frame!)!;
  expect(snap).not.toBeNull();
  return { ...snap, messageId };
}

function makeViewer(actorId: string): ActorIdentity {
  return {
    actorId,
    isAuthor: false,
    isChannelMember: true,
    isAgent: false,
  };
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

describe("@sprout-build/react first-click silent-drop regression tests", () => {
  it("1. does not drop a click that lands between DOM commit and the initial mount passive useEffect", async () => {
    const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, "msg_mount_race");
    const pool = new sproutCore.SandboxPool({ maxActive: 4 });
    const { root, el } = makeMount();

    // A sibling's useLayoutEffect runs synchronously after SproutView's DOM commit
    // and useLayoutEffect, and strictly BEFORE React flushes passive mount useEffects
    // (mirroring a user click arriving right after first paint before passive effects run).
    let clickedBeforePassiveEffect = false;
    function ClickBeforePassiveMount() {
      useLayoutEffect(() => {
        const btn = el.querySelector<HTMLButtonElement>('[data-testid="inc"]');
        if (btn && !clickedBeforePassiveEffect) {
          clickedBeforePassiveEffect = true;
          btn.click();
        }
      }, []);
      return null;
    }

    await act(async () => {
      root.render(
        <>
          <SproutView
            messageId="msg_mount_race"
            source={COUNTER_SRC}
            initialSnapshot={snap}
            components={EMPTY_COMPONENT_REGISTRY}
            actor={AUTHOR}
            pool={pool}
            hydrateMode="on-interaction"
            loadCore={async () => sproutCore}
          />
          <ClickBeforePassiveMount />
        </>,
      );
    });
    await flushMicrotasks();

    expect(clickedBeforePassiveEffect).toBe(true);
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
  });

  it("2. keeps queueing clicks between runtime creation and first updateSource() instead of silently dropping", async () => {
    const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, "msg_pre_update_source");
    const pool = new sproutCore.SandboxPool({ maxActive: 4 });
    const { root, el } = makeMount();

    let releaseCore!: () => void;
    const coreGate = new Promise<SproutCoreModule>((resolve) => {
      releaseCore = () => resolve(sproutCore);
    });

    // Wrap SproutRuntime constructor so we can fire click #2 synchronously after
    // useRuntimeLifecycle assigns refs.runtimeRef.current = rt and BEFORE React
    // flushes useSourceAndTickSync's passive useEffect (which calls updateSource).
    let click2Fired = false;
    const wrappedCore: SproutCoreModule = {
      ...sproutCore,
      SproutRuntime: class InstrumentedSproutRuntime extends sproutCore.SproutRuntime {
        constructor(...args: ConstructorParameters<typeof sproutCore.SproutRuntime>) {
          super(...args);
          queueMicrotask(() => {
            if (!click2Fired) {
              click2Fired = true;
              el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
            }
          });
        }
      } as typeof sproutCore.SproutRuntime,
    };

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_pre_update_source"
          source={COUNTER_SRC}
          initialSnapshot={snap}
          components={EMPTY_COMPONENT_REGISTRY}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={async () => {
            await coreGate;
            return wrappedCore;
          }}
        />,
      );
    });

    const btn = el.querySelector<HTMLButtonElement>('[data-testid="inc"]')!;
    expect(btn.textContent).toBe("Count 0");

    // Click #1 queues activation and starts loadCore().
    await act(async () => {
      btn.click();
    });

    // Release loadCore(); click #2 fires in the microtask right after
    // `refs.runtimeRef.current = rt` and before `useSourceAndTickSync` runs `updateSource()`.
    await act(async () => {
      releaseCore();
      await flushBase(16);
    });

    expect(click2Fired).toBe(true);
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 2");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
  });

  it("2b. surfaces actionFailed hostNotice if a live runtime ever dispatches after dispose/without compiled code", async () => {
    const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, "msg_uncompiled_fallback");
    const pool = new sproutCore.SandboxPool({ maxActive: 4 });
    const { root, el } = makeMount();

    let disposeCreatedRt: (() => void) | null = null;
    const wrappedCore: SproutCoreModule = {
      ...sproutCore,
      SproutRuntime: class CapturingRuntime extends sproutCore.SproutRuntime {
        constructor(...args: ConstructorParameters<typeof sproutCore.SproutRuntime>) {
          super(...args);
          disposeCreatedRt = () => super.dispose();
        }
      } as typeof sproutCore.SproutRuntime,
    };

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_uncompiled_fallback"
          source={COUNTER_SRC}
          initialSnapshot={snap}
          components={EMPTY_COMPONENT_REGISTRY}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={async () => wrappedCore}
        />,
      );
    });

    // Hydrate normally with click #1.
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(16);
    });
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");
    expect(disposeCreatedRt).not.toBeNull();

    // Simulate a future gap where the runtime has lost compiled state (e.g. disposed unexpectedly).
    disposeCreatedRt!();

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(8);
    });

    // Must NOT drop silently: must show actionFailed hostNotice.
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");
    expect(el.querySelector("[data-sprout-frame-status]")?.textContent).toContain(
      VIEW_HOST_COPY.actionFailed("en"),
    );
  });

  it("3. surfaces actionFailed hostNotice when loadCore() fails after a user click on a warm-cached view, then retries cleanly", async () => {
    const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, "msg_load_fail");
    const pool = new sproutCore.SandboxPool({ maxActive: 4 });
    const { root, el } = makeMount();

    let attempts = 0;
    const loadCore = async (): Promise<SproutCoreModule> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Simulated transient chunk failure");
      }
      return sproutCore;
    };

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_load_fail"
          source={COUNTER_SRC}
          initialSnapshot={snap}
          components={EMPTY_COMPONENT_REGISTRY}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={loadCore}
        />,
      );
    });

    // Click #1: loadCore fails -> must show visible actionFailed notice (never silent).
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(12);
    });

    expect(attempts).toBe(1);
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 0");
    expect(el.querySelector("[data-sprout-frame-status]")?.textContent).toContain(
      VIEW_HOST_COPY.actionFailed("en"),
    );

    // Click #2: retries loadCore(), clears notice, and replays click -> Count 1.
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(16);
    });

    expect(attempts).toBe(2);
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
  });

  it.each(["anonymous", ""])(
    "4a. keeps the queued first click when viewerId resolves from %j to a real user id mid-hydration",
    async (initialActorId) => {
      const msgId = `msg_signin_${initialActorId || "empty"}`;
      const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, msgId);
      const pool = new sproutCore.SandboxPool({ maxActive: 4 });
      const { root, el } = makeMount();

      let releaseCore!: () => void;
      const coreGate = new Promise<SproutCoreModule>((resolve) => {
        releaseCore = () => resolve(sproutCore);
      });

      let setActorId!: (next: string) => void;
      function Harness() {
        const [actorId, _setActorId] = useState(initialActorId);
        setActorId = _setActorId;
        return (
          <SproutView
            messageId={msgId}
            source={COUNTER_SRC}
            initialSnapshot={snap}
            components={EMPTY_COMPONENT_REGISTRY}
            actor={makeViewer(actorId)}
            pool={pool}
            hydrateMode="on-interaction"
            loadCore={() => coreGate}
          />
        );
      }

      await act(async () => {
        root.render(<Harness />);
      });

      // Click while viewerId is still unresolved ("anonymous" / "").
      await act(async () => {
        el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      });

      // Sign-in finishes while loadCore() is still in flight.
      await act(async () => {
        setActorId("u_signed_in_user");
      });

      // Now loadCore() resolves: the queued first click must still replay!
      await act(async () => {
        releaseCore();
        await flushBase(16);
      });

      expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");
      expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
    },
  );

  it("4b. still resets card state when switching from one real user id to another or signing out", async () => {
    const snap = await serverSnapshotFromSelfCheck(COUNTER_SRC, "msg_user_switch");
    const pool = new sproutCore.SandboxPool({ maxActive: 4 });
    const { root, el } = makeMount();

    let setActorId!: (next: string) => void;
    function Harness() {
      const [actorId, _setActorId] = useState("u_alice");
      setActorId = _setActorId;
      return (
        <SproutView
          messageId="msg_user_switch"
          source={COUNTER_SRC}
          initialSnapshot={snap}
          components={EMPTY_COMPONENT_REGISTRY}
          actor={makeViewer(actorId)}
          pool={pool}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(16);
    });
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");

    // Switching from real user u_alice -> real user u_bob must reset state.
    await act(async () => {
      setActorId("u_bob");
      await flushBase(12);
    });
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 0");

    // Increment for Bob, then sign out (u_bob -> "anonymous"): must also reset state.
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="inc"]')?.click();
      await flushBase(16);
    });
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 1");

    await act(async () => {
      setActorId("anonymous");
      await flushBase(12);
    });
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count 0");
  });
});
