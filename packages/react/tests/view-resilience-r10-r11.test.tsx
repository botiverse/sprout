// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SharedOpRequest, SproutDeclaration, ViewerSnapshot } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { formatStageConfirmTitle, sanitizeHostDisplayText } from "../src/hostText";
import { SproutStaticView } from "../src/static";
import type { SproutViewHandle } from "../src/view";
import { SproutView, deriveStageBadge } from "../src/view";
import { AUTHOR, TEST_COMPONENTS, flushMicrotasks } from "./helpers";

let mountNode: HTMLDivElement | null = null;
const originalIO = globalThis.IntersectionObserver;

function makeMount(): { root: ReturnType<typeof createRoot>; el: HTMLDivElement } {
  mountNode = document.createElement("div");
  document.body.appendChild(mountNode);
  return { root: createRoot(mountNode), el: mountNode };
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.IntersectionObserver = originalIO;
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout-build/react view: resilience regressions R10-R11", () => {
  it("R10: round-4 review regressions (#1 frame bleed, #3 timer clock, #4 i18n text & 48-char stage, #5 edit sync, #6 same-identity recreate, #7 malformed/revoked boundaries)", async () => {
    await sproutCore.initEngine();
    const listSrc = (title: string) => `
      export const shared = {
        vote: { kind: "perUser", value: "string<=40", aggregate: "count", write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=80" }, max: 10, write: "channelMembers" },
      };
      export default function CardR10() {
        const v = useShared("vote");
        const t = useShared("tasks");
        return (
          <Card title=${JSON.stringify(title)}>
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}|n={t.value.length}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;
    const listSnap = (voteMine?: string, total = 0): ViewerSnapshot => ({
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: voteMine ?? null, counts: voteMine ? { [voteMine]: total || 1 } : {}, total, seq: 1 },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "Milk" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
      },
    });

    // #1 (P7): rAF-animating Card A switched without key to Card B with slow render never leaks A's frames into B
    {
      const tickSrc = `
        export default function Ticker() {
          const [n, setN] = useState(0);
          useEffect(() => {
            let alive = true;
            const step = () => {
              if (!alive) return;
              setN((x) => x + 1);
              requestAnimationFrame(step);
            };
            const id = requestAnimationFrame(step);
            return () => { alive = false; cancelAnimationFrame(id); };
          }, []);
          return <Card title="TICKING_CARD_A"><Text data-testid="val">secretA-{n}</Text></Card>;
        }
      `;
      const bFrames: string[] = [];
      const bStatics: string[] = [];
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r10_A"
            source={tickSrc}
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(el.querySelector("h3")?.textContent).toBe("TICKING_CARD_A");

      const SlowSibling = () => {
        const end = Date.now() + 80;
        while (Date.now() < end) {
          /* simulate slow render window */
        }
        return null;
      };
      await act(async () => {
        root.render(
          <>
            <SproutView
              messageId="msg_r10_B"
              source={listSrc("CARD_B")}
              components={TEST_COMPONENTS}
              actor={AUTHOR}
              pool={null}
              snapshot={listSnap()}
              hydrateMode="auto"
              loadCore={async () => {
                await new Promise((r) => setTimeout(r, 40));
                return sproutCore;
              }}
              onFrame={(f) => bFrames.push(JSON.stringify(f.root))}
              onStaticSnapshot={(s) => bStatics.push(JSON.stringify(s.root))}
            />
            <SlowSibling />
          </>,
        );
      });
      await new Promise((r) => setTimeout(r, 120));
      await flushMicrotasks();
      expect(bFrames.some((s) => s.includes("secretA") || s.includes("TICKING_CARD_A"))).toBe(false);
      expect(bStatics.some((s) => s.includes("secretA") || s.includes("TICKING_CARD_A"))).toBe(false);
      expect(el.querySelector("h3")?.textContent).toBe("CARD_B");
      await act(async () => {
        root.unmount();
      });
    }

    // #3 (P8): guest `setInterval` ticks cleanly under `SproutView` with zero `>2^31` overflow timers
    {
      const timerSrc = `
        export default function Clock() {
          const [n, setN] = useState(0);
          useEffect(() => {
            const id = setInterval(() => setN((x) => x + 1), 40);
            return () => clearInterval(id);
          }, []);
          return <Card title="Timer"><Text data-testid="val">n={n}</Text></Card>;
        }
      `;
      let overflowTimers = 0;
      const origSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (typeof delay === "number" && delay > 2_147_483_647) overflowTimers++;
        return origSetTimeout(fn, delay, ...args);
      }) as typeof globalThis.setTimeout);
      const { root, el } = makeMount();
      try {
        await act(async () => {
          root.render(
            <SproutView
              messageId="msg_r10_timer"
              source={timerSrc}
              components={TEST_COMPONENTS}
              actor={AUTHOR}
              pool={null}
              hydrateMode="eager"
              loadCore={async () => sproutCore}
            />,
          );
        });
        await new Promise((r) => setTimeout(r, 260));
        await flushMicrotasks();
        const match = /^n=(\d+)$/.exec(el.querySelector('[data-testid="val"]')?.textContent ?? "");
        expect(match).not.toBeNull();
        expect(Number(match![1])).toBeGreaterThanOrEqual(2);
        expect(overflowTimers).toBe(0);
      } finally {
        spy.mockRestore();
        await act(async () => {
          root.unmount();
        });
      }
    }

    // #4 & Kirby msg=bfe08847: legitimate complex scripts & emoji preserved identically; 48-char stage name intact
    for (const legit of [
      "ကျော်",
      "အောင်ဆန်းစုကြည်",
      "སྒྲོལ་མ",
      "שַׁבָּת",
      "שָּׁלוֹם",
      "علی‌رضا",
      "ශ්‍රීලාල්",
      "র‍্যাব",
      "ರ‍್ಯಾ",
      "กิ๊ฟท์",
      "❤️",
      "1️⃣",
      "👨‍👩‍👧",
      "🏳️‍🌈",
      "👩🏾‍💻",
    ]) {
      expect(sanitizeHostDisplayText(legit), `must preserve ${legit}`).toBe(legit);
    }
    const stage48 = "a".repeat(48);
    expect(formatStageConfirmTitle(stage48, "en")).toBe(`Move to ${stage48}?`);
    expect(
      deriveStageBadge(
        { shared: { phase: { kind: "stage", stages: [stage48, "done"], advance: { [`${stage48}->done`]: "author" } } } },
        { protocolVersion: 2, seq: 1, states: { phase: { kind: "stage", current: stage48, seq: 1, updatedBy: "u_author" } }, lockedStates: [] },
      )?.label,
    ).toBe(stage48);

    // #5 (P2): `on-interaction` non-streaming edit after stream finalize re-renders & replays 1st click
    {
      const emitted: SharedOpRequest[] = [];
      const { root, el } = makeMount();
      const renderP2 = (src: string, streaming: boolean) => (
        <SproutView
          messageId="msg_r10_p2"
          source={src}
          streaming={streaming}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          snapshot={listSnap()}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />
      );
      await act(async () => {
        root.render(renderP2(listSrc("partial"), true));
      });
      await flushMicrotasks();
      await act(async () => {
        root.render(renderP2(listSrc("FINAL"), false));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("FINAL");
      await act(async () => {
        root.render(renderP2(listSrc("EDITED"), false));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("EDITED");
      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      await flushMicrotasks();
      expect(emitted).toHaveLength(1);
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1|n=1");
      await act(async () => {
        root.unmount();
      });
    }

    // #6 (P1): same-identity `pool` swap outside `act` preserves clicks & snapshot updates via monotonic `runtimeGen`
    {
      const emitted: SharedOpRequest[] = [];
      const { root, el } = makeMount();
      const renderP1 = (pool: sproutCore.SandboxPool | null, snap: ViewerSnapshot) => (
        <SproutView
          messageId="msg_r10_p1"
          source={listSrc("P1")}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={pool}
          snapshot={snap}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />
      );
      await act(async () => {
        root.render(renderP1(null, listSnap()));
      });
      await flushMicrotasks();

      const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
      const pool2 = new sproutCore.SandboxPool({ maxActive: 2 });
      try {
        root.render(renderP1(pool2, listSnap()));
        await new Promise((r) => setTimeout(r, 120));
      } finally {
        (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
      }

      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      await flushMicrotasks();
      expect(emitted).toHaveLength(1);
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1|n=1");

      await act(async () => {
        root.render(renderP1(pool2, listSnap("A", 5)));
      });
      await flushMicrotasks();
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|5|n=1");
      await act(async () => {
        root.unmount();
      });
    }

    // #7 (N1/E2/E3): malformed `snapshot`, revoked Proxy props, and undeclared stage badge spoof never crash host
    {
      const stageDecl: SproutDeclaration = {
        shared: {
          vote: { kind: "perUser", value: "string<=40", read: "all", write: "channelMembers" },
          phase: { kind: "stage", stages: ["open", "closed"], advance: { "open->closed": "author" } },
        },
      };
      const revoked = Proxy.revocable({} as Record<string, unknown>, {});
      revoked.revoke();

      // Undeclared stage value in snapshot falls back to declared initial stage ("open")
      expect(
        deriveStageBadge(stageDecl, {
          protocolVersion: 2,
          seq: 1,
          states: { phase: { kind: "stage", current: "HACKED_STAGE", seq: 1, updatedBy: "u_author" } },
          lockedStates: [],
        })?.label,
      ).toBe("open");

      const { root, el } = makeMount();
      for (const badSnap of [
        {},
        { seq: 1, states: { vote: 5 }, lockedStates: [] },
        { seq: 1, states: { phase: null }, lockedStates: null },
        revoked.proxy,
      ]) {
        await act(async () => {
          root.render(
            <div>
              <p data-testid="host-alive">HOST</p>
              <SproutView
                messageId="msg_r10_bad_snap"
                source={listSrc("SAFE")}
                declaration={stageDecl}
                components={TEST_COMPONENTS}
                actor={AUTHOR}
                pool={null}
                snapshot={badSnap as unknown as ViewerSnapshot}
                hydrateMode="eager"
                loadCore={async () => sproutCore}
              />
            </div>,
          );
        });
        await flushMicrotasks();
        expect(el.querySelector('[data-testid="host-alive"]')?.textContent).toBe("HOST");
      }

      // Revoked Proxy frame & snapshot in SproutStaticView never crash host
      await act(async () => {
        root.render(
          <div>
            <p data-testid="host-static-alive">HOST</p>
            <SproutStaticView components={TEST_COMPONENTS} frame={revoked.proxy as never} />
            <SproutStaticView components={TEST_COMPONENTS} snapshot={revoked.proxy as never} />
          </div>,
        );
      });
      expect(el.querySelector('[data-testid="host-static-alive"]')?.textContent).toBe("HOST");
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("R11: round-5 follow-up fixes (sprout#36 — confirm snapshot normalization, script-scoped joiners + fast early-exit, viewport timer resume, late loadCore catch guard)", async () => {
    await sproutCore.initEngine();
    const listSrc = (title: string) => `
      export const shared = {
        vote: { kind: "perUser", value: "string<=40", aggregate: "count", write: "channelMembers" },
      };
      export default function CardR11() {
        const v = useShared("vote");
        return (
          <Card title=${JSON.stringify(title)}>
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;
    const baseSnap = (seq = 1, mine: string | null = null, total = 0): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine, counts: mine ? { [mine]: total || 1 } : {}, total, seq },
      },
    });

    // #1 (C1): Malformed ack snapshots (`lockedStates: {}` / `5` / `true`) via handle & promise ack never throw
    for (const badLocked of [{}, 5, true] as unknown[]) {
      const badSnap = { protocolVersion: 2, seq: 3, lockedStates: badLocked, states: baseSnap(3, "A", 1).states };
      for (const via of ["handle", "promise"] as const) {
        const { root, el } = makeMount();
        const ref = createRef<SproutViewHandle>();
        const ops: SharedOpRequest[] = [];
        let unhandled: unknown = null;
        const onUnh = (e: unknown) => {
          unhandled = e;
        };
        process.on("unhandledRejection", onUnh);
        try {
          await act(async () => {
            root.render(
              <SproutView
                ref={ref}
                messageId="msg_r11_ack"
                source={listSrc("Ack")}
                components={TEST_COMPONENTS}
                actor={AUTHOR}
                pool={null}
                snapshot={baseSnap()}
                hydrateMode="eager"
                loadCore={async () => sproutCore}
                onSharedOp={
                  via === "handle"
                    ? (w) => {
                        ops.push(w);
                      }
                    : async (w) => {
                        ops.push(w);
                        return { ok: true, snapshot: badSnap as unknown as ViewerSnapshot };
                      }
                }
              />,
            );
          });
          await flushMicrotasks();
          await act(async () => {
            (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
          });
          await flushMicrotasks();
          if (via === "handle") {
            expect(() => {
              ref.current!.confirmSharedOp(ops[0]!.opId, badSnap as unknown as ViewerSnapshot);
            }).not.toThrow();
          }
          await flushMicrotasks();
          expect(unhandled).toBeNull();
          expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");
          // Subsequent click continues working cleanly
          const prevCount = ops.length;
          await act(async () => {
            (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
          });
          await flushMicrotasks();
          expect(ops.length).toBe(prevCount + 1);
        } finally {
          process.off("unhandledRejection", onUnh);
          await act(async () => {
            root.unmount();
          });
        }
      }
    }

    // #2 & #4b: Joiner scoping (strip Latin homographs, keep joiner scripts & emoji ZWJ) + fast early-exit on 2M flood
    expect(sanitizeHostDisplayText("clo\u200csed")).toBe("closed");
    expect(formatStageConfirmTitle("clo\u200csed", "en")).toBe("Move to closed?");
    expect(sanitizeHostDisplayText("a\u200cd\u200cm\u200di\u200cn")).toBe("admin");
    expect(sanitizeHostDisplayText("😀\u200c😀")).toBe("😀😀");
    for (const legit of [
      "خانه‌ی می‌روم کتاب‌ها",
      "ශ්‍රී ලංකා",
      "শ্রী র‍্যাব",
      "ಕನ್ನಡ ರ‍್ಯಾಂಕ್ ಕ್‌ಷ",
      "తెలుగు క్‌ష",
      "क्षत्रिय र्‍य क्‍ष",
      "❤️‍🔥 👨‍👩‍👧‍👦 🏳️‍🌈 👩🏾‍💻 ⛹🏽‍♂️",
    ]) {
      expect(sanitizeHostDisplayText(legit, 200), `preserve ${legit}`).toBe(legit);
    }
    const tFast = performance.now();
    expect(sanitizeHostDisplayText("x".repeat(40) + "\u0301".repeat(2_000_000), 40)).toBe("x".repeat(40));
    expect(sanitizeHostDisplayText("a" + "\u05b0".repeat(2_000_000), 40)).toBe("a" + "\u05b0".repeat(5));
    expect(performance.now() - tFast).toBeLessThan(250);

    // #3 (T2): Scroll offscreen pauses timers and scroll back into viewport resumes them
    {
      const origIO = globalThis.IntersectionObserver;
      let ioCb: ((entries: IntersectionObserverEntry[]) => void) | null = null;
      (globalThis as Record<string, unknown>).IntersectionObserver = class {
        constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
          ioCb = cb;
        }
        observe() {
          ioCb!([{ isIntersecting: true } as IntersectionObserverEntry]);
        }
        disconnect() {}
      };
      const tickSrc = `
        export default function IntervalCard() {
          const [n, setN] = useState(0);
          useEffect(() => {
            const id = setInterval(() => setN((x) => x + 1), 25);
            return () => clearInterval(id);
          }, []);
          return <Card title="IO"><Text data-testid="val">n={n}</Text></Card>;
        }
      `;
      const { root, el } = makeMount();
      try {
        await act(async () => {
          root.render(
            <SproutView
              messageId="msg_r11_io"
              source={tickSrc}
              components={TEST_COMPONENTS}
              actor={AUTHOR}
              pool={null}
              hydrateMode="auto"
              loadCore={async () => sproutCore}
            />,
          );
        });
        await new Promise((r) => setTimeout(r, 120));
        await flushMicrotasks();
        // Scroll offscreen -> ticks pause
        ioCb!([{ isIntersecting: false } as IntersectionObserverEntry]);
        await new Promise((r) => setTimeout(r, 90));
        const pausedVal = el.querySelector('[data-testid="val"]')?.textContent;
        await new Promise((r) => setTimeout(r, 90));
        expect(el.querySelector('[data-testid="val"]')?.textContent).toBe(pausedVal);
        // Scroll back into viewport -> ticks resume automatically
        ioCb!([{ isIntersecting: true } as IntersectionObserverEntry]);
        await new Promise((r) => setTimeout(r, 140));
        await flushMicrotasks();
        const resumedVal = el.querySelector('[data-testid="val"]')?.textContent;
        expect(resumedVal).not.toBe(pausedVal);
      } finally {
        (globalThis as Record<string, unknown>).IntersectionObserver = origIO;
        await act(async () => {
          root.unmount();
        });
      }
    }

    // #4a (L1): Card A's late `loadCore` rejection after Card B commits never marks Card B failed
    {
      let rejectA: ((err: Error) => void) | null = null;
      const loadA = () =>
        new Promise<typeof sproutCore>((_res, rej) => {
          rejectA = rej;
        });
      const bDiags: string[] = [];
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r11_A"
            source={listSrc("A")}
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={loadA}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r11_B"
            source={listSrc("B")}
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            fallbackText="B plain text"
            hydrateMode="on-interaction"
            loadCore={async () => sproutCore}
            onDiagnostics={(d) => bDiags.push(...d.map((x) => x.code))}
          />,
        );
        rejectA?.(new Error("chunk failed for A"));
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("B plain text");
      expect(el.textContent).not.toContain("couldn't load");
      expect(bDiags).toEqual([]);
      await act(async () => {
        root.unmount();
      });
    }
  });

});
