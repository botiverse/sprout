/**
 * Thin-passthrough component registry (`createComponentRegistry`) and signature formatter.
 */
import { createElement } from "react";
import type { ComponentType, ReactNode } from "react";
import type { ComponentRegistryPolicy, HostComponentRules } from "@sprout-build/protocol";
import { SAFE_COMPONENT_NAME_RE } from "../constants.js";
import { useSproutView } from "../context.js";
import type { SproutViewContextValue } from "../context.js";
import { SproutErrorBoundary } from "../SproutFrame.js";
import type {
  RegistryComponentMetadata,
  SproutComponentRegistry,
  V2ComponentMap,
} from "../staticTypes.js";
import { HOST_SECRET_INPUT_RULES, HostSecretInput } from "./HostSecretInput.js";

export interface RegisteredComponentEntry {
  // oxlint-disable-next-line typescript/no-explicit-any -- Registry wraps arbitrary real React components.
  readonly component: ComponentType<any>;
  /** Optional structural/security rules (`$slots`, `$children`, `$allowedParents`, `$forbid*`). */
  readonly rules?: HostComponentRules;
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
  /** Map of PascalCase component names to real React components or registration descriptors. */
  readonly components: Readonly<Record<string, ComponentRegistration>>;
  /** When true, automatically registers the trusted `<HostSecretInput>` slot. */
  readonly includeHostSecretInput?: boolean;
  /** Default `isolateErrors` behavior for all registered components (default `false`). */
  readonly isolateErrorsByDefault?: boolean;
}

export function createHostSecretInputEntry(): RegisteredComponentEntry {
  return {
    component: HostSecretInput,
    rules: HOST_SECRET_INPUT_RULES,
    trustedSecret: true,
    signature: "name: string, label?: string, placeholder?: string, helperText?: string, required?: boolean",
    description:
      "Host-owned encrypted secret input slot. Plaintext never enters the sandbox; host seals and submits it directly.",
  };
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
    "rules" in source &&
    "components" in source &&
    typeof (source as SproutComponentRegistry).formatSignatures === "function"
      ? ((source as SproutComponentRegistry).metadata ?? {})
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
 * Creates a thin-passthrough `SproutComponentRegistry` directly from real React
 * components with zero hand-written prop whitelists or wrapper dialects.
 */
export function createComponentRegistry(config: ComponentRegistryConfig): SproutComponentRegistry {
  const rules: Record<string, HostComponentRules> = {};
  const components: Record<string, ComponentType<Record<string, unknown>>> = {};
  const metadata: Record<string, RegistryComponentMetadata> = {};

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

    const mergedRules: Record<string, unknown> = {
      ...(entry.rules ?? {}),
    };
    if (entry.slots && entry.slots.length > 0 && !mergedRules.$slots) {
      mergedRules.$slots = [...entry.slots];
    }
    if (entry.children && entry.children.length > 0 && !mergedRules.$children) {
      mergedRules.$children = [...entry.children];
    }
    if (entry.trustedSecret) {
      mergedRules.$forbidEvents = true;
      mergedRules.$forbidAuthorStyle = true;
      mergedRules.$forbidFormAncestor = true;
    }
    rules[name] = mergedRules as HostComponentRules;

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

    metadata[name] = {
      ...(entry.signature ? { signature: entry.signature } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.slots && entry.slots.length > 0 ? { slots: [...entry.slots] } : {}),
    };
  }

  const componentNames = Object.keys(components);

  return {
    rules: rules as ComponentRegistryPolicy,
    components: components as V2ComponentMap,
    componentNames,
    metadata,
    formatSignatures: () => formatRegistrySignatures(metadata),
  };
}
