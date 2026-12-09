// @vitest-environment jsdom
import { act, forwardRef } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as sproutCore from "@sprout/core";
import type { ActorIdentity, ViewerSnapshot } from "@sprout/protocol";
import { SproutView, DefaultHostChrome, buildHostChromeModel } from "../src/view";
import {
  SproutFrame,
  SproutStaticView,
  extractStaticEventArgument,
  useTextInputGuard,
} from "../src/static";
import {
  SproutPortalContent,
  SproutSecretVaultProvider,
  createComponentRegistry,
  createSproutSecretVault,
  formatRegistrySignatures,
} from "../src/registry";
import type { HostChromeRenderProps, SproutCatalog } from "../src/staticTypes";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHOR: ActorIdentity = {
  actorId: "u_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

const EMPTY_CATALOG: SproutCatalog = {
  version: "test@1",
  policy: {},
  components: {},
  componentNames: [],
};

const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function makeMount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  mountedRoots.push({ root, el });
  return { root, el };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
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

describe("@sprout/react web renderer & thin-passthrough registry hardening (PR 4)", () => {
  it("P0-1 & P0-3: preserves full pre-activation typing + submit click across async WASM load", async () => {
    const src = `
      export default function App() {
        const [text, setText] = useState("");
        const [submitted, setSubmitted] = useState("");
        return (
          <div>
            <input
              data-testid="msg-in"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button data-testid="msg-send" onClick={() => setSubmitted(text)}>Send</button>
            <span data-testid="msg-out">{submitted}</span>
          </div>
        );
      }
    `;
    const rt0 = new sproutCore.SproutRuntime({
      messageId: "m_pretype",
      catalog: EMPTY_CATALOG.policy,
      catalogVersion: EMPTY_CATALOG.version,
      actor: AUTHOR,
      pool: null,
    });
    const res0 = rt0.updateSource(src);
    const warmSnap = sproutCore.toStaticTreeSnapshot(res0.frame!)!;
    rt0.dispose();

    let resolveCore!: (m: typeof sproutCore) => void;
    const delayedCore = new Promise<typeof sproutCore>((resolve) => {
      resolveCore = resolve;
    });

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_pretype"
          source={src}
          initialSnapshot={warmSnap}
          catalog={EMPTY_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={() => delayedCore}
        />,
      );
    });

    const inp = el.querySelector('[data-testid="msg-in"]') as HTMLInputElement;
    const btn = el.querySelector('[data-testid="msg-send"]') as HTMLButtonElement;
    expect(inp).not.toBeNull();

    // User types "hello" character by character while QuickJS WASM is STILL loading
    for (const partial of ["h", "he", "hel", "hell", "hello"]) {
      await act(async () => {
        setNativeInputValue(inp, partial);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      });
      // Controlled draft MUST stay intact (not wiped back to "") and not marked unsent!
      expect(inp.value).toBe(partial);
      expect(inp.hasAttribute("data-sprout-unsent")).toBe(false);
    }

    // User clicks Send while WASM is STILL loading
    await act(async () => {
      btn.click();
    });
    expect(btn.hasAttribute("data-sprout-activating")).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");

    // Resolve WASM load -> full coalesced "hello" + Send click replay in order
    await act(async () => {
      resolveCore(sproutCore);
    });
    await flushMicrotasks();

    expect(el.querySelector('[data-testid="msg-out"]')?.textContent).toBe("hello");
    expect((el.querySelector('[data-testid="msg-in"]') as HTMLInputElement).value).toBe("hello");
    expect(el.querySelector('[data-testid="msg-send"]')?.hasAttribute("data-sprout-activating")).toBe(
      false,
    );
  });

  it("P0-2: Path A click-replay succeeds on cards with id, htmlFor, name, and SVG linearGradient", async () => {
    const src = `
      export default function App() {
        const [count, setCount] = useState(0);
        return (
          <div>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" />
            <svg width="20" height="20" viewBox="0 0 20 20">
              <defs>
                <linearGradient id="g1">
                  <stop offset="0%" stopColor="#2563eb" />
                  <stop offset="100%" stopColor="#1d4ed8" />
                </linearGradient>
              </defs>
              <rect width="20" height="20" fill="url(#g1)" />
            </svg>
            <button data-testid="inc" onClick={() => setCount((c) => c + 1)}>
              Count: {count}
            </button>
          </div>
        );
      }
    `;
    const rtSeed = new sproutCore.SproutRuntime({
      messageId: "m_scope_replay",
      scopeId: "spv2_999_",
      catalog: EMPTY_CATALOG.policy,
      catalogVersion: EMPTY_CATALOG.version,
      actor: AUTHOR,
      pool: null,
    });
    const warmSnap = sproutCore.toStaticTreeSnapshot(rtSeed.updateSource(src).frame!)!;
    rtSeed.dispose();

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_scope_replay"
          source={src}
          initialSnapshot={warmSnap}
          catalog={EMPTY_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });

    const btn = el.querySelector('[data-testid="inc"]') as HTMLButtonElement;
    expect(btn.textContent).toBe("Count: 0");

    await act(async () => {
      btn.click();
    });
    await flushMicrotasks();

    // First click MUST replay cleanly without false "This card just updated" abort
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count: 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
  });

  it("P0-4, P0-5, P0-6: useTextInputGuard keeps uncontrolled fields uncontrolled, suppresses IME Enter, clears sent latch, resets stale unsent draft, and preserves caret", async () => {
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Uncontrolled input stays undefined during IME composition
      let guardVal: string | undefined = "not-checked";
      function UncontrolledHarness() {
        const g = useTextInputGuard<HTMLInputElement>(undefined, () => true);
        guardVal = g.value;
        return (
          <input
            data-testid="unc"
            defaultValue="init"
            onChange={g.onChange}
            onCompositionStart={g.onCompositionStart}
            onCompositionEnd={g.onCompositionEnd}
          />
        );
      }
      const m1 = makeMount();
      await act(async () => {
        m1.root.render(<UncontrolledHarness />);
      });
      const unc = m1.el.querySelector('[data-testid="unc"]') as HTMLInputElement;
      expect(guardVal).toBeUndefined();
      await act(async () => {
        unc.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      });
      expect(guardVal).toBeUndefined();
      await act(async () => {
        setNativeInputValue(unc, "中文");
        unc.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(guardVal).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();

      // 2. sent.current microtask reset + external prop transition resets stale unsent draft
      const received: string[] = [];
      let rejectNext = false;
      function ControlledHarness({ externalVal }: { externalVal: string }) {
        const g = useTextInputGuard<HTMLInputElement>(externalVal, (ev) => {
          received.push(ev.currentTarget.value);
          return !rejectNext;
        });
        return (
          <input
            data-testid="ctrl"
            value={g.value}
            data-unsent={g.unsent ? "1" : "0"}
            onChange={g.onChange}
            onCompositionStart={g.onCompositionStart}
            onCompositionEnd={g.onCompositionEnd}
          />
        );
      }
      const m2 = makeMount();
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="" />);
      });
      const ctrl = m2.el.querySelector('[data-testid="ctrl"]') as HTMLInputElement;
      await act(async () => {
        ctrl.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        setNativeInputValue(ctrl, "中");
        ctrl.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(received).toEqual(["中"]);
      await flushMicrotasks();

      // External value changes to "ABC"; later pasting "中" MUST NOT be swallowed!
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="ABC" />);
      });
      await act(async () => {
        setNativeInputValue(ctrl, "中");
        ctrl.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(received).toEqual(["中", "中"]);

      // Refused change sets unsent=true, then external prop change resets stale draft
      rejectNext = true;
      await act(async () => {
        setNativeInputValue(ctrl, "too-long");
        ctrl.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(ctrl.getAttribute("data-unsent")).toBe("1");
      expect(ctrl.value).toBe("too-long");

      rejectNext = false;
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="reset-by-host" />);
      });
      expect(ctrl.getAttribute("data-unsent")).toBe("0");
      expect(ctrl.value).toBe("reset-by-host");

      // 3. CJK IME Enter suppression & Caret preservation in GuardedTextInput via SproutView
      const src = `
        export default function App() {
          const [v, setV] = useState("ab cd");
          const [enters, setEnters] = useState(0);
          return (
            <div>
              <input
                data-testid="ime-in"
                value={v}
                onChange={(e) => setV(e.target.value.toUpperCase())}
                onKeyDown={(e) => { if (e.key === "Enter") setEnters((n) => n + 1); }}
              />
              <span data-testid="enters">{enters}</span>
            </div>
          );
        }
      `;
      const m3 = makeMount();
      await act(async () => {
        m3.root.render(
          <SproutView
            messageId="m_ime_caret"
            source={src}
            catalog={EMPTY_CATALOG}
            actor={AUTHOR}
            pool={null}
            slowCardMs={0}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      const imeIn = m3.el.querySelector('[data-testid="ime-in"]') as HTMLInputElement;
      imeIn.focus();
      imeIn.setSelectionRange(2, 2);

      // Edit in middle: insert "x" at index 2 ("abx cd") -> transformed to "ABX CD"; caret stays at 3 (not slammed to 6!)
      await act(async () => {
        setNativeInputValue(imeIn, "abx cd");
        imeIn.setSelectionRange(3, 3);
        imeIn.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(imeIn.value).toBe("ABX CD");
      expect(imeIn.selectionStart).toBe(3);

      // Enter while composing (keyCode 229) MUST NOT fire guest onKeyDown submit!
      await act(async () => {
        imeIn.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        imeIn.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }),
        );
      });
      expect(m3.el.querySelector('[data-testid="enters"]')?.textContent).toBe("0");

      // End composition, real Enter fires guest onKeyDown
      await act(async () => {
        imeIn.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        imeIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(m3.el.querySelector('[data-testid="enters"]')?.textContent).toBe("1");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("P0-10 & P2-5: DefaultHostChrome uses native <dialog> with Escape cancel, buildHostChromeModel, and omits dangling dot on empty wakeLog time", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const props: HostChromeRenderProps = {
      locale: "en",
      sourceName: "Bot",
      rejection: null,
      conflict: null,
      delayedRemoves: [],
      pendingStageConfirm: {
        opId: "op_1",
        state: "phase",
        targetStage: "closed",
        actionLabel: "Move to closed",
        consequence: "Once closed, members will no longer be able to vote.",
        wireOp: {
          opId: "op_1",
          messageId: "m1",
          state: "phase",
          op: { type: "advance", to: "closed" },
        },
        locksStates: ["votes"],
      },
      transparency: {
        visibilityLines: [],
        anonymityLine: null,
        wakeLines: [],
        wakeLogs: [{ agentName: "Alice", time: "" }],
      },
      onRetryTransport: vi.fn(),
      onDismissRejection: vi.fn(),
      onConflictKeepMine: vi.fn(),
      onConflictUseTheirs: vi.fn(),
      onUndoDelayedRemove: vi.fn(),
      onConfirmStage: onConfirm,
      onCancelStage: onCancel,
    };

    const model = buildHostChromeModel(props);
    expect(model.isEmpty).toBe(false);
    expect(model.activeStageConfirm?.targetStage).toBe("closed");
    expect(model.confirmStageToken).toBe("closed");

    const { root, el } = makeMount();
    await act(async () => {
      root.render(<DefaultHostChrome {...props} />);
    });

    const dlg = el.querySelector("dialog[data-sprout-stage-confirm]") as HTMLDialogElement;
    expect(dlg).not.toBeNull();
    expect(dlg.getAttribute("role")).toBe("alertdialog");
    expect(dlg.getAttribute("aria-modal")).toBe("true");

    // Empty wakeLogs.time must NOT render dangling " · "
    const transText = el.querySelector("[data-sprout-transparency-list]")?.textContent ?? "";
    expect(transText).toBe("Told Alice");
    expect(transText).not.toContain("·");

    // Pressing Escape cancels stage confirmation
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("P1-5 & P1-4: deduplicates SproutFrame host stylesheet in document.head and preserves overflowClipMargin", async () => {
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <div>
          {[0, 1, 2, 3, 4].map((i) => (
            <SproutFrame key={i} label={`Card ${i}`}>
              <div>Body {i}</div>
            </SproutFrame>
          ))}
        </div>,
      );
    });
    const hostStyles = document.head.querySelectorAll('style[data-href="sp-frame"]');
    expect(hostStyles.length).toBe(1);
    const wall = el.querySelector("[data-sprout-content]") as HTMLElement;
    expect(wall.style.overflow).toBe("clip");
    expect(wall.style.overflowClipMargin).toBe("6px");
  });

  it("P0-7 & P2-4: locks controls when strict compile fails after stream and does not churn visibilitychange listener across ticks", async () => {
    const validStream = `
      export default function App() {
        const [n, setN] = useState(0);
        return <button data-testid="b" onClick={() => setN((x) => x + 1)}>N={n}</button>;
      }
    `;
    const brokenFinal = `
      export default function App() {
        return <button>Broken
    `;
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_stream_lock"
          source={validStream}
          streaming
          catalog={EMPTY_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(el.querySelector('[data-testid="b"]')?.textContent).toBe("N=0");

    // Stream ends with broken syntax -> preview stays, host notice shows, button MUST stay disabled/locked
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_stream_lock"
          source={brokenFinal}
          streaming={false}
          catalog={EMPTY_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    const btn = el.querySelector('[data-testid="b"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(el.querySelector("[data-sprout-frame-status]")?.textContent).toContain("couldn't update");

    // P2-4: guest timer ticks must NOT re-register visibilitychange listener on every frame
    vi.useFakeTimers();
    const addSpy = vi.spyOn(document, "addEventListener");
    try {
      const tickSrc = `
        export default function App() {
          const [t, setT] = useState(0);
          useEffect(() => {
            const id = setInterval(() => setT((x) => x + 1), 20);
            return () => clearInterval(id);
          }, []);
          return <div data-testid="tick">{t}</div>;
        }
      `;
      const m2 = makeMount();
      await act(async () => {
        m2.root.render(
          <SproutView
            messageId="m_tick_nochurn"
            source={tickSrc}
            catalog={EMPTY_CATALOG}
            actor={AUTHOR}
            pool={null}
            slowCardMs={0}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      const visBefore = addSpy.mock.calls.filter(([ev]) => ev === "visibilitychange").length;
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          vi.advanceTimersByTime(25);
        });
      }
      const visAfter = addSpy.mock.calls.filter(([ev]) => ev === "visibilitychange").length;
      expect(Number(m2.el.querySelector('[data-testid="tick"]')?.textContent)).toBeGreaterThanOrEqual(3);
      expect(visAfter).toBe(visBefore);
    } finally {
      addSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("P0-9, P1-6 & thin-passthrough createComponentRegistry: supports nested JSON props, direct named slots, SproutPortalContent, and HostSecretInput + WebCrypto P-256 JWE", async () => {
    const MyChart = forwardRef<HTMLDivElement, { option?: { series?: Array<{ data: number[] }> }; as?: string }>(
      function MyChart({ option, as }, ref) {
        return (
          <div ref={ref} data-testid="chart" data-has-as={as ? "yes" : "no"}>
            {JSON.stringify(option?.series?.[0]?.data ?? [])}
          </div>
        );
      },
    );
    function MySlotCard({ extra, children }: { extra?: ReactNode; children?: ReactNode }) {
      return (
        <div data-testid="slot-card">
          <div data-testid="slot-extra">{extra}</div>
          <div data-testid="slot-body">{children}</div>
        </div>
      );
    }
    function MyPortalOverlay({ children }: { children?: ReactNode }) {
      return <SproutPortalContent data-testid="portal-box">{children}</SproutPortalContent>;
    }

    const registry = createComponentRegistry({
      version: "thin@1",
      includeHostSecretInput: true,
      components: {
        Chart: { component: MyChart, signature: "option: object", description: "Interactive chart" },
        SlotCard: { component: MySlotCard, slots: ["extra"], signature: "slots: extra" },
        PortalOverlay: { component: MyPortalOverlay },
      },
    });

    const sigText = formatRegistrySignatures(registry);
    expect(sigText).toContain("<Chart>(option: object) — Interactive chart");
    expect(sigText).toContain("<SlotCard>");
    expect(sigText).toContain("<HostSecretInput>");

    const vault = createSproutSecretVault();
    const hostActions: Array<{ action: string; params: unknown }> = [];
    const src = `
      export default function App() {
        return (
          <div>
            <Chart option={{ series: [{ data: [10, 20, 30] }] }} as="script" />
            <SlotCard extra={<span>Badge</span>}>CardBody</SlotCard>
            <PortalOverlay>OverlayBody</PortalOverlay>
            <HostSecretInput name="openai_key" label="OpenAI Key" placeholder="sk-..." required />
            <button data-testid="submit-secret" onClick={() => host.invoke("submit_secret", { field: "openai_key" })}>
              Submit Secret
            </button>
          </div>
        );
      }
    `;

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutSecretVaultProvider vault={vault}>
          <SproutView
            messageId="m_thin_secret"
            source={src}
            catalog={registry.catalog}
            actor={AUTHOR}
            pool={null}
            theme="dark"
            reducedMotion
            sourceName="Vault Bot"
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            onHostAction={(action, params) => {
              hostActions.push({ action, params });
            }}
          />
        </SproutSecretVaultProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Nested JSON prop works + FORBIDDEN_PASSTHROUGH_PROPS (`as`) stripped!
    const chart = el.querySelector('[data-testid="chart"]')!;
    expect(chart.textContent).toBe("[10,20,30]");
    expect(chart.getAttribute("data-has-as")).toBe("no");

    // 2. Direct named slot prop forwarded alongside children
    expect(el.querySelector('[data-testid="slot-extra"]')?.textContent).toBe("Badge");
    expect(el.querySelector('[data-testid="slot-body"]')?.textContent).toBe("CardBody");

    // 3. SproutPortalContent propagates dark themeStyle, reducedMotion, scopeClass, and sourceFooter
    const portalBox = el.querySelector('[data-testid="portal-box"]') as HTMLElement;
    expect(portalBox.hasAttribute("data-sprout-reduced-motion")).toBe(true);
    expect(portalBox.style.getPropertyValue("--sprout-bg")).toBe("#0f172a");
    expect(portalBox.querySelector("[data-sprout-source-footer]")?.textContent).toContain("Vault Bot");

    // 4. HostSecretInput keeps plaintext strictly in host vault and seals with WebCrypto P-256 JWE
    const secretBox = el.querySelector('[data-sprout-secret-name="openai_key"]')!;
    expect(secretBox.querySelector("[data-sprout-secret-badge]")?.textContent).toContain(
      "agent cannot read",
    );
    const secretInput = secretBox.querySelector("input") as HTMLInputElement;
    expect(secretInput.type).toBe("password");
    await act(async () => {
      setNativeInputValue(secretInput, "sk-top-secret-999");
      secretInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(vault.getFieldMeta("openai_key")).toEqual({
      name: "openai_key",
      filled: true,
      lengthClass: "ready",
    });

    // Click triggers host.invoke("submit_secret", ...) without secret ever touching QuickJS
    await act(async () => {
      (el.querySelector('[data-testid="submit-secret"]') as HTMLButtonElement).click();
    });
    expect(hostActions).toEqual([{ action: "submit_secret", params: { field: "openai_key" } }]);

    // Seal with real WebCrypto P-256 ECDH-ES + AES-256-GCM and verify round-trip decryption!
    const recipient = await globalThis.crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const recipientPubJwk = await globalThis.crypto.subtle.exportKey("jwk", recipient.publicKey);
    const sealed = await vault.sealSecret("openai_key", recipientPubJwk);
    expect(sealed.alg).toBe("ECDH-ES+A256GCM");
    expect(sealed.ciphertext).not.toContain("sk-top-secret-999");

    // Decrypt using recipient private key
    const fromB64Url = (s: string) =>
      Uint8Array.from(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
    const epk = await globalThis.crypto.subtle.importKey(
      "jwk",
      sealed.epk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const shared = await globalThis.crypto.subtle.deriveBits(
      { name: "ECDH", public: epk },
      recipient.privateKey,
      256,
    );
    const hkdf = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
      "deriveKey",
    ]);
    const aesKey = await globalThis.crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(32),
        info: new TextEncoder().encode("sprout:secret:v1:openai_key"),
      },
      hkdf,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64Url(sealed.iv) },
      aesKey,
      fromB64Url(sealed.ciphertext),
    );
    expect(new TextDecoder().decode(plainBuf)).toBe("sk-top-secret-999");
  });

  it("P1-3: supports <select multiple value={[...]} /> and extracts selectedValues", async () => {
    const { root, el } = makeMount();
    const snap: ViewerSnapshot = { protocolVersion: 2, seq: 0, lockedStates: [], states: {} };
    const dispatched: Array<readonly unknown[]> = [];
    await act(async () => {
      root.render(
        <SproutStaticView
          frame={{
            protocolVersion: 2,
            catalogVersion: EMPTY_CATALOG.version,
            stateSeq: snap.seq,
            root: [
              {
                id: "sel_1",
                tag: "select",
                props: { multiple: true, value: ["a", "c"], "data-testid": "multi-sel" },
                events: { change: "h_sel" },
                children: [
                  { id: "o1", tag: "option", props: { value: "a" }, children: ["A"] },
                  { id: "o2", tag: "option", props: { value: "b" }, children: ["B"] },
                  { id: "o3", tag: "option", props: { value: "c" }, children: ["C"] },
                ],
              },
            ],
          }}
          catalog={EMPTY_CATALOG}
          dispatch={(_h, args) => {
            dispatched.push(args);
            return true;
          }}
        />,
      );
    });
    const sel = el.querySelector('[data-testid="multi-sel"]') as HTMLSelectElement;
    expect(sel.multiple).toBe(true);
    expect(Array.from(sel.selectedOptions, (o) => o.value)).toEqual(["a", "c"]);
    const extracted = extractStaticEventArgument({ type: "change", target: sel });
    expect(extracted.$event.selectedValues).toEqual(["a", "c"]);
  });

  it("validates catalog version format eagerly in createComponentRegistry", () => {
    const Dummy = () => null;
    expect(() => createComponentRegistry({ version: "pika", components: { Dummy } })).toThrow(
      /Invalid Sprout catalog version/,
    );
    expect(() => createComponentRegistry({ version: "pika@0", components: { Dummy } })).toThrow(
      /Invalid Sprout catalog version/,
    );
    expect(() => createComponentRegistry({ version: "pika@v1", components: { Dummy } })).toThrow(
      /Invalid Sprout catalog version/,
    );
    expect(createComponentRegistry({ version: "pika@1", components: { Dummy } }).version).toBe("pika@1");
  });
});
