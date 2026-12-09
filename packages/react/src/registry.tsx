/**
 * Thin-passthrough component registration, portal theme/motion bridge, and trusted-native
 * `<HostSecretInput>` slot for `@sprout/react/registry`.
 *
 * Architecture:
 * - Zero QuickJS / `@sprout/core` runtime imports.
 * - `createComponentRegistry()` lets hosts register real React UI library components directly
 *   (e.g. `@botiverse/raft-ui`, `@pika-lab/react`, `@radix-ui/*`, ECharts, Mapbox) with
 *   `$passthrough: true` while retaining `@sprout/protocol`'s security boundary
 *   (`FORBIDDEN_PASSTHROUGH_PROPS`, bounded JSON props, safe callback sanitization).
 * - `<SproutPortalContent>` bridges `scopeClass`, `--sprout-*` theme variables, `reducedMotion`,
 *   containment, and host `sourceFooter` across `document.body` portals.
 * - `<HostSecretInput>` + `<SproutSecretVaultProvider>` keep user secrets strictly in host
 *   React DOM / memory (plaintext never enters QuickJS) with optional WebCrypto P-256 JWE sealing.
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ComponentType, CSSProperties, ReactNode } from "react";
import type { VNodeCatalogPolicy, VNodeComponentPolicy } from "@sprout/protocol";
import { useSproutView } from "./context";
import type { SproutViewContextValue } from "./context";
import { SproutErrorBoundary } from "./SproutFrame";
import { MAX_HOST_NAME_CHARS, formatHostToken } from "./hostText";
import type { SproutCatalog, V2ComponentMap } from "./staticTypes";

const SAFE_COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
const SAFE_CATALOG_VERSION_RE = /^[a-zA-Z0-9._/-]+@[1-9]\d*$/;
const SAFE_SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export interface SproutPortalContentProps {
  readonly children?: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** When true (default), renders the unforgeable host source footer at the bottom of the portal. */
  readonly showSourceFooter?: boolean;
  /** Optional accessible label or custom test id attributes. */
  readonly "data-testid"?: string;
}

/**
 * Wraps portaled overlay content (Popover, Select, DropdownMenu, Tooltip, Dialog) rendered
 * outside `[data-sprout-frame]` so author scoped `<style>`, `--sprout-*` theme variables,
 * `data-sprout-reduced-motion`, paint containment, and unforgeable host source attribution
 * propagate cleanly across the portal boundary.
 */
export function SproutPortalContent({
  children,
  className,
  style,
  showSourceFooter = true,
  "data-testid": testId,
}: SproutPortalContentProps): ReactNode {
  const view = useSproutView();
  const locale = view?.locale ?? "en";
  const mergedClass = [view?.scopeClass, className].filter(Boolean).join(" ") || undefined;
  const mergedStyle: CSSProperties = {
    ...(view?.themeStyle ?? {}),
    contain: "layout style paint",
    ...style,
  };
  const sourceLabel =
    formatHostToken(view?.sourceName, MAX_HOST_NAME_CHARS, true) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");

  return (
    <div
      data-sprout-portal-content=""
      data-sprout-reduced-motion={view?.reducedMotion ? "" : undefined}
      data-testid={testId}
      className={mergedClass}
      style={mergedStyle}
    >
      <div>{children}</div>
      {showSourceFooter ? (
        <div
          data-sprout-source-footer=""
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 10px",
            marginTop: 6,
            fontSize: 11,
            lineHeight: 1.3,
            color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
            backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
            borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
          }}
        >
          {view?.sourceIcon ? (
            <span style={{ display: "inline-flex", width: 14, height: 14 }}>{view.sourceIcon}</span>
          ) : null}
          <bdi style={{ fontWeight: 600 }}>{sourceLabel}</bdi>
        </div>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Trusted-Native Secret Slot & WebCrypto P-256 ECDH-ES + AES-256-GCM Sealer */
/* -------------------------------------------------------------------------- */

export interface SealedSecretEnvelope {
  readonly alg: "ECDH-ES+A256GCM";
  readonly crv: "P-256";
  readonly epk: JsonWebKey;
  readonly iv: string;
  readonly ciphertext: string;
  readonly name: string;
}

export interface SecretFieldMeta {
  readonly name: string;
  readonly filled: boolean;
  readonly lengthClass: "empty" | "short" | "ready";
}

export interface SproutSecretVault {
  /** Registers a live plaintext reader strictly inside host memory; returns unregister fn. */
  registerField(name: string, reader: () => string, clear: () => void): () => void;
  /** Returns non-secret status metadata for a field (never returns plaintext). */
  getFieldMeta(name: string): SecretFieldMeta;
  /** Lists all mounted trusted secret field names in this vault. */
  listFieldNames(): readonly string[];
  /** Reads plaintext strictly inside trusted host submission code (never expose to QuickJS). */
  readSecretForHost(name: string): string | null;
  /** Clears a mounted secret input's DOM/memory value (e.g. after successful sealed submit). */
  clearSecret(name: string): void;
  /** Encrypts the mounted field's plaintext to a recipient P-256 public JWK via WebCrypto. */
  sealSecret(name: string, recipientPublicKeyJwk: JsonWebKey): Promise<SealedSecretEnvelope>;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]!);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHABET[(n >> 18) & 63]!;
    out += B64_ALPHABET[(n >> 12) & 63]!;
    if (i + 1 < bytes.length) out += B64_ALPHABET[(n >> 6) & 63]!;
    if (i + 2 < bytes.length) out += B64_ALPHABET[n & 63]!;
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Encrypts a UTF-8 secret to a recipient NIST P-256 public JWK using WebCrypto
 * ephemeral ECDH + HKDF-SHA256 + AES-256-GCM. Never exposes plaintext to guest sandboxes.
 */
export async function sealSecretP256Jwe(
  name: string,
  plaintext: string,
  recipientPublicKeyJwk: JsonWebKey,
): Promise<SealedSecretEnvelope> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this environment.");
  }
  const recipientKey = await subtle.importKey(
    "jwk",
    recipientPublicKeyJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: recipientKey },
    ephemeral.privateKey,
    256,
  );
  const hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const enc = new TextEncoder();
  const aesKey = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: enc.encode(`sprout:secret:v1:${name}`),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, enc.encode(plaintext)),
  );
  const epk = await subtle.exportKey("jwk", ephemeral.publicKey);
  return {
    alg: "ECDH-ES+A256GCM",
    crv: "P-256",
    epk: { kty: epk.kty, crv: epk.crv, x: epk.x, y: epk.y },
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(ciphertext),
    name,
  };
}

export function createSproutSecretVault(): SproutSecretVault {
  const fields = new Map<string, { reader: () => string; clear: () => void }>();
  return {
    registerField(name, reader, clear) {
      if (!SAFE_SECRET_NAME_RE.test(name)) {
        return () => {};
      }
      const record = { reader, clear };
      fields.set(name, record);
      return () => {
        if (fields.get(name) === record) {
          fields.delete(name);
        }
      };
    },
    getFieldMeta(name) {
      const rec = fields.get(name);
      if (!rec) return { name, filled: false, lengthClass: "empty" };
      const val = rec.reader();
      return {
        name,
        filled: val.length > 0,
        lengthClass: val.length === 0 ? "empty" : val.length < 8 ? "short" : "ready",
      };
    },
    listFieldNames() {
      return [...fields.keys()];
    },
    readSecretForHost(name) {
      const rec = fields.get(name);
      return rec ? rec.reader() : null;
    },
    clearSecret(name) {
      fields.get(name)?.clear();
    },
    async sealSecret(name, recipientPublicKeyJwk) {
      const rec = fields.get(name);
      if (!rec) {
        throw new Error(`Secret field "${name}" is not mounted.`);
      }
      return sealSecretP256Jwe(name, rec.reader(), recipientPublicKeyJwk);
    },
  };
}

const SproutSecretVaultContext = createContext<SproutSecretVault | null>(null);

export interface SproutSecretVaultProviderProps {
  readonly vault?: SproutSecretVault;
  readonly children?: ReactNode;
}

export function SproutSecretVaultProvider({
  vault,
  children,
}: SproutSecretVaultProviderProps): ReactNode {
  const internalVault = useMemo(() => vault ?? createSproutSecretVault(), [vault]);
  return (
    <SproutSecretVaultContext.Provider value={internalVault}>
      {children}
    </SproutSecretVaultContext.Provider>
  );
}

export function useSproutSecretVault(): SproutSecretVault | null {
  return useContext(SproutSecretVaultContext);
}

export interface HostSecretInputProps {
  readonly name?: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly helperText?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
}

/**
 * Trusted-native secret input slot (`<HostSecretInput>`).
 *
 * Security invariants:
 * - Policy enforces `$forbidEvents: true`, `$forbidAuthorStyle: true`, `$forbidFormAncestor: true`.
 * - Plaintext value lives strictly in React state/DOM inside this host component and is NEVER
 *   passed to QuickJS `dispatch`, VNode props, or ancestor `<form>` elements.
 * - Marked `data-sprout-secret=""` so `extractVNodeEventArgument` redacts any bubbled events.
 * - Renders an unforgeable host security badge indicating the agent cannot read the secret.
 */
export function HostSecretInput({
  name = "secret",
  label,
  placeholder,
  helperText,
  required = false,
  disabled = false,
}: HostSecretInputProps): ReactNode {
  const view = useSproutView();
  const vault = useSproutSecretVault();
  const inputId = useId();
  const locale = view?.locale ?? "en";
  const isReadOnly = view?.readOnly === true || disabled;
  const safeName = typeof name === "string" && SAFE_SECRET_NAME_RE.test(name) ? name : "secret";
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const valueRef = useRef("");
  valueRef.current = value;

  const clear = useCallback(() => {
    valueRef.current = "";
    setValue("");
    setRevealed(false);
  }, []);

  useEffect(() => {
    if (!vault) return;
    return vault.registerField(safeName, () => valueRef.current, clear);
  }, [vault, safeName, clear]);

  const badgeText =
    locale === "zh"
      ? "端到端加密 · Agent 无法读取"
      : "End-to-end encrypted · agent cannot read";

  return (
    <div
      data-sprout-secret=""
      data-sprout-secret-name={safeName}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "10px 12px",
        borderRadius: 8,
        border: "1px solid var(--sprout-border, rgba(128,128,128,0.3))",
        backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
      }}
      onInput={(e) => e.stopPropagation()}
      onChange={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        {label ? (
          <label
            htmlFor={inputId}
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "var(--sprout-fg, inherit)",
            }}
          >
            {label}
            {required ? " *" : ""}
          </label>
        ) : (
          <span />
        )}
        <span
          data-sprout-secret-badge=""
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: "var(--sprout-fg-muted, #475569)",
          }}
        >
          {badgeText}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input
          id={inputId}
          type={revealed ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          aria-required={required || undefined}
          disabled={isReadOnly}
          placeholder={placeholder}
          value={value}
          onChange={(e) => {
            e.stopPropagation();
            if (isReadOnly) return;
            valueRef.current = e.currentTarget.value;
            setValue(e.currentTarget.value);
          }}
          style={{
            flex: 1,
            minWidth: 0,
            padding: "6px 10px",
            borderRadius: 6,
            fontSize: 13,
            border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
            backgroundColor: "var(--sprout-bg, #ffffff)",
            color: "var(--sprout-fg, inherit)",
          }}
        />
        {!isReadOnly ? (
          <button
            type="button"
            data-sprout-secret-toggle=""
            aria-pressed={revealed}
            onClick={(e) => {
              e.stopPropagation();
              setRevealed((r) => !r);
            }}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 500,
              cursor: "pointer",
              border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
              backgroundColor: "var(--sprout-bg, #ffffff)",
              color: "var(--sprout-fg, inherit)",
            }}
          >
            {revealed ? (locale === "zh" ? "隐藏" : "Hide") : locale === "zh" ? "显示" : "Show"}
          </button>
        ) : null}
      </div>
      {helperText ? (
        <div style={{ fontSize: 12, color: "var(--sprout-fg-muted, #475569)" }}>{helperText}</div>
      ) : null}
    </div>
  );
}

export const HOST_SECRET_INPUT_POLICY: VNodeComponentPolicy = {
  $forbidEvents: true,
  $forbidAuthorStyle: true,
  $forbidFormAncestor: true,
  name: "string",
  label: "string",
  placeholder: "string",
  helperText: "string",
  required: "boolean",
  disabled: "boolean",
};

export function createHostSecretInputEntry(): RegisteredComponentEntry {
  return {
    component: HostSecretInput,
    policy: HOST_SECRET_INPUT_POLICY,
    trustedSecret: true,
    signature: "name: string, label?: string, placeholder?: string, helperText?: string, required?: boolean",
    description:
      "Host-owned encrypted secret input slot. Plaintext never enters the sandbox; host seals and submits it directly.",
  };
}

/* -------------------------------------------------------------------------- */
/*  Thin-Passthrough Component Registry (`createComponentRegistry`)            */
/* -------------------------------------------------------------------------- */

export interface RegisteredComponentEntry {
  // oxlint-disable-next-line typescript/no-explicit-any -- Registry wraps arbitrary real React components.
  readonly component: ComponentType<any>;
  /** Optional policy override merged onto `{ $passthrough: true }` (unless `policy.$passthrough === false`). */
  readonly policy?: VNodeComponentPolicy;
  /** Compact AX prop/event signature shown to the authoring LLM in `HostManifest`. */
  readonly signature?: string;
  /** Optional short 1-line component note for the authoring LLM. */
  readonly description?: string;
  /** Named JSX slot prop keys (e.g. `["trigger", "content"]`). */
  readonly slots?: readonly string[];
  /** Optional child tag allowlist. Omit for unrestricted children. */
  readonly children?: readonly string[];
  /** Wrap rendered output in `<SproutErrorBoundary>` to isolate runtime errors from third-party widgets. */
  readonly isolateErrors?: boolean;
  /** Mark as a trusted-native secret control (`$forbidEvents`, `$forbidAuthorStyle`, `$forbidFormAncestor`). */
  readonly trustedSecret?: boolean;
  /** Optional thin prop adapter (e.g. mapping Sprout `view.readOnly` onto a third-party `disabled` prop). */
  // oxlint-disable-next-line typescript/no-explicit-any -- Thin host prop adapter.
  readonly mapProps?: (props: Record<string, any>, view: SproutViewContextValue | null) => Record<string, any>;
}

// oxlint-disable-next-line typescript/no-explicit-any -- Direct React component registration shorthand.
export type ComponentRegistration = ComponentType<any> | RegisteredComponentEntry;

export interface ComponentRegistryConfig {
  /** Version string (e.g. `"raft-ui@2"`, `"pika@1"`, `"open@1"`). */
  readonly version: string;
  /** Map of PascalCase component names to real React components or registration descriptors. */
  readonly components: Readonly<Record<string, ComponentRegistration>>;
  /** When true, automatically registers the trusted `<HostSecretInput>` slot. */
  readonly includeHostSecretInput?: boolean;
  /** Default `isolateErrors` behavior for all registered components (default `false`). */
  readonly isolateErrorsByDefault?: boolean;
}

export interface RegistryComponentMetadata {
  readonly signature?: string;
  readonly description?: string;
  readonly slots?: readonly string[];
}

export interface SproutComponentRegistry {
  readonly version: string;
  /** Ready-to-pass `SproutCatalog` for `<SproutView catalog={registry.catalog} />`. */
  readonly catalog: SproutCatalog;
  /** Compact metadata map ready to embed in `HostManifest.catalog`. */
  readonly catalogMetadata: Readonly<Record<string, RegistryComponentMetadata>>;
  /** Formats compact authoring signatures for LLM prompts / `buildHostContract`. */
  formatSignatures(): string;
}

function isReactComponentType(value: unknown): boolean {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function isRegistrationEntry(reg: ComponentRegistration): reg is RegisteredComponentEntry {
  return (
    typeof reg === "object" &&
    reg !== null &&
    !("$$typeof" in reg) &&
    "component" in reg &&
    isReactComponentType((reg as RegisteredComponentEntry).component)
  );
}

/**
 * Formats compact component authoring signatures from a `SproutComponentRegistry` or metadata map.
 */
export function formatRegistrySignatures(
  source: SproutComponentRegistry | Readonly<Record<string, RegistryComponentMetadata>>,
): string {
  const meta =
    "catalogMetadata" in source &&
    typeof (source as SproutComponentRegistry).formatSignatures === "function"
      ? (source as SproutComponentRegistry).catalogMetadata
      : (source as Readonly<Record<string, RegistryComponentMetadata>>);
  const lines: string[] = [];
  for (const [name, info] of Object.entries(meta)) {
    const parts: string[] = [];
    if (info.signature) parts.push(info.signature);
    if (info.slots && info.slots.length > 0) parts.push(`slots: ${info.slots.join(", ")}`);
    const sig = parts.length > 0 ? `(${parts.join("; ")})` : "";
    const desc = info.description ? ` — ${info.description}` : "";
    lines.push(`<${name}>${sig}${desc}`);
  }
  return lines.join("\n");
}

/**
 * Creates a thin-passthrough `SproutCatalog` + `HostManifest` metadata directly from real React
 * components with zero hand-written prop whitelists or wrapper dialects.
 */
export function createComponentRegistry(config: ComponentRegistryConfig): SproutComponentRegistry {
  if (typeof config.version !== "string" || !SAFE_CATALOG_VERSION_RE.test(config.version)) {
    throw new Error(
      `Invalid Sprout catalog version "${String(config.version)}": expected "<name>@<positive-int>" (e.g. "raft-ui@1", "pika@1").`,
    );
  }
  const policy: Record<string, VNodeComponentPolicy> = {};
  const components: Record<string, ComponentType<Record<string, unknown>>> = {};
  const catalogMetadata: Record<string, RegistryComponentMetadata> = {};

  const entries: Array<[string, ComponentRegistration]> = Object.entries(config.components);
  if (config.includeHostSecretInput && !Object.hasOwn(config.components, "HostSecretInput")) {
    entries.push(["HostSecretInput", createHostSecretInputEntry()]);
  }

  for (const [name, reg] of entries) {
    if (!SAFE_COMPONENT_NAME_RE.test(name)) {
      throw new Error(
        `Invalid Sprout component name "${name}": must be PascalCase matching ${SAFE_COMPONENT_NAME_RE.source}.`,
      );
    }
    const entry: RegisteredComponentEntry = isRegistrationEntry(reg)
      ? reg
      : { component: reg };

    const mergedPolicy: Record<string, unknown> = {
      ...(entry.trustedSecret ? {} : { $passthrough: true }),
      ...(entry.policy ?? {}),
    };
    if (entry.slots && entry.slots.length > 0 && !mergedPolicy.$slots) {
      mergedPolicy.$slots = [...entry.slots];
    }
    if (entry.children && entry.children.length > 0 && !mergedPolicy.$children) {
      mergedPolicy.$children = [...entry.children];
    }
    if (entry.trustedSecret) {
      mergedPolicy.$forbidEvents = true;
      mergedPolicy.$forbidAuthorStyle = true;
      mergedPolicy.$forbidFormAncestor = true;
    }
    policy[name] = mergedPolicy as VNodeComponentPolicy;

    const BaseComp = entry.component;
    const isolate = entry.isolateErrors ?? config.isolateErrorsByDefault === true;
    const mapProps = entry.mapProps;

    if (!isolate && !mapProps) {
      components[name] = BaseComp;
    } else {
      const Wrapped = function SproutRegisteredComponent(props: Record<string, unknown>): ReactNode {
        const view = useSproutView();
        const nextProps = mapProps ? mapProps(props, view) : props;
        const rendered = createElement(BaseComp, nextProps);
        if (!isolate) return rendered;
        return createElement(
          SproutErrorBoundary,
          { locale: view?.locale ?? "en" },
          rendered,
        );
      };
      Wrapped.displayName = `Sprout(${name})`;
      components[name] = Wrapped;
    }

    catalogMetadata[name] = {
      ...(entry.signature ? { signature: entry.signature } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.slots && entry.slots.length > 0 ? { slots: [...entry.slots] } : {}),
    };
  }

  const componentNames = Object.keys(components);
  const catalog: SproutCatalog = {
    version: config.version,
    policy: policy as VNodeCatalogPolicy,
    components: components as V2ComponentMap,
    componentNames,
  };

  return {
    version: config.version,
    catalog,
    catalogMetadata,
    formatSignatures: () => formatRegistrySignatures(catalogMetadata),
  };
}
