// @vitest-environment jsdom
import { act, forwardRef } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as sproutCore from "@sprout-build/core";
import type { ViewerSnapshot } from "@sprout-build/protocol";
import { SproutView } from "../src/view";
import { SproutStaticView, extractStaticEventArgument } from "../src/static";
import {
  SproutPortalContent,
  SproutSecretVaultProvider,
  createComponentRegistry,
  createSproutSecretVault,
  formatRegistrySignatures,
} from "../src/registry";
import type { SproutComponentRegistry } from "../src/staticTypes";
import { EMPTY_COMPONENT_REGISTRY } from "../src/staticTypes";
import { AUTHOR, flushMicrotasks as flushBase, setNativeInputValue } from "./helpers";

const EMPTY_COMPONENTS: SproutComponentRegistry = EMPTY_COMPONENT_REGISTRY;
const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function makeMount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  mountedRoots.push({ root, el });
  return { root, el };
}

function flushMicrotasks(rounds = 8): Promise<void> {
  return flushBase(rounds);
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

describe("@sprout-build/react hardening: strict compile lock, thin-passthrough registry & HostSecretInput", () => {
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
          components={EMPTY_COMPONENTS}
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
          components={EMPTY_COMPONENTS}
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
            components={EMPTY_COMPONENTS}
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
    function MySlotCard({
      extra,
      children,
      ...rest
    }: {
      extra?: ReactNode;
      children?: ReactNode;
      [k: string]: unknown;
    }) {
      // Spread `...rest` directly onto DOM `<section>` just like real thin-passthrough UI libs
      // (`@pika-lab/react` Card, `@botiverse/raft-ui` Card) to verify no synthetic `slots` prop leaks.
      return (
        <section {...rest} data-testid="slot-card">
          <div data-testid="slot-extra">{extra}</div>
          <div data-testid="slot-body">{children}</div>
        </section>
      );
    }
    function MyPortalOverlay({ children }: { children?: ReactNode }) {
      return <SproutPortalContent data-testid="portal-box">{children}</SproutPortalContent>;
    }

    const registry = createComponentRegistry({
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
            components={registry}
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
          components={EMPTY_COMPONENTS}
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

  it("validates PascalCase component names eagerly in createComponentRegistry", () => {
    const Dummy = () => null;
    expect(() => createComponentRegistry({ components: { badName: Dummy } })).toThrow(
      /Invalid Sprout component name/,
    );
    expect(() => createComponentRegistry({ components: { "123Bad": Dummy } })).toThrow(
      /Invalid Sprout component name/,
    );
    expect(createComponentRegistry({ components: { Dummy } }).componentNames).toEqual(["Dummy"]);
  });

  it("propagates guest e.stopPropagation() synchronously to host React DOM so nested buttons never bubble or trigger stale-frame notices", async () => {
    const { root, el } = makeMount();
    const source = `
      export default function NestedClickCard() {
        const [selected, setSelected] = useState("none");
        const [outerClicks, setOuterClicks] = useState(0);
        const toggle = (name) => setSelected((cur) => (cur === name ? "none" : name));
        return (
          <div
            data-testid="outer-row"
            onClick={() => {
              setOuterClicks((n) => n + 1);
              toggle("ramen");
            }}
          >
            <span data-testid="selected">{selected}</span>
            <span data-testid="outer-count">{outerClicks}</span>
            <button
              type="button"
              data-testid="inner-vote"
              onClick={(e) => {
                e.stopPropagation();
                toggle("ramen");
              }}
            >
              Vote
            </button>
          </div>
        );
      }
    `;
    await act(async () => {
      root.render(
        <SproutView
          messageId="nested-stop-prop"
          source={source}
          actor={AUTHOR}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushBase();

    expect(el.querySelector('[data-testid="selected"]')?.textContent).toBe("none");
    await act(async () => {
      (el.querySelector('[data-testid="inner-vote"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="selected"]')?.textContent).toBe("ramen");
    expect(el.querySelector('[data-testid="outer-count"]')?.textContent).toBe("0");
    expect(el.textContent).not.toContain("just updated");

    // Clicking the outer row directly still works as expected.
    await act(async () => {
      (el.querySelector('[data-testid="outer-row"]') as HTMLDivElement).click();
    });
    expect(el.querySelector('[data-testid="selected"]')?.textContent).toBe("none");
    expect(el.querySelector('[data-testid="outer-count"]')?.textContent).toBe("1");
  });

  it("still stops DOM bubbling when a guest click handler calls e.stopPropagation() and then throws", async () => {
    const { root, el } = makeMount();
    const source = `
      export default function ThrowingInnerCard() {
        const [outerClicks, setOuterClicks] = useState(0);
        return (
          <div data-testid="outer-row" onClick={() => setOuterClicks((n) => n + 1)}>
            <span data-testid="outer-count">{outerClicks}</span>
            <button
              type="button"
              data-testid="inner-throw"
              onClick={(e) => {
                e.stopPropagation();
                throw new Error("boom after stopPropagation");
              }}
            >
              Boom
            </button>
          </div>
        );
      }
    `;
    await act(async () => {
      root.render(
        <SproutView
          messageId="throwing-stop-prop"
          source={source}
          actor={AUTHOR}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushBase();

    await act(async () => {
      (el.querySelector('[data-testid="inner-throw"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="outer-count"]')?.textContent).toBe("0");
  });
});
