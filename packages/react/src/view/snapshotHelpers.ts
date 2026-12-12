/**
 * Pure snapshot, warm-cache validation, SVG scope prefix, and stage-lock helpers for `<SproutView>`.
 */
import {
  ALLOWED_HTML_TAGS,
  CONTROLLED_SVG_TAGS,
  ID_LIST_HTML_ATTRS,
  NAME_SCOPED_HTML_TAGS,
  SVG_FRAGMENT_REF_TAGS,
  scopeCss,
  validateVNodeTree,
} from "@sprout-build/protocol/vnode";
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  SproutDeclaration,
  StaticTreeSnapshot,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout-build/protocol";
import type { SproutRuntime } from "@sprout-build/core";
import {
  KNOWN_RUNTIME_SCOPE_PREFIX_RE,
  isPlainRecord,
  readOwnData,
  safeIsArray,
} from "../constants.js";
import type { SproutTheme } from "../SproutFrame.js";
import type { HostPendingStageConfirm, SproutComponentRegistry } from "../staticTypes.js";

const SCOPED_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)$/;
const INLINE_STYLE_LOCAL_URL_RE = /\burl\(#([A-Za-z_][A-Za-z0-9_.:-]*)\)/gi;
const SVG_PAINT_URL_PROPS: ReadonlySet<string> = new Set([
  "clipPath",
  "fill",
  "stroke",
  "stopColor",
]);

function stripOneRuntimeScopePrefix(rawId: string): string {
  return rawId.replace(KNOWN_RUNTIME_SCOPE_PREFIX_RE, "");
}

function normalizeInlineStyleUrls(styleObj: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(styleObj)) {
    if (typeof v === "string" && v.includes("url(#")) {
      const next = v.replace(
        INLINE_STYLE_LOCAL_URL_RE,
        (_m, id: string) => `url(#${stripOneRuntimeScopePrefix(id)})`,
      );
      if (next !== v) changed = true;
      out[k] = next;
    } else {
      out[k] = v;
    }
  }
  return changed ? out : styleObj;
}

function normalizeScopedElementProps(
  tag: string,
  props: Record<string, unknown>,
): Record<string, unknown> {
  const isHtml = ALLOWED_HTML_TAGS.has(tag);
  const isSvg = CONTROLLED_SVG_TAGS.has(tag);
  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(props)) {
    let next: unknown = v;
    if (k === "style" && isPlainRecord(v)) {
      next = normalizeInlineStyleUrls(v);
    } else if (isHtml) {
      if (k === "id" && typeof v === "string") {
        next = stripOneRuntimeScopePrefix(v);
      } else if (k === "name" && NAME_SCOPED_HTML_TAGS.has(tag) && typeof v === "string") {
        next = stripOneRuntimeScopePrefix(v);
      } else if (ID_LIST_HTML_ATTRS.has(k) && typeof v === "string") {
        next = v
          .split(/\s+/)
          .map((tok) => (tok ? stripOneRuntimeScopePrefix(tok) : tok))
          .join(" ");
      } else if (k === "href" && tag === "a" && typeof v === "string" && v.startsWith("#")) {
        next = `#${stripOneRuntimeScopePrefix(v.slice(1))}`;
      }
    } else if (isSvg) {
      if (k === "id" && typeof v === "string") {
        next = stripOneRuntimeScopePrefix(v);
      } else if (
        k === "href" &&
        SVG_FRAGMENT_REF_TAGS.has(tag) &&
        typeof v === "string" &&
        v.startsWith("#")
      ) {
        next = `#${stripOneRuntimeScopePrefix(v.slice(1))}`;
      } else if (SVG_PAINT_URL_PROPS.has(k) && typeof v === "string") {
        const m = SCOPED_LOCAL_URL_REF_RE.exec(v.trim());
        if (m) next = `url(#${stripOneRuntimeScopePrefix(m[1]!)})`;
      }
    }
    if (next !== v) changed = true;
    out[k] = next;
  }

  return changed ? out : props;
}

function normalizeVNodeForReplay(node: ProtocolVNode): ProtocolVNode {
  if (typeof node === "string") {
    // Text content is NEVER relaxed: any text change must be treated as a card update.
    return node;
  }
  if (node.tag === "style" && Array.isArray(node.children)) {
    const rawCss = node.children.filter((c): c is string => typeof c === "string").join("");
    const normalizedCss = scopeCss(
      rawCss,
      "",
      "",
      undefined,
      (id) => stripOneRuntimeScopePrefix(id) || id,
    ).css;
    return { ...node, children: [normalizedCss] };
  }
  const nextProps = isPlainRecord(node.props)
    ? (normalizeScopedElementProps(node.tag, node.props) as ProtocolVElement["props"])
    : node.props;
  const nextChildren = node.children ? node.children.map(normalizeVNodeForReplay) : node.children;
  let nextSlots = node.slots;
  if (node.slots) {
    const mappedSlots: Record<string, readonly ProtocolVNode[]> = {};
    for (const [slotName, slotNodes] of Object.entries(node.slots)) {
      mappedSlots[slotName] = slotNodes.map(normalizeVNodeForReplay);
    }
    nextSlots = mappedSlots;
  }
  return {
    ...node,
    ...(nextProps !== undefined ? { props: nextProps } : {}),
    ...(nextChildren !== undefined ? { children: nextChildren } : {}),
    ...(nextSlots !== undefined ? { slots: nextSlots } : {}),
  };
}

/**
 * Unwraps the synthetic `sp_frag_root` wrapper emitted by `toStaticTreeSnapshot()` for multi-root
 * fragment frames so snapshot root arrays match live `frame.root` arrays during replay checks.
 */
export function unwrapStaticSnapshotRoot(root: ProtocolVNode): readonly ProtocolVNode[] {
  if (
    typeof root === "object" &&
    root !== null &&
    root.id === "sp_frag_root" &&
    root.tag === "div" &&
    Array.isArray(root.children) &&
    isPlainRecord(root.props) &&
    Object.keys(root.props).length === 1 &&
    isPlainRecord(root.props.style) &&
    Object.keys(root.props.style).length === 1 &&
    root.props.style.display === "contents"
  ) {
    return root.children;
  }
  return [root];
}

/**
 * Serializes a VNode root list for pre-hydration replay parity comparison, relaxing ONLY
 * sanitizer-applied runtime scope prefixes (`spv2_<n>_` / `sc_`) inside scoped attributes
 * (`id`, `name`, `htmlFor`, `aria-*` ID lists, local `#href`, SVG paint/clip `url(#...)`,
 * and `<style>` ID refs). Body text and all non-scoped props remain compared byte-for-byte.
 */
export function normalizeScopePrefixesJson(root: readonly ProtocolVNode[]): string {
  return JSON.stringify(root.map(normalizeVNodeForReplay));
}

export function normalizeSnapshotProp(raw: unknown): ViewerSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawSeq = readOwnData(raw, "seq");
  const seq =
    typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0;
  const rawLocked = readOwnData(raw, "lockedStates");
  const lockedStates: string[] = [];
  if (safeIsArray(rawLocked)) {
    try {
      const lim = Math.min(rawLocked.length, 256);
      for (let i = 0; i < lim; i++) {
        const d = Object.getOwnPropertyDescriptor(rawLocked, i);
        if (d && "value" in d && typeof d.value === "string") lockedStates.push(d.value);
      }
    } catch {
      // Ignore hostile proxy traps on lockedStates.
    }
  }
  const rawStates = readOwnData(raw, "states");
  const states: Record<string, unknown> = {};
  if (isPlainRecord(rawStates)) {
    try {
      for (const k of Object.keys(rawStates)) {
        const v = readOwnData(rawStates, k);
        if (isPlainRecord(v)) states[k] = v;
      }
    } catch {
      // Ignore hostile proxy traps on states.
    }
  }
  return {
    protocolVersion: 2,
    seq,
    lockedStates,
    states: states as ViewerSnapshot["states"],
  };
}

export function safeRenderFallback(rt: SproutRuntime | null): string {
  if (!rt) return "";
  try {
    return rt.renderPlainTextFallback();
  } catch {
    return "";
  }
}

export function resolveColorScheme(theme?: SproutTheme | "light" | "dark"): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (typeof theme === "object" && theme?.mode === "dark") return "dark";
  return "light";
}

export function isValidWarmCache(
  initialSnapshot: StaticTreeSnapshot | null | undefined,
  components: SproutComponentRegistry,
  messageId: string,
  sourceHash: string,
  snapshot: ViewerSnapshot | undefined,
  allowExternalImageUrls = false,
): initialSnapshot is StaticTreeSnapshot {
  if (!isPlainRecord(initialSnapshot)) return false;
  if (initialSnapshot.protocolVersion !== 2) return false;
  // Per security review #5 (r3): warm-cached snapshots MUST explicitly carry matching
  // `messageId` AND `sourceHash` bindings; omitted or mismatched bindings are treated as stale.
  if (typeof initialSnapshot.messageId !== "string" || initialSnapshot.messageId !== messageId) {
    return false;
  }
  if (typeof initialSnapshot.sourceHash !== "string" || initialSnapshot.sourceHash !== sourceHash) {
    return false;
  }
  if (
    typeof initialSnapshot.stateSeq !== "number" ||
    !Number.isSafeInteger(initialSnapshot.stateSeq) ||
    initialSnapshot.stateSeq < 0
  ) {
    return false;
  }
  // Never trust a cached snapshot claiming a `stateSeq` ahead of the authoritative server
  // `snapshot.seq` (or > 0 when no server `snapshot` is provided).
  const maxAllowedSeq =
    snapshot !== undefined &&
    typeof snapshot.seq === "number" &&
    Number.isSafeInteger(snapshot.seq) &&
    snapshot.seq >= 0
      ? snapshot.seq
      : 0;
  if (initialSnapshot.stateSeq > maxAllowedSeq) {
    return false;
  }
  if (!isPlainRecord(initialSnapshot.root)) return false;
  return validateVNodeTree(initialSnapshot.root, components.rules, { allowExternalImageUrls }).ok;
}

export function isStageConfirmStillValid(
  rt: SproutRuntime,
  pending: HostPendingStageConfirm,
  overrideSnapshot?: ViewerSnapshot,
): boolean {
  const confirmed = overrideSnapshot ?? rt.confirmedViewerSnapshot;
  if (confirmed.lockedStates.includes(pending.state)) return false;
  const spec = rt.declaration.shared[pending.state];
  if (!spec || spec.kind !== "stage") return false;
  const st = confirmed.states[pending.state] as ViewerStageState | undefined;
  const currentStage = st?.current ?? spec.initial ?? spec.stages[0] ?? "";
  if (currentStage === pending.targetStage) return false;
  const edgeKey = `${currentStage}->${pending.targetStage}`;
  if (!Object.hasOwn(spec.advance, edgeKey)) return false;
  return rt.getPendingOps().some((o) => o.opId === pending.opId);
}

export function resolveStageLockerName(
  declaration: SproutDeclaration | null,
  snapshot: ViewerSnapshot | null,
  lockedStateName: string,
): string | null {
  if (
    !isPlainRecord(declaration) ||
    !isPlainRecord(declaration.shared) ||
    !isPlainRecord(snapshot) ||
    !isPlainRecord(snapshot.states)
  ) {
    return null;
  }
  for (const [name, spec] of Object.entries(declaration.shared)) {
    if (!isPlainRecord(spec) || spec.kind !== "stage") continue;
    const st = snapshot.states[name] as ViewerStageState | undefined;
    if (!isPlainRecord(st) || typeof st.current !== "string") continue;
    const locks = isPlainRecord(spec.locks) ? spec.locks : null;
    const locksForCurrent = locks ? locks[st.current] : undefined;
    if (
      Array.isArray(locksForCurrent) &&
      locksForCurrent.includes(lockedStateName) &&
      typeof st.updatedBy === "string" &&
      st.updatedBy
    ) {
      return st.updatedBy;
    }
  }
  return null;
}
