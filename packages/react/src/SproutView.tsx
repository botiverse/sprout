/**
 * `<SproutView>` — V2 lazy-hydrating Sprout card view.
 *
 * Zero-JS first paint & lazy hydration architecture:
 * - Path A (warm cache): renders `initialSnapshot` via `<SproutStaticView>` with ZERO
 *   `@sprout/core` / QuickJS loaded. On first interaction, dynamically imports `@sprout/core`,
 *   hydrates `SproutRuntime`, verifies exact tree + `stateSeq` parity, and safely replays the click.
 * - Path B (cold cache): renders `<SproutFallbackView>` plain text (no premature spinner),
 *   hydrates only when intersecting the viewport, shows a subtle skeleton only if cold start > 1s,
 *   then fades in live UI once and emits `onStaticSnapshot` for local caching.
 * - Host-owned UX timers & status rows (`raft-design#1616`): 1s pending threshold (faint passive
 *   state inside the card, out-of-box status row outside), 5s delayed `list.remove` Undo rows
 *   outside `[data-sprout-content]`, modal irreversible stage confirmation with action-named
 *   primary button, out-of-box `ifSeq` conflict rows linked via `aria-describedby`, rule vs
 *   transport rejection separation, >3 row folding, offline >5s read-only result mode, and
 *   unforgeable transparency row.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import {
  LIST_REMOVE_UNDO_DELAY_MS,
  OFFLINE_READONLY_DELAY_MS,
  PENDING_INDICATOR_DELAY_MS,
} from "@sprout/protocol";
import { computeSourceHash, isSafeHttpUrl, validateVNodeTree } from "@sprout/protocol/vnode";
import type {
  ActorIdentity,
  AnonymityMode,
  LocalPendingOp,
  OpConflictDetail,
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  SharedOpRequest,
  SharedStateSpec,
  SproutDeclaration,
  SproutOpRejectCode,
  StageStateSpec,
  StaticTreeSnapshot,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout/protocol";
import type {
  Diagnostic,
  HostManifest,
  LocalOpMeta,
  ModulePolicy,
  ModuleResolver,
  ResolveResource,
  ResourcePolicy,
  SandboxPool,
  SproutRuntime,
  V2SurfaceFrame,
} from "@sprout/core";
import {
  DefaultHostChrome,
  HOST_TOKEN_CHIP_STYLE,
  deriveHostTransparency,
  deriveStageBadge,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState";
import {
  MAX_STAGE_NAME_CHARS,
  formatHostToken,
  formatStageConfirmTitle,
  formatStageFallbackAction,
  sanitizeHostDisplayText,
} from "./hostText";
import {
  isSlowKeyPaused,
  nextSvgScopePrefix,
  setEngineBooting,
  setSlowKeyPaused,
} from "./context";
import { SproutFallbackView, compareCatalogVersions } from "./SproutFallbackView";
import type { SproutTheme } from "./SproutFrame";
import { SproutStaticView } from "./SproutStaticView";
import type { SlowCardEvent } from "./SproutStaticView";
import type {
  ConflictFieldMeta,
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostPendingStageConfirm,
  HostRuleRejectionNotice,
  HostTransportFailureNotice,
  HostWakeLogEntry,
  SharedOpAck,
  SproutCatalog,
  SproutLocale,
} from "./staticTypes";

export interface SproutCoreModule {
  readonly initEngine: typeof import("@sprout/core").initEngine;
  readonly getEngine: typeof import("@sprout/core").getEngine;
  readonly SproutRuntime: typeof import("@sprout/core").SproutRuntime;
  readonly toStaticTreeSnapshot: typeof import("@sprout/core").toStaticTreeSnapshot;
  readonly ModuleResolver?: typeof import("@sprout/core").ModuleResolver;
}

export interface SproutViewHandle {
  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): void;
  rejectSharedOp(
    opId: string,
    code: SproutOpRejectCode,
    message?: string,
    conflict?: OpConflictDetail,
  ): void;
  failSharedOpTransport(opId: string, message?: string): void;
  setViewerSnapshot(snapshot: ViewerSnapshot): void;
  getStaticSnapshot(): StaticTreeSnapshot | null;
  renderPlainTextFallback(): string;
}

export interface SproutViewProps {
  readonly messageId: string;
  readonly source: string;
  readonly streaming?: boolean;
  readonly catalog: SproutCatalog;
  readonly actor: ActorIdentity;
  readonly snapshot?: ViewerSnapshot;
  /** Optional local/server cached static tree for Path A zero-JS first paint. */
  readonly initialSnapshot?: StaticTreeSnapshot | null;
  /** Optional pre-extracted static declaration (enables Path A/B header badge & transparency pre-hydration). */
  readonly declaration?: SproutDeclaration | null;
  /** Optional declared catalog version for pre-hydration version downgrade checks. */
  readonly declaredCatalogVersion?: string;
  /** Deterministic plain-text fallback for Path B cold first paint & unknown version downgrade. */
  readonly fallbackText?: string;
  readonly pool?: SandboxPool | null;
  readonly chatContext?: string | null;
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly reducedMotion?: boolean;
  readonly theme?: SproutTheme | "light" | "dark";
  readonly locale?: SproutLocale;
  readonly anonymityMode?: AnonymityMode;
  readonly authorName?: string;
  readonly agentName?: string;
  /** Display name of the card's sender/source (used in overlay `sourceFooter` & as transparency fallback). */
  readonly sourceName?: string;
  /** Optional host-drawn app/sender icon rendered in overlay `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
  readonly wakeLogs?: readonly HostWakeLogEntry[];
  readonly label?: ReactNode;
  readonly footer?: ReactNode;
  readonly maxHeight?: string | number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly confirmIrreversibleStage?: boolean;
  readonly delayedRemoveMs?: number;
  readonly pendingDelayMs?: number;
  readonly offlineReadOnlyDelayMs?: number;
  /** Optional host resolver for remote `<img src>` URLs (default: only bounded inline PNG/JPEG/WebP). */
  readonly resolveResource?: ResolveResource;
  readonly resourcePolicy?: ResourcePolicy;
  /** Optional explicit allowlist of `http(s)://origin` strings permitted on `<img src>` in `<SproutStaticView>`. */
  readonly allowedImageOrigins?: readonly string[];
  readonly hydrateMode?: "auto" | "eager" | "on-interaction";
  readonly renderHostChrome?: (props: HostChromeRenderProps) => ReactNode;
  /** @deprecated All host action rows now render strictly outside `[data-sprout-content]` via `renderHostChrome`. */
  readonly renderInlineRemoved?: (
    item: HostDelayedRemoveItem,
    onUndo: (opId: string) => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
  /** @deprecated All host action rows now render strictly outside `[data-sprout-content]` via `renderHostChrome`. */
  readonly renderInlineConflict?: (
    conflict: HostConflictNotice,
    onUseMine: () => void,
    onUseTheirs: () => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
  readonly loadCore?: () => Promise<SproutCoreModule>;
  /** Optional reverse HostManifest declaring host capabilities & catalog contract. */
  readonly manifest?: HostManifest;
  /** Optional Multi-CDN / virtual module resolution policy for sandboxed `import`s. */
  readonly modulePolicy?: ModulePolicy;
  /** Optional host handler for guest `host.invoke(action, params)` requests. */
  readonly onHostAction?: (action: string, params: unknown) => void;
  readonly onSharedOp?: (
    wireOp: SharedOpRequest,
    meta: LocalOpMeta,
  ) => void | Promise<SharedOpAck>;
  readonly onDraft?: (text: string) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onStaticSnapshot?: (snapshot: StaticTreeSnapshot) => void;
  readonly onDiagnostics?: (diagnostics: readonly Diagnostic[]) => void;
  readonly onFrame?: (frame: V2SurfaceFrame) => void;
  readonly onLog?: (level: string, message: string) => void;
  readonly onUpdateApp?: () => void;
  /** Host slow-card threshold in ms (default `1500`; `<= 0` disables). */
  readonly slowCardMs?: number;
  /** Optional controlled slow-card pause override (defaults to session-scoped persistence per card+source). */
  readonly slowPaused?: boolean;
  /** Invoked when the host slow-card circuit breaker pauses rendering and guest ticking. */
  readonly onSlowCard?: (info: SlowCardEvent) => void;
  /** Invoked when the user clicks Retry on a paused slow card. */
  readonly onSlowResume?: () => void;
}

type InputArgsKind = "string" | "event" | "value-obj";

interface InputOpBinding {
  readonly bindsInput: boolean;
  readonly draftText?: string;
  readonly draftKind?: "string" | "number";
  readonly draftHandlerId?: string;
  readonly draftEventKey?: string;
  readonly draftArgsKind?: InputArgsKind;
  readonly fromInputMismatch?: boolean;
}

interface ActiveDispatchInput {
  readonly nodeId: string;
  readonly text: string | undefined;
  readonly handlerId: string;
  readonly eventKey?: string;
  readonly argsKind?: InputArgsKind;
  readonly isTextChange: boolean;
}

interface ConflictProbeCapture {
  readonly targetState: string;
  capturedOp: SharedOpRequest | null;
  readonly probeOpIds: string[];
  readonly probeDelayedRemoveOpIds: string[];
}

interface InFlightOpRecord extends InputOpBinding {
  readonly opId: string;
  readonly state: string;
  readonly wireOp: SharedOpRequest;
  readonly sourceNodeId?: string;
  readonly isStage: boolean;
  readonly trackPending: boolean;
  visible: boolean;
  timerId: ReturnType<typeof setTimeout> | null;
}

interface PendingActivationEvent {
  readonly handlerId: string;
  readonly args: readonly unknown[];
  readonly sourceNodeId: string;
  readonly eventKey?: string;
  readonly isTextChange: boolean;
  readonly seenRootJson: string;
  readonly seenSeq: number;
}

const MAX_PRE_ACTIVATION_QUEUE = 16;
const SPV2_PREFIX_GLOBAL_RE = /spv2_\d+_/g;
const SPV2_PREFIX_CAPTURE_RE = /(spv2_\d+_)/;

function normalizeScopePrefixesJson(root: readonly ProtocolVNode[]): string {
  return JSON.stringify(root).replace(SPV2_PREFIX_GLOBAL_RE, "spv2__");
}

function detectSnapshotScopePrefix(
  nodeOrList: ProtocolVNode | readonly ProtocolVNode[] | null | undefined,
): string | undefined {
  if (!nodeOrList) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (isPlainRecord(n.props)) {
        for (const key of ["id", "name", "htmlFor", "href", "fill", "stroke", "clipPath", "mask", "filter"] as const) {
          const val = readOwnData(n.props, key);
          if (typeof val === "string") {
            const m = SPV2_PREFIX_CAPTURE_RE.exec(val);
            if (m) return m[1];
          }
        }
      }
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return Array.isArray(nodeOrList) ? walk(nodeOrList) : walk([nodeOrList as ProtocolVNode]);
}

function hasMatchingTargetHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId: string,
  handlerId: string,
): boolean {
  const el = findVNodeById(nodes, sourceNodeId);
  if (!el || !isPlainRecord(el.events)) return false;
  if (isPlainRecord(el.props) && readOwnData(el.props, "disabled") === true) return false;
  for (const v of Object.values(el.events)) {
    if (v === handlerId) return true;
  }
  return false;
}

interface ActiveStageConfirm extends HostPendingStageConfirm {
  readonly runtime: SproutRuntime;
}

interface RuntimeBinding {
  readonly identityKey: string;
  onSharedOp: SproutViewProps["onSharedOp"];
  onHostAction: SproutViewProps["onHostAction"];
  onDraft: SproutViewProps["onDraft"];
  onOpenLink: SproutViewProps["onOpenLink"];
  onStaticSnapshot: SproutViewProps["onStaticSnapshot"];
  onDiagnostics: SproutViewProps["onDiagnostics"];
  onFrame: SproutViewProps["onFrame"];
  onLog: SproutViewProps["onLog"];
}

const defaultLoadCore = (): Promise<SproutCoreModule> => import("@sprout/core");
const sharedModuleResolvers = new WeakMap<ModulePolicy, ModuleResolver>();
const BUILTIN_VIRTUAL_IMPORTS = new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@sprout/host",
]);
const NOOP_SUB = () => () => {};
const CLIENT_TRUE = () => true;
const CLIENT_FALSE = () => false;
const INPUT_TAGS = new Set(["Input", "Textarea", "input", "textarea"]);
const EMPTY_DELAYED_REMOVES: readonly HostDelayedRemoveItem[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_CONFLICTS: readonly HostConflictNotice[] = [];
const EMPTY_TRANSPORTS: readonly HostTransportFailureNotice[] = [];
const EMPTY_TRANSPARENCY = {
  visibilityLines: [] as readonly string[],
  anonymityLine: null as string | null,
  wakeLines: [] as readonly string[],
  wakeLogs: [] as readonly HostWakeLogEntry[],
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  } catch {
    return false;
  }
}

function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function readOwnData(obj: Record<string, unknown>, key: string): unknown {
  try {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d && "value" in d ? d.value : undefined;
  } catch {
    return undefined;
  }
}

function normalizeSnapshotProp(raw: unknown): ViewerSnapshot | undefined {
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

function safeRenderFallback(rt: SproutRuntime | null): string {
  if (!rt) return "";
  try {
    return rt.renderPlainTextFallback();
  } catch {
    return "";
  }
}

function resolveColorScheme(theme?: SproutTheme | "light" | "dark"): "light" | "dark" {
  if (theme === "dark") return "dark";
  if (typeof theme === "object" && theme?.mode === "dark") return "dark";
  return "light";
}

function isValidWarmCache(
  initialSnapshot: StaticTreeSnapshot | null | undefined,
  catalog: SproutCatalog,
  messageId: string,
  sourceHash: string,
  snapshot: ViewerSnapshot | undefined,
  allowExternalImageUrls = false,
): initialSnapshot is StaticTreeSnapshot {
  if (!isPlainRecord(initialSnapshot)) return false;
  if (initialSnapshot.protocolVersion !== 2) return false;
  if (typeof initialSnapshot.catalogVersion !== "string") return false;
  if (initialSnapshot.catalogVersion !== catalog.version) return false;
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
  return validateVNodeTree(initialSnapshot.root, catalog.policy, { allowExternalImageUrls }).ok;
}

function isStageConfirmStillValid(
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

function findVNodeItemLabel(
  nodes: readonly ProtocolVNode[] | undefined,
  targetNodeId?: string,
): string | undefined {
  if (!nodes || !targetNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === targetNodeId) {
        // Only treat form-control labels as item names; buttons carry action verbs, never field names.
        if (n.tag === "button" || n.tag === "Button") return undefined;
        const props = isPlainRecord(n.props) ? n.props : null;
        if (props) {
          for (const k of ["label", "aria-label", "placeholder"] as const) {
            const v = readOwnData(props, k);
            if (typeof v === "string") {
              const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
              if (clean) return clean;
            }
          }
        }
        return undefined;
      }
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}

function extractVNodeDisplayText(node: ProtocolVNode): string {
  if (typeof node === "string") return node;
  if (node.tag === "button" || node.tag === "Button") return "";
  if (node.children) {
    for (const c of node.children) {
      const text = extractVNodeDisplayText(c);
      const clean = sanitizeHostDisplayText(text, MAX_STAGE_NAME_CHARS);
      if (clean) return clean;
    }
  }
  return "";
}

function resolveRemovedItemLabel(
  rt: SproutRuntime,
  preDispatchRoot: readonly ProtocolVNode[] | undefined,
  stateName: string,
  itemId: string,
): string | undefined {
  const st = rt.confirmedViewerSnapshot.states[stateName];
  if (st && st.kind === "list" && Array.isArray(st.items)) {
    const found = st.items.find((it) => it.id === itemId);
    if (found) {
      const val = found.value;
      if (typeof val === "string") {
        const clean = sanitizeHostDisplayText(val, MAX_STAGE_NAME_CHARS);
        if (clean) return clean;
      } else if (isPlainRecord(val)) {
        for (const k of ["text", "title", "label", "name"] as const) {
          const v = readOwnData(val, k);
          if (typeof v === "string") {
            const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
            if (clean) return clean;
          }
        }
        for (const k of Object.keys(val)) {
          const v = readOwnData(val, k);
          if (typeof v === "string") {
            const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
            if (clean) return clean;
          }
        }
      }
    }
  }
  if (preDispatchRoot && itemId) {
    const keySuffix = `:k_${itemId}`;
    const walk = (list: readonly ProtocolVNode[]): string | undefined => {
      for (const n of list) {
        if (typeof n === "string") continue;
        if (n.id.endsWith(keySuffix) || n.id === `k_${itemId}`) {
          const text = extractVNodeDisplayText(n);
          if (text) return text;
        }
        if (n.children) {
          const hit = walk(n.children);
          if (hit) return hit;
        }
        if (n.slots) {
          for (const slotNodes of Object.values(n.slots)) {
            const hit = walk(slotNodes);
            if (hit) return hit;
          }
        }
      }
      return undefined;
    };
    const found = walk(preDispatchRoot);
    if (found) return found;
  }
  return sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined;
}

function findVNodeById(
  nodes: readonly ProtocolVNode[] | undefined,
  targetNodeId?: string,
): ProtocolVElement | undefined {
  if (!nodes || !targetNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): ProtocolVElement | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === targetNodeId) return n;
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}

function findEventKeyForHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId: string | undefined,
  handlerId: string,
): string | undefined {
  const el = findVNodeById(nodes, sourceNodeId);
  if (!el || !isPlainRecord(el.events)) return undefined;
  for (const [k, v] of Object.entries(el.events)) {
    if (v === handlerId) return k;
  }
  return undefined;
}

function detectInputArgsKind(args: readonly unknown[]): InputArgsKind | undefined {
  const first = args[0];
  if (typeof first === "string") return "string";
  if (isPlainRecord(first)) {
    const direct = readOwnData(first, "value");
    if (typeof direct === "string") return "value-obj";
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev) && typeof readOwnData(ev, "value") === "string") return "event";
  }
  return undefined;
}

function isTextChangeEvent(args: readonly unknown[], eventKey: string | undefined): boolean {
  if (eventKey) {
    return eventKey === "valueChange" || eventKey === "change" || eventKey === "input";
  }
  const first = args[0];
  if (typeof first === "string") return true;
  if (isPlainRecord(first)) {
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev)) {
      const t = readOwnData(ev, "type");
      return t === "change" || t === "input" || t === "compositionend";
    }
  }
  return false;
}

function buildInputProbeArgs(
  draftText: string,
  argsKind: InputArgsKind | undefined,
  eventKey: string | undefined,
): readonly unknown[] {
  if (argsKind === "string" || (!argsKind && eventKey === "valueChange")) {
    return [draftText];
  }
  if (argsKind === "value-obj") {
    return [{ value: draftText }];
  }
  return [{ $event: { type: eventKey === "input" ? "input" : "change", value: draftText } }];
}

function resolveLiveInputHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  anchorNodeId: string,
  preferredEventKey: string | undefined,
):
  | { readonly mounted: false }
  | { readonly mounted: true; readonly handlerId?: string; readonly eventKey?: string } {
  const el = findVNodeById(nodes, anchorNodeId);
  if (!el || !INPUT_TAGS.has(el.tag)) return { mounted: false };
  const events = isPlainRecord(el.events) ? el.events : null;
  if (events) {
    if (preferredEventKey) {
      const preferred = readOwnData(events, preferredEventKey);
      if (typeof preferred === "string" && preferred) {
        return { mounted: true, handlerId: preferred, eventKey: preferredEventKey };
      }
    }
    for (const key of ["valueChange", "change", "input"] as const) {
      const hid = readOwnData(events, key);
      if (typeof hid === "string" && hid) {
        return { mounted: true, handlerId: hid, eventKey: key };
      }
    }
  }
  return { mounted: true };
}

function extractInputEventText(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  if (isPlainRecord(first)) {
    const direct = readOwnData(first, "value");
    if (typeof direct === "string") return direct;
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev)) {
      const evVal = readOwnData(ev, "value");
      if (typeof evVal === "string") return evVal;
    }
  }
  return undefined;
}

function matchOpToInputDraft(
  wireOp: SharedOpRequest,
  sourceNodeId: string | undefined,
  activeInput: ActiveDispatchInput | null,
): InputOpBinding {
  if (
    !activeInput ||
    !activeInput.isTextChange ||
    activeInput.text === undefined ||
    !sourceNodeId ||
    activeInput.nodeId !== sourceNodeId
  ) {
    return { bindsInput: false };
  }
  if (wireOp.op.type === "set") {
    const val = wireOp.op.value;
    if (typeof val === "string" && val === activeInput.text) {
      return {
        bindsInput: true,
        draftText: activeInput.text,
        draftKind: "string",
        draftHandlerId: activeInput.handlerId,
        draftEventKey: activeInput.eventKey,
        draftArgsKind: activeInput.argsKind,
      };
    }
    if (
      typeof val === "number" &&
      Number.isFinite(val) &&
      activeInput.text.trim() !== "" &&
      Number(activeInput.text) === val
    ) {
      return {
        bindsInput: true,
        draftText: activeInput.text,
        draftKind: "number",
        draftHandlerId: activeInput.handlerId,
        draftEventKey: activeInput.eventKey,
        draftArgsKind: activeInput.argsKind,
      };
    }
  }
  // Same input handler emitted a side-effect op whose value != input event value (e.g. `b.set("approved")`):
  // do NOT attribute this op to the input's label, conflict outline, or live draft.
  return { bindsInput: false, fromInputMismatch: true };
}

function isNumericConflictInput(
  draftKind: "string" | "number" | undefined,
  decl: SproutDeclaration | null | undefined,
  stateName: string,
  nodes: readonly ProtocolVNode[] | undefined,
  anchorNodeId: string | undefined,
): boolean {
  if (draftKind === "number") return true;
  const spec = decl?.shared[stateName];
  if (
    spec &&
    (spec.kind === "field" || spec.kind === "perUser") &&
    (spec.value === "number" ||
      (typeof spec.value === "object" && "type" in spec.value && spec.value.type === "number"))
  ) {
    return true;
  }
  if (anchorNodeId) {
    const el = findVNodeById(nodes, anchorNodeId);
    if (el && isPlainRecord(el.props) && el.props.type === "number") return true;
  }
  return false;
}

/**
 * Per Kirby msg=e9a4b2db & Tenny msg=48ce3a73: an empty number box is NEVER `0`.
 * Nullable/clearable fields emit `set(null)` or `clear` (accepted); coercing `""` to `0`
 * (e.g. `Number("") === 0`) is rejected so the conflict row shows the unaccepted-draft UX.
 */
function isEmptyNumberZeroCoercion(
  draftText: string | undefined,
  numeric: boolean,
  wireOp: SharedOpRequest | null | undefined,
): boolean {
  return (
    numeric &&
    typeof draftText === "string" &&
    draftText.trim() === "" &&
    wireOp?.op.type === "set" &&
    wireOp.op.value === 0
  );
}

/**
 * Matches ONLY when `sourceNodeId` itself is a text input/textarea in the rendered VNode tree.
 * Never falls back to an unrelated sibling or first `<Input>` (e.g. button-triggered field edits).
 */
function locateConflictInputAnchor(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId?: string,
): string | undefined {
  if (!nodes || !sourceNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === sourceNodeId) {
        return INPUT_TAGS.has(n.tag) ? n.id : undefined;
      }
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}

function resolveStageLockerName(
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

export const SproutView = forwardRef<SproutViewHandle, SproutViewProps>(function SproutView(
  {
    messageId,
    source,
    streaming = false,
    catalog,
    actor,
    snapshot,
    initialSnapshot,
    declaration: propDeclaration,
    declaredCatalogVersion,
    fallbackText,
    pool,
    chatContext = null,
    online = true,
    readOnly = false,
    reducedMotion = false,
    theme,
    locale = "en",
    anonymityMode = "hmac_persistent",
    authorName,
    agentName,
    sourceName,
    sourceIcon,
    wakeLogs,
    label,
    footer,
    maxHeight,
    className,
    style,
    confirmIrreversibleStage = true,
    delayedRemoveMs = LIST_REMOVE_UNDO_DELAY_MS,
    pendingDelayMs = PENDING_INDICATOR_DELAY_MS,
    offlineReadOnlyDelayMs = OFFLINE_READONLY_DELAY_MS,
    resolveResource,
    resourcePolicy,
    allowedImageOrigins,
    hydrateMode = "auto",
    renderHostChrome,
    renderInlineRemoved: _renderInlineRemoved,
    renderInlineConflict: _renderInlineConflict,
    loadCore = defaultLoadCore,
    manifest,
    modulePolicy,
    onHostAction,
    onSharedOp,
    onDraft,
    onOpenLink,
    onStaticSnapshot,
    onDiagnostics,
    onFrame,
    onLog,
    onUpdateApp,
    slowCardMs,
    slowPaused,
    onSlowCard,
    onSlowResume,
  },
  ref,
): ReactNode {
  const actorKey = `${actor.actorId}:${actor.isAuthor ? 1 : 0}:${actor.isChannelMember ? 1 : 0}:${actor.isAgent ? 1 : 0}`;
  const cardIdentityKey = `${messageId}\0${actorKey}\0${catalog.version}`;
  const [hostIdBase] = useState(() => nextSvgScopePrefix().replace(/_$/, ""));
  const sourceHash = useMemo(() => computeSourceHash(source), [source]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<SproutRuntime | null>(null);
  const runtimeBindingsRef = useRef<WeakMap<SproutRuntime, RuntimeBinding>>(new WeakMap());
  const runtimeGenRef = useRef(0);
  const tickEpochRef = useRef(0);
  const tickCancelRef = useRef<(() => void) | null>(null);
  const tickSuspendRef = useRef<(() => void) | null>(null);
  const tickArmRef = useRef<(() => void) | null>(null);
  const committedIdentityRef = useRef(cardIdentityKey);
  const isUnmountingRef = useRef(false);
  const toStaticSnapshotRef = useRef<SproutCoreModule["toStaticTreeSnapshot"] | null>(null);
  const inViewportRef = useRef(typeof IntersectionObserver === "undefined");
  const evictedNeedsRefreshRef = useRef(false);
  const onlineRef = useRef(online);
  const pendingActivationQueueRef = useRef<PendingActivationEvent[]>([]);
  const lastStreamSyncAtRef = useRef(0);
  const moduleResolverCtorRef = useRef<SproutCoreModule["ModuleResolver"] | null>(null);
  const prefetchedSpecsRef = useRef<Set<string>>(new Set());
  const inFlightSpecsRef = useRef<Set<string>>(new Set());
  const prefetchDiagnosticsRef = useRef<Map<string, readonly Diagnostic[]>>(new Map());
  const [moduleSyncGen, setModuleSyncGen] = useState(0);
  const initialSnapshotRef = useRef(initialSnapshot);
  const activeDispatchInputRef = useRef<ActiveDispatchInput | null>(null);
  const activeDispatchEmittedOpsRef = useRef<Map<string, SharedOpRequest> | null>(null);
  const activeDispatchSuppressedOpsRef = useRef<string[] | null>(null);
  const conflictProbeCaptureRef = useRef<ConflictProbeCapture | null>(null);
  const isClient = useSyncExternalStore(NOOP_SUB, CLIENT_TRUE, CLIENT_FALSE);
  const slowResetKey = `${cardIdentityKey}:${sourceHash}`;
  const slowPausedRef = useRef(slowPaused ?? (isClient && isSlowKeyPaused(slowResetKey)));
  const [slowResumeSeq, setSlowResumeSeq] = useState(0);
  const isSlowPausedView = slowPaused ?? (isClient && isSlowKeyPaused(slowResetKey));
  const inFlightOpsRef = useRef<Map<string, InFlightOpRecord>>(new Map());
  const delayedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingStageConfirmRef = useRef<ActiveStageConfirm | null>(null);
  const conflictNoticesRef = useRef<readonly HostConflictNotice[]>([]);
  const transportFailuresRef = useRef<readonly HostTransportFailureNotice[]>([]);
  const retrySeqRef = useRef(0);
  const lastStaticEmitKeyRef = useRef<string | null>(null);
  const hadFallbackBeforeHydrateRef = useRef(!initialSnapshot);
  const didFadeRef = useRef(false);
  const lastSyncedSnapshotRef = useRef<ViewerSnapshot | undefined>(undefined);
  const lastSyncedColorSchemeRef = useRef<"light" | "dark">(resolveColorScheme(theme));
  const lastSyncedChatContextRef = useRef<string | null>(null);
  const lastSyncedReducedMotionRef = useRef<boolean>(false);
  const rejectedInDispatchRef = useRef(false);
  const computedFallbackRef = useRef<string>("");
  const preDispatchRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);
  const lastRenderedRootRef = useRef<readonly ProtocolVNode[] | undefined>(undefined);

  const safeSnapshotProp = useMemo(() => normalizeSnapshotProp(snapshot), [snapshot]);
  const snapshotSig = useMemo(() => {
    if (!safeSnapshotProp) return "";
    try {
      return `${safeSnapshotProp.seq}:${JSON.stringify(safeSnapshotProp.lockedStates)}:${JSON.stringify(safeSnapshotProp.states)}`;
    } catch {
      return String(safeSnapshotProp.seq);
    }
  }, [safeSnapshotProp]);

  const effectiveAllowedImageOrigins = useMemo(() => {
    if (allowedImageOrigins) return allowedImageOrigins;
    if (!resolveResource || !resourcePolicy) return undefined;
    const origins = [...(resourcePolicy.origins ?? []), ...(resourcePolicy.httpOrigins ?? [])];
    return origins.length > 0 ? origins : undefined;
  }, [allowedImageOrigins, resolveResource, resourcePolicy]);
  const allowExternalImages = Boolean(effectiveAllowedImageOrigins?.length);
  const warmCacheValid = useMemo(
    () =>
      isValidWarmCache(
        initialSnapshot,
        catalog,
        messageId,
        sourceHash,
        safeSnapshotProp,
        allowExternalImages,
      ),
    [initialSnapshot, catalog, messageId, sourceHash, safeSnapshotProp, allowExternalImages],
  );
  const warmCacheStale =
    warmCacheValid &&
    initialSnapshot != null &&
    safeSnapshotProp !== undefined &&
    safeSnapshotProp.seq > initialSnapshot.stateSeq;

  // Per security review #7: catalogVersion MUST come ONLY from declared metadata,
  // never from a potentially poisoned local `initialSnapshot` cache.
  const propDeclCatalogVersion = isPlainRecord(propDeclaration)
    ? readOwnData(propDeclaration, "catalogVersion")
    : undefined;
  const preHydrateCatalogVersion =
    typeof declaredCatalogVersion === "string"
      ? declaredCatalogVersion
      : typeof propDeclCatalogVersion === "string"
        ? propDeclCatalogVersion
        : undefined;
  const preHydrateCatalogMismatch =
    preHydrateCatalogVersion !== undefined
      ? compareCatalogVersions(preHydrateCatalogVersion, catalog.version)
      : "match";

  const [activeCardKey, setActiveCardKey] = useState(cardIdentityKey);
  const [activeSource, setActiveSource] = useState(source);
  const [activeSnapshotSig, setActiveSnapshotSig] = useState(snapshotSig);
  const [inViewport, setInViewport] = useState(typeof IntersectionObserver === "undefined");
  const [interactionRequested, setInteractionRequested] = useState(false);
  const [needsSourceSync, setNeedsSourceSync] = useState(streaming);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [compileFailed, setCompileFailed] = useState(false);
  const [strictFailAfterStream, setStrictFailAfterStream] = useState(false);
  const [activatingNodeIds, setActivatingNodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runtimeGen, setRuntimeGen] = useState(0);
  const [frame, setFrame] = useState<{
    readonly identityKey: string;
    readonly frame: V2SurfaceFrame;
  } | null>(null);
  const [evictedSnapshot, setEvictedSnapshot] = useState<{
    readonly identityKey: string;
    readonly snapshot: StaticTreeSnapshot;
  } | null>(null);
  const [declaration, setDeclaration] = useState<SproutDeclaration | null>(propDeclaration ?? null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  // Host-owned UX state (outside sandbox)
  const [offlineReadOnly, setOfflineReadOnly] = useState(false);
  const [visiblePendingStates, setVisiblePendingStates] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [visiblePendingNodeIds, setVisiblePendingNodeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [visibleStagePendingNodeIds, setVisibleStagePendingNodeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [ruleRejection, setRuleRejection] = useState<HostRuleRejectionNotice | null>(null);
  const [transportFailures, setTransportFailures] = useState<readonly HostTransportFailureNotice[]>(
    [],
  );
  const [conflictNotices, setConflictNotices] = useState<readonly HostConflictNotice[]>([]);
  const [delayedRemoves, setDelayedRemoves] = useState<HostDelayedRemoveItem[]>([]);
  const [pendingStageConfirm, setPendingStageConfirm] = useState<ActiveStageConfirm | null>(null);

  const declCatalogVersion = isPlainRecord(declaration)
    ? readOwnData(declaration, "catalogVersion")
    : undefined;

  // Per security review #5: when `<SproutView>` is reused across cards without a React `key`,
  // reset all card-scoped state immediately so prior confirm modals/frames never leak into card B.
  if (activeCardKey !== cardIdentityKey) {
    setActiveCardKey(cardIdentityKey);
    setActiveSource(source);
    setActiveSnapshotSig(snapshotSig);
    setInteractionRequested(false);
    setNeedsSourceSync(streaming);
    setHydrationFailed(false);
    setCompileFailed(false);
    setStrictFailAfterStream(false);
    setActivatingNodeIds(new Set());
    setRuntimeGen(0);
    setFrame(null);
    setEvictedSnapshot(null);
    setDeclaration(propDeclaration ?? null);
    setHostNotice(null);
    setShowColdSkeleton(false);
    setVisiblePendingStates(new Set());
    setVisiblePendingNodeIds(new Set());
    setVisibleStagePendingNodeIds(new Set());
    setRuleRejection(null);
    setTransportFailures([]);
    setConflictNotices([]);
    setDelayedRemoves([]);
    setPendingStageConfirm(null);
  } else {
    if (streaming && !needsSourceSync) {
      setNeedsSourceSync(true);
    }
    if (streaming && strictFailAfterStream) {
      setStrictFailAfterStream(false);
    }
    if (activeSource !== source) {
      // Per review #9 & r4 #5: when `source` updates after a catalogVersion mismatch, compile failure,
      // or an already-rendered live/finalized frame, reset stale state and re-sync the new source
      // even in `hydrateMode="on-interaction"`.
      setActiveSource(source);
      if (compileFailed) setCompileFailed(false);
      if (strictFailAfterStream) setStrictFailAfterStream(false);
      if ((frame !== null || compileFailed || evictedSnapshot !== null) && !needsSourceSync) {
        setNeedsSourceSync(true);
      }
      if (
        typeof declCatalogVersion === "string" &&
        compareCatalogVersions(declCatalogVersion, catalog.version) !== "match"
      ) {
        setDeclaration(propDeclaration ?? null);
      }
    }
    if (activeSnapshotSig !== snapshotSig) {
      setActiveSnapshotSig(snapshotSig);
      if ((frame !== null || evictedSnapshot !== null) && !needsSourceSync) {
        setNeedsSourceSync(true);
      }
    }
  }

  const switchingCards = activeCardKey !== cardIdentityKey;
  const sourceChangedAfterMismatch =
    !switchingCards &&
    activeSource !== source &&
    typeof declCatalogVersion === "string" &&
    compareCatalogVersions(declCatalogVersion, catalog.version) !== "match";
  const effectiveFrame =
    !switchingCards && frame && frame.identityKey === cardIdentityKey ? frame.frame : null;
  const effectiveEvictedSnapshot =
    !switchingCards && evictedSnapshot && evictedSnapshot.identityKey === cardIdentityKey
      ? evictedSnapshot.snapshot
      : null;
  const effectiveDeclarationState =
    switchingCards || sourceChangedAfterMismatch ? (propDeclaration ?? null) : declaration;
  const effectivePendingStageConfirm = switchingCards ? null : pendingStageConfirm;
  const effectiveDelayedRemoves = switchingCards ? EMPTY_DELAYED_REMOVES : delayedRemoves;
  const effectiveConflictNotices = switchingCards ? EMPTY_CONFLICTS : conflictNotices;
  const effectiveRuleRejection = switchingCards ? null : ruleRejection;
  const effectiveTransportFailures = switchingCards ? EMPTY_TRANSPORTS : transportFailures;
  const effectiveHostNotice = switchingCards ? null : hostNotice;
  const effectiveCompileFailed = switchingCards || activeSource !== source ? false : compileFailed;
  const effectiveStrictFailAfterStream =
    switchingCards || activeSource !== source || streaming ? false : strictFailAfterStream;
  const effectiveActivatingNodeIds = switchingCards ? EMPTY_STRING_SET : activatingNodeIds;
  const effectiveNeedsSourceSync = switchingCards ? streaming : needsSourceSync;

  const effectiveReadOnly = readOnly || offlineReadOnly;
  const canUseWarmCache = warmCacheValid && !effectiveCompileFailed;
  const effectiveDeclCatalogVersion = isPlainRecord(effectiveDeclarationState)
    ? readOwnData(effectiveDeclarationState, "catalogVersion")
    : undefined;
  const activeCatalogVersion =
    (typeof effectiveDeclCatalogVersion === "string"
      ? effectiveDeclCatalogVersion
      : undefined) ??
    preHydrateCatalogVersion ??
    catalog.version;
  const activeCatalogMismatch = compareCatalogVersions(activeCatalogVersion, catalog.version);
  const resolvedCatalogMismatch =
    preHydrateCatalogMismatch !== "match" ? preHydrateCatalogMismatch : activeCatalogMismatch;
  const isUnknownCatalogVersion = resolvedCatalogMismatch !== "match";

  const shouldHydrate = useMemo(() => {
    if (isUnknownCatalogVersion || isSlowPausedView) return false;
    // Keep runtime hydrated across `streaming: true -> false` AND subsequent non-streaming
    // source/snapshot edits on an already-rendered frame even under `hydrateMode="on-interaction"`.
    if (streaming || effectiveNeedsSourceSync || hydrateMode === "eager") return true;
    if (interactionRequested) return true;
    if (hydrateMode === "on-interaction") return false;
    if (canUseWarmCache && !warmCacheStale) return false;
    return inViewport;
  }, [
    isUnknownCatalogVersion,
    isSlowPausedView,
    streaming,
    effectiveNeedsSourceSync,
    hydrateMode,
    interactionRequested,
    canUseWarmCache,
    warmCacheStale,
    inViewport,
  ]);

  const resolvedScheme = resolveColorScheme(theme);
  const initialSnapshotPropRef = useRef(safeSnapshotProp);
  const initialColorSchemeRef = useRef(resolvedScheme);
  const initialChatContextRef = useRef(chatContext);
  const initialReducedMotionRef = useRef(reducedMotion);
  const actorRef = useRef(actor);
  const catalogVersionKey = catalog.version;
  const catalogPolicyRef = catalog.policy;

  const cbRef = useRef({
    loadCore,
    manifest,
    modulePolicy,
    onHostAction,
    onSharedOp,
    onDraft,
    onOpenLink,
    onStaticSnapshot,
    onDiagnostics,
    onFrame,
    onLog,
    locale,
    confirmIrreversibleStage,
    pendingDelayMs,
    delayedRemoveMs,
    resolveResource,
    resourcePolicy,
    effectiveReadOnly,
    streaming,
  });

  // Track genuine component unmount synchronously before passive `useEffect` cleanups run.
  useLayoutEffect(() => {
    isUnmountingRef.current = false;
    return () => {
      isUnmountingRef.current = true;
    };
  }, []);

  // Per security review #1 (r3 & r4): NEVER mutate committed refs during render (concurrent
  // `startTransition` + `Suspense` renders may never commit). Sync refs strictly in layout effect,
  // update the live runtime's bound callbacks ONLY when its identity matches, and immediately
  // disarm delayed-remove timers + active rAF/timer ticks on committed identity switch BEFORE
  // passive cleanup runs (preventing Card A's frames or ops from landing on Card B).
  useLayoutEffect(() => {
    const prevIdentity = committedIdentityRef.current;
    committedIdentityRef.current = cardIdentityKey;
    onlineRef.current = online;
    pendingStageConfirmRef.current = effectivePendingStageConfirm;
    conflictNoticesRef.current = effectiveConflictNotices;
    transportFailuresRef.current = effectiveTransportFailures;
    initialSnapshotPropRef.current = safeSnapshotProp;
    initialColorSchemeRef.current = resolvedScheme;
    initialChatContextRef.current = chatContext;
    initialReducedMotionRef.current = reducedMotion;
    initialSnapshotRef.current = initialSnapshot;
    actorRef.current = actor;
    cbRef.current = {
      loadCore,
      manifest,
      modulePolicy,
      onHostAction,
      onSharedOp,
      onDraft,
      onOpenLink,
      onStaticSnapshot,
      onDiagnostics,
      onFrame,
      onLog,
      locale,
      confirmIrreversibleStage,
      pendingDelayMs,
      delayedRemoveMs,
      resolveResource,
      resourcePolicy,
      effectiveReadOnly,
      streaming,
    };

    const liveRt = runtimeRef.current;
    if (liveRt) {
      const binding = runtimeBindingsRef.current.get(liveRt);
      if (binding && binding.identityKey === cardIdentityKey) {
        binding.onSharedOp = onSharedOp;
        binding.onHostAction = onHostAction;
        binding.onDraft = onDraft;
        binding.onOpenLink = onOpenLink;
        binding.onStaticSnapshot = onStaticSnapshot;
        binding.onDiagnostics = onDiagnostics;
        binding.onFrame = onFrame;
        binding.onLog = onLog;
      }
    }

    if (prevIdentity !== cardIdentityKey) {
      // Invalidate any queued rAF / timer ticks from the previous card synchronously at commit.
      tickEpochRef.current += 1;
      tickCancelRef.current?.();
      tickCancelRef.current = null;
      tickSuspendRef.current = null;
      tickArmRef.current = null;
      if (delayedTimersRef.current.size > 0) {
        for (const [opId, timer] of delayedTimersRef.current.entries()) {
          clearTimeout(timer);
          delayedTimersRef.current.delete(opId);
          if (liveRt) {
            const binding = runtimeBindingsRef.current.get(liveRt);
            if (binding && binding.identityKey === prevIdentity) {
              liveRt.undoDelayedRemove(opId);
            }
          }
        }
      }
    }
  });

  useEffect(() => {
    pendingActivationQueueRef.current = [];
    pendingStageConfirmRef.current = null;
    lastStreamSyncAtRef.current = 0;
    conflictNoticesRef.current = [];
    transportFailuresRef.current = [];
    lastStaticEmitKeyRef.current = null;
    lastSyncedSnapshotRef.current = undefined;
    preDispatchRootRef.current = undefined;
    lastRenderedRootRef.current = undefined;
    computedFallbackRef.current = "";
    evictedNeedsRefreshRef.current = false;
    didFadeRef.current = false;
    hadFallbackBeforeHydrateRef.current = !initialSnapshot;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset refs only when card identity changes.
  }, [cardIdentityKey]);

  const syncVisiblePendingSets = useCallback(() => {
    const states = new Set<string>();
    const nodes = new Set<string>();
    const stageNodes = new Set<string>();
    for (const rec of inFlightOpsRef.current.values()) {
      if (!rec.visible) continue;
      if (rec.isStage) {
        states.add(rec.state);
        if (rec.sourceNodeId) stageNodes.add(rec.sourceNodeId);
      } else if (rec.trackPending) {
        states.add(rec.state);
        if (rec.sourceNodeId) nodes.add(rec.sourceNodeId);
      }
    }
    setVisiblePendingStates(states);
    setVisiblePendingNodeIds(nodes);
    setVisibleStagePendingNodeIds(stageNodes);
  }, []);

  const clearInFlightOp = useCallback(
    (opId: string): InFlightOpRecord | undefined => {
      const rec = inFlightOpsRef.current.get(opId);
      if (!rec) return undefined;
      if (rec.timerId !== null) clearTimeout(rec.timerId);
      inFlightOpsRef.current.delete(opId);
      syncVisiblePendingSets();
      return rec;
    },
    [syncVisiblePendingSets],
  );

  const hasUnconfirmedHostState = useCallback(
    (rt: SproutRuntime | null, nextFrame: V2SurfaceFrame): boolean => {
      if (cbRef.current.streaming) return true;
      if (nextFrame.pendingStates.length > 0 || nextFrame.pendingNodeIds.length > 0) return true;
      if (rt && (rt.getPendingOps().length > 0 || rt.frameStale)) return true;
      if (inFlightOpsRef.current.size > 0) return true;
      if (delayedTimersRef.current.size > 0) return true;
      if (pendingStageConfirmRef.current !== null) return true;
      return false;
    },
    [],
  );

  const emitStaticSnapshotIfChanged = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      const binding = runtimeBindingsRef.current.get(rt);
      // Per security review #1 (r4): NEVER emit a prior card's snapshot into another card's callback.
      if (!binding || runtimeRef.current !== rt || committedIdentityRef.current !== binding.identityKey) {
        return;
      }
      // Per security review #4: NEVER persist unconfirmed optimistic UI or open undo windows
      // under a confirmed `stateSeq`.
      if (hasUnconfirmedHostState(rt, nextFrame)) return;
      const toStatic = toStaticSnapshotRef.current;
      if (!toStatic) return;
      const snap = toStatic(nextFrame);
      if (!snap) return;
      const key = `${snap.catalogVersion}:${snap.stateSeq}:${JSON.stringify(snap.root)}`;
      if (lastStaticEmitKeyRef.current === key) return;
      lastStaticEmitKeyRef.current = key;
      binding.onStaticSnapshot?.(snap);
    },
    [hasUnconfirmedHostState],
  );

  const applyFrameUpdate = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      if (!nextFrame) return;
      const binding = runtimeBindingsRef.current.get(rt);
      // Per security review #1 (r4): strictly reject frames from any non-live or prior-identity runtime
      // so Card A's rAF/visibility frames can NEVER overwrite Card B's DOM or callbacks.
      if (!binding || runtimeRef.current !== rt || committedIdentityRef.current !== binding.identityKey) {
        return;
      }
      if (hadFallbackBeforeHydrateRef.current && !didFadeRef.current) {
        didFadeRef.current = true;
      }
      evictedNeedsRefreshRef.current = false;
      lastRenderedRootRef.current = nextFrame.root;
      setShowColdSkeleton(false);
      setCompileFailed(false);
      setEvictedSnapshot(null);
      setFrame({ identityKey: binding.identityKey, frame: nextFrame });
      binding.onFrame?.(nextFrame);
      emitStaticSnapshotIfChanged(rt, nextFrame);
      tickArmRef.current?.();
    },
    [emitStaticSnapshotIfChanged],
  );

  /**
   * Applies a runtime mutation result:
   * - If a synchronous re-render threw after a rollback/snapshot change (`rt.renderErrorStale`),
   *   clears the stale optimistic frame so unconfirmed UI never stays on screen.
   * - If the surface was evicted (`nextFrame === null && !rt.hydrated && rt.frameStale`),
   *   immediately refreshes when visible on screen or schedules refresh on next viewport re-entry.
   */
  const applyRuntimeMutationFrame = useCallback(
    (rt: SproutRuntime, nextFrame: V2SurfaceFrame | null) => {
      const binding = runtimeBindingsRef.current.get(rt);
      if (!binding || runtimeRef.current !== rt || committedIdentityRef.current !== binding.identityKey) {
        return;
      }
      if (nextFrame) {
        applyFrameUpdate(rt, nextFrame);
        return;
      }
      if (rt.renderErrorStale) {
        setFrame(null);
        setEvictedSnapshot(null);
        setCompileFailed(true);
        return;
      }
      if (!rt.hydrated && rt.frameStale) {
        if (inViewportRef.current) {
          const refreshed = rt.refresh();
          if (refreshed) {
            applyFrameUpdate(rt, refreshed);
            return;
          }
          if (rt.renderErrorStale) {
            setFrame(null);
            setEvictedSnapshot(null);
            setCompileFailed(true);
            return;
          }
        }
        evictedNeedsRefreshRef.current = true;
      }
    },
    [applyFrameUpdate],
  );

  const reconcileHostStateWithSnapshot = useCallback(
    (rt: SproutRuntime, nextSnap: ViewerSnapshot) => {
      const safeSnap = normalizeSnapshotProp(nextSnap);
      if (!safeSnap) return;
      // 1. Auto-cancel pending irreversible stage confirmation if target reached or locked.
      const curStage = pendingStageConfirmRef.current;
      if (curStage && curStage.runtime === rt && !isStageConfirmStillValid(rt, curStage, safeSnap)) {
        pendingStageConfirmRef.current = null;
        setPendingStageConfirm(null);
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }

      // 2. Preserve open conflict drafts when snapshot moves ahead (update `currentSeq`/`currentValue`).
      if (conflictNoticesRef.current.length > 0) {
        setConflictNotices((prev) => {
          let changed = false;
          const nextList: HostConflictNotice[] = [];
          for (const c of prev) {
            if (safeSnap.lockedStates.includes(c.state)) {
              changed = true;
              continue;
            }
            const st = safeSnap.states[c.state];
            if (st && "seq" in st && typeof st.seq === "number" && st.seq > c.conflict.currentSeq) {
              changed = true;
              nextList.push({
                ...c,
                conflict: {
                  currentSeq: st.seq,
                  currentValue: "value" in st ? st.value : c.conflict.currentValue,
                  updatedBy:
                    "updatedBy" in st && typeof st.updatedBy === "string"
                      ? st.updatedBy
                      : c.conflict.updatedBy,
                },
              });
            } else {
              nextList.push(c);
            }
          }
          return changed ? nextList : prev;
        });
      }
    },
    [applyRuntimeMutationFrame],
  );

  const isKnownOpOnCurrentCard = useCallback((opId: string, rt: SproutRuntime | null): boolean => {
    if (inFlightOpsRef.current.has(opId)) return true;
    if (rt && rt.getPendingOps().some((o) => o.opId === opId)) return true;
    if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) return true;
    return false;
  }, []);

  const getLiveRuntime = useCallback((): SproutRuntime | null => {
    const rt = runtimeRef.current;
    if (!rt) return null;
    const binding = runtimeBindingsRef.current.get(rt);
    if (!binding || binding.identityKey !== committedIdentityRef.current) return null;
    return rt;
  }, []);

  const settleConfirm = useCallback(
    (opId: string, nextConfirmedSnapshot?: ViewerSnapshot) => {
      const rt = getLiveRuntime();
      // Per security review #3: strictly ignore imperative late acks for ops belonging to another card.
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      const confirmedState =
        inFlightOpsRef.current.get(opId)?.state ??
        rt.getPendingOps().find((o) => o.opId === opId)?.state ??
        transportFailuresRef.current.find((t) => t.retryOp.opId === opId)?.state;
      clearInFlightOp(opId);
      // Per review #16: a late ack clears any lingering transport retry bar for this `opId`.
      if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        transportFailuresRef.current = transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setTransportFailures(transportFailuresRef.current);
      }
      const normalizedSnapshot =
        nextConfirmedSnapshot !== undefined ? normalizeSnapshotProp(nextConfirmedSnapshot) : undefined;
      let next: V2SurfaceFrame | null = null;
      try {
        next = rt.confirmSharedOp(opId, normalizedSnapshot);
      } catch (err) {
        runtimeBindingsRef.current.get(rt)?.onDiagnostics?.([
          {
            code: "RUNTIME_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        ]);
        return;
      }
      // Clear any stale conflict notice for this state once a newer op on it confirms.
      if (confirmedState && conflictNoticesRef.current.some((c) => c.state === confirmedState)) {
        const remaining = conflictNoticesRef.current.filter((c) => c.state !== confirmedState);
        conflictNoticesRef.current = remaining;
        setConflictNotices(remaining);
      }
      applyRuntimeMutationFrame(rt, next);
      if (normalizedSnapshot) {
        reconcileHostStateWithSnapshot(rt, normalizedSnapshot);
      }
    },
    [
      getLiveRuntime,
      isKnownOpOnCurrentCard,
      clearInFlightOp,
      applyRuntimeMutationFrame,
      reconcileHostStateWithSnapshot,
    ],
  );

  const buildRuleRejectionInfo = useCallback(
    (
      code: SproutOpRejectCode,
      stateName: string,
    ): { readonly message: string; readonly closedBy: string | null; readonly isPoll: boolean } => {
      const rt = getLiveRuntime();
      const decl = rt?.declaration ?? null;
      const snap = rt?.projectedSnapshot ?? null;
      const spec = decl?.shared[stateName];
      const closedBy =
        code === "stage_locked" ? resolveStageLockerName(decl, snap, stateName) : null;
      const isPoll = spec?.kind === "perUser";
      return {
        message: formatRejectCodeMessage(code, cbRef.current.locale, { closedBy, isPoll }),
        closedBy,
        isPoll,
      };
    },
    [getLiveRuntime],
  );

  const settleRuleReject = useCallback(
    (
      opId: string,
      code: SproutOpRejectCode,
      _message?: string,
      conflict?: OpConflictDetail,
    ) => {
      const rt = getLiveRuntime();
      // Per security review #3: strictly ignore imperative late rejections for ops belonging to another card.
      if (!rt || !isKnownOpOnCurrentCard(opId, rt)) return;
      const rec = clearInFlightOp(opId);
      const pendingBefore = rt.getPendingOps().find((o) => o.opId === opId);
      if (transportFailuresRef.current.some((t) => t.retryOp.opId === opId)) {
        transportFailuresRef.current = transportFailuresRef.current.filter(
          (t) => t.retryOp.opId !== opId,
        );
        setTransportFailures(transportFailuresRef.current);
      }
      const next = rt.rejectSharedOp(opId, code, _message, conflict);
      applyRuntimeMutationFrame(rt, next);
      const stateName = rec?.state ?? pendingBefore?.state ?? "";
      // Per raft-design#1616: `conflict` renders strictly outside `[data-sprout-content]`
      // in host chrome (one row per conflicting field, with passive marker on the in-card input).
      if (code === "conflict") {
        setRuleRejection(null);
        if (rec) {
          const curState = rt.projectedSnapshot.states[stateName];
          const fallbackConflict: OpConflictDetail = conflict ?? {
            currentSeq: curState && "seq" in curState ? curState.seq : 0,
            currentValue: curState && "value" in curState ? curState.value : null,
            updatedBy: curState && "updatedBy" in curState ? curState.updatedBy : null,
          };
          const rootForLookup = lastRenderedRootRef.current ?? preDispatchRootRef.current;
          const anchorNodeId = rec.bindsInput
            ? locateConflictInputAnchor(rootForLookup, rec.sourceNodeId)
            : undefined;
          const itemLabel =
            (anchorNodeId ? findVNodeItemLabel(rootForLookup, anchorNodeId) : undefined) ??
            (sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined);
          const draftValue = anchorNodeId ? rec.draftText : undefined;
          const draftKind = anchorNodeId ? rec.draftKind : undefined;
          const entry: HostConflictNotice = {
            state: stateName,
            itemLabel,
            draftValue,
            draftKind,
            draftHandlerId: anchorNodeId ? rec.draftHandlerId : undefined,
            draftEventKey: anchorNodeId ? rec.draftEventKey : undefined,
            draftArgsKind: anchorNodeId ? rec.draftArgsKind : undefined,
            conflict: fallbackConflict,
            originalOp: rec.wireOp,
            sourceNodeId: rec.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...conflictNoticesRef.current.filter((c) => c.state !== stateName),
            entry,
          ];
          conflictNoticesRef.current = nextConflicts;
          setConflictNotices(nextConflicts);
        }
        return;
      }
      const ruleItemLabel =
        (!rec?.fromInputMismatch
          ? findVNodeItemLabel(lastRenderedRootRef.current ?? preDispatchRootRef.current, rec?.sourceNodeId)
          : undefined) ?? (sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined);
      const rejInfo = buildRuleRejectionInfo(code, stateName);
      // Never wipe unrelated open conflict drafts on a non-conflict rule rejection.
      setRuleRejection({
        kind: "rule",
        code,
        state: stateName,
        itemLabel: ruleItemLabel,
        message: rejInfo.message,
        closedBy: rejInfo.closedBy,
        isPoll: rejInfo.isPoll,
      });
    },
    [
      getLiveRuntime,
      isKnownOpOnCurrentCard,
      clearInFlightOp,
      applyRuntimeMutationFrame,
      buildRuleRejectionInfo,
    ],
  );

  const settleTransportFailure = useCallback(
    (opId: string, _message?: string) => {
      const rt = getLiveRuntime();
      if (
        !rt ||
        (!inFlightOpsRef.current.has(opId) && !rt.getPendingOps().some((o) => o.opId === opId))
      ) {
        return;
      }
      const rec = clearInFlightOp(opId);
      // Clean rollback WITHOUT recording a bogus rule rejection in `lastErrors`.
      const next = rt.cancelPendingOp(opId);
      applyRuntimeMutationFrame(rt, next);
      if (!rec) return;
      // Never wipe open conflict drafts or prior failed transport ops (preserve each independently).
      const transportItemLabel =
        (!rec.fromInputMismatch
          ? findVNodeItemLabel(lastRenderedRootRef.current ?? preDispatchRootRef.current, rec.sourceNodeId)
          : undefined) ?? (sanitizeHostDisplayText(rec.state, MAX_STAGE_NAME_CHARS) || undefined);
      const entry: HostTransportFailureNotice = {
        kind: "transport",
        state: rec.state,
        itemLabel: transportItemLabel,
        message: formatTransportErrorMessage(cbRef.current.locale),
        retryOp: rec.wireOp,
        sourceNodeId: rec.sourceNodeId,
        bindsInput: rec.bindsInput,
        draftText: rec.draftText,
        draftKind: rec.draftKind,
        draftHandlerId: rec.draftHandlerId,
        draftEventKey: rec.draftEventKey,
        draftArgsKind: rec.draftArgsKind,
        fromInputMismatch: rec.fromInputMismatch,
      };
      const nextTransports = [
        ...transportFailuresRef.current.filter((t) => t.retryOp.opId !== opId),
        entry,
      ];
      transportFailuresRef.current = nextTransports;
      setTransportFailures(nextTransports);
    },
    [getLiveRuntime, clearInFlightOp, applyRuntimeMutationFrame],
  );

  const dispatchWireOpToHost = useCallback(
    (
      rt: SproutRuntime,
      wireOp: SharedOpRequest,
      meta: LocalOpMeta,
      explicitBinding?: RuntimeBinding,
      isUnmountFlush = false,
      explicitInputBinding?: InputOpBinding,
    ) => {
      const binding = explicitBinding ?? runtimeBindingsRef.current.get(rt);
      // Per security review #1 (r3): NEVER emit through another card/actor's callback or across
      // committed card identity boundaries. Always invoke `binding.onSharedOp`, never `cbRef.current`.
      if (!binding || committedIdentityRef.current !== binding.identityKey) {
        return;
      }
      // Genuine unmount flush of held delayed removes: emit via this runtime's bound callback
      // without arming any orphan pending-indicator timers.
      if (isUnmountFlush) {
        binding.onSharedOp?.(wireOp, meta);
        return;
      }
      if (runtimeRef.current !== rt) {
        return;
      }
      const spec = rt.declaration.shared[wireOp.state];
      const isStage = spec?.kind === "stage";
      // Per Kirby's UI spec: `counter` ops do NOT show "Saving..." (tiny number); `stage` shows immediately.
      const trackPending = spec?.kind !== "counter";
      const inputBinding =
        explicitInputBinding ??
        matchOpToInputDraft(wireOp, meta.localOp.sourceNodeId, activeDispatchInputRef.current);

      const rec: InFlightOpRecord = {
        opId: wireOp.opId,
        state: wireOp.state,
        wireOp,
        sourceNodeId: meta.localOp.sourceNodeId,
        ...inputBinding,
        isStage,
        trackPending,
        visible: isStage,
        timerId: null,
      };

      if (!isStage && trackPending) {
        const delay = Math.max(0, cbRef.current.pendingDelayMs);
        rec.timerId = setTimeout(() => {
          const current = inFlightOpsRef.current.get(wireOp.opId);
          if (!current || runtimeRef.current !== rt) return;
          current.visible = true;
          current.timerId = null;
          syncVisiblePendingSets();
        }, delay);
      }

      inFlightOpsRef.current.set(wireOp.opId, rec);
      if (isStage) syncVisiblePendingSets();

      const res = binding.onSharedOp?.(wireOp, meta);
      if (res && typeof (res as Promise<SharedOpAck>).then === "function") {
        void (res as Promise<SharedOpAck>).then(
          (ack) => {
            if (
              !ack ||
              runtimeRef.current !== rt ||
              committedIdentityRef.current !== binding.identityKey
            ) {
              return;
            }
            if (ack.ok) {
              settleConfirm(wireOp.opId, ack.snapshot);
            } else if (ack.kind === "rule") {
              settleRuleReject(wireOp.opId, ack.code, ack.message, ack.conflict);
            } else {
              settleTransportFailure(wireOp.opId, ack.message);
            }
          },
          () => {
            if (
              runtimeRef.current !== rt ||
              committedIdentityRef.current !== binding.identityKey
            ) {
              return;
            }
            settleTransportFailure(wireOp.opId);
          },
        );
      }
    },
    [syncVisiblePendingSets, settleConfirm, settleRuleReject, settleTransportFailure],
  );

  useImperativeHandle(
    ref,
    () => ({
      confirmSharedOp: settleConfirm,
      rejectSharedOp: settleRuleReject,
      failSharedOpTransport: settleTransportFailure,
      setViewerSnapshot: (nextSnap: ViewerSnapshot) => {
        const rt = getLiveRuntime();
        const safeSnap = normalizeSnapshotProp(nextSnap);
        if (!rt || !safeSnap) return;
        let next: V2SurfaceFrame | null = null;
        try {
          next = rt.setViewerSnapshot(safeSnap);
        } catch {
          return;
        }
        computedFallbackRef.current = safeRenderFallback(rt);
        applyRuntimeMutationFrame(rt, next);
        reconcileHostStateWithSnapshot(rt, safeSnap);
      },
      getStaticSnapshot: () =>
        getLiveRuntime()?.getStaticSnapshot() ?? effectiveEvictedSnapshot ?? null,
      renderPlainTextFallback: () =>
        safeRenderFallback(getLiveRuntime()) || fallbackText || "",
    }),
    [
      getLiveRuntime,
      settleConfirm,
      settleRuleReject,
      settleTransportFailure,
      applyRuntimeMutationFrame,
      reconcileHostStateWithSnapshot,
      effectiveEvictedSnapshot,
      fallbackText,
    ],
  );

  // Offline > 5s -> controls switch to read-only result view (first 5s unchanged; no duplicate reconnect banner)
  useEffect(() => {
    if (online) {
      setOfflineReadOnly(false);
      return;
    }
    const timer = setTimeout(() => {
      setOfflineReadOnly(true);
    }, Math.max(0, offlineReadOnlyDelayMs));
    return () => clearTimeout(timer);
  }, [online, offlineReadOnlyDelayMs]);

  // Auto-retry a previously failed hydration once network connectivity recovers.
  const prevOnlineRef = useRef(online);
  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = online;
    if (!wasOnline && online && hydrationFailed && shouldHydrate) {
      setHydrationFailed(false);
      setHydrationAttempt((n) => n + 1);
    }
  }, [online, hydrationFailed, shouldHydrate]);

  // Per review #15 & Kirby r2 #2: once read-only / offline >5s engages, cancel any unsent 5s delete
  // timers AND close/cancel any open irreversible confirmation dialog (no queued offline mutations).
  useEffect(() => {
    if (!effectiveReadOnly) return;
    const rt = getLiveRuntime();
    if (delayedTimersRef.current.size > 0) {
      for (const [opId, timer] of delayedTimersRef.current.entries()) {
        clearTimeout(timer);
        delayedTimersRef.current.delete(opId);
        if (rt) {
          applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
        }
      }
      setDelayedRemoves([]);
    }
    const curStage = pendingStageConfirmRef.current;
    if (curStage) {
      pendingStageConfirmRef.current = null;
      setPendingStageConfirm(null);
      if (rt && curStage.runtime === rt) {
        applyRuntimeMutationFrame(rt, rt.cancelPendingOp(curStage.opId));
      }
    }
  }, [effectiveReadOnly, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      inViewportRef.current = true;
      setInViewport(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      const visible = entries[0]?.isIntersecting !== false;
      inViewportRef.current = visible;
      const rt = getLiveRuntime();
      if (visible) {
        setInViewport(true);
        rt?.resume?.();
        if (evictedNeedsRefreshRef.current && rt && !rt.hydrated) {
          const refreshed = rt.refresh();
          if (refreshed) {
            applyFrameUpdate(rt, refreshed);
          }
        }
        // Per review r5 #3: resume guest rAF/interval tick loop when card scrolls back into view.
        tickArmRef.current?.();
      } else {
        tickSuspendRef.current?.();
        rt?.pause?.();
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, [getLiveRuntime, applyFrameUpdate]);

  useEffect(() => {
    if (
      !shouldHydrate ||
      effectiveFrame !== null ||
      canUseWarmCache ||
      isUnknownCatalogVersion ||
      hydrationFailed ||
      effectiveCompileFailed
    ) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowColdSkeleton(true);
    }, Math.max(0, pendingDelayMs));
    return () => clearTimeout(timer);
  }, [
    shouldHydrate,
    effectiveFrame,
    canUseWarmCache,
    isUnknownCatalogVersion,
    hydrationFailed,
    effectiveCompileFailed,
    pendingDelayMs,
  ]);

  useEffect(() => {
    if (!shouldHydrate) return;
    let cancelled = false;
    let flushingOnUnmount = false;
    let createdRuntime: SproutRuntime | null = null;
    const activeInFlight = inFlightOpsRef.current;
    const activeDelayed = delayedTimersRef.current;
    const capturedIdentityKey = cardIdentityKey;
    const binding: RuntimeBinding = {
      identityKey: capturedIdentityKey,
      onSharedOp: cbRef.current.onSharedOp,
      onHostAction: cbRef.current.onHostAction,
      onDraft: cbRef.current.onDraft,
      onOpenLink: cbRef.current.onOpenLink,
      onStaticSnapshot: cbRef.current.onStaticSnapshot,
      onDiagnostics: cbRef.current.onDiagnostics,
      onFrame: cbRef.current.onFrame,
      onLog: cbRef.current.onLog,
    };

    void (async () => {
      try {
        const mod = await cbRef.current.loadCore();
        if (cancelled || committedIdentityRef.current !== capturedIdentityKey) return;
        toStaticSnapshotRef.current = mod.toStaticTreeSnapshot;
        moduleResolverCtorRef.current = mod.ModuleResolver ?? null;
        if (!mod.getEngine()) {
          setEngineBooting(true);
          try {
            await mod.initEngine();
          } finally {
            setEngineBooting(false);
          }
        }
        if (cancelled || committedIdentityRef.current !== capturedIdentityKey) return;

        const preservedScopeId = detectSnapshotScopePrefix(initialSnapshotRef.current?.root);
        const rt = new mod.SproutRuntime({
          messageId,
          ...(preservedScopeId ? { scopeId: preservedScopeId } : {}),
          catalog: catalogPolicyRef,
          catalogVersion: catalogVersionKey,
          manifest: cbRef.current.manifest,
          modulePolicy: cbRef.current.modulePolicy,
          actor: actorRef.current,
          snapshot: initialSnapshotPropRef.current,
          pool,
          chatContext: initialChatContextRef.current,
          reducedMotion: initialReducedMotionRef.current,
          colorScheme: initialColorSchemeRef.current,
          delayedRemoveMs: cbRef.current.delayedRemoveMs,
          resolveResource: cbRef.current.resolveResource,
          resourcePolicy: cbRef.current.resourcePolicy,
          // Per review r4 #3: share the exact same epoch clock (`Date.now`) between guest
          // timers and host `tick()` / `schedule()` so `nextAt - now` never overflows 2^31.
          now: () => Date.now(),
          callbacks: {
            onSharedOp: (wireOp, meta) => {
              if (committedIdentityRef.current !== capturedIdentityKey) return;
              if (!flushingOnUnmount && runtimeRef.current !== rt) return;
              const probe = conflictProbeCaptureRef.current;
              if (probe) {
                probe.probeOpIds.push(wireOp.opId);
                if (wireOp.state === probe.targetState) {
                  probe.capturedOp = wireOp;
                }
                return;
              }
              const activeInput = activeDispatchInputRef.current;
              if (
                activeInput?.isTextChange &&
                conflictNoticesRef.current.some(
                  (c) =>
                    c.state === wireOp.state &&
                    c.anchorNodeId === activeInput.nodeId &&
                    isEmptyNumberZeroCoercion(
                      activeInput.text,
                      isNumericConflictInput(
                        c.draftKind,
                        rt.declaration,
                        wireOp.state,
                        lastRenderedRootRef.current ?? preDispatchRootRef.current,
                        c.anchorNodeId,
                      ),
                      wireOp,
                    ),
                )
              ) {
                activeDispatchSuppressedOpsRef.current?.push(wireOp.opId);
                return;
              }
              activeDispatchEmittedOpsRef.current?.set(wireOp.state, wireOp);
              if (
                !flushingOnUnmount &&
                meta.isIrreversibleStageTransition &&
                cbRef.current.confirmIrreversibleStage
              ) {
                // Per review #13: cancel any superseded unconfirmed stage op before opening the new modal.
                const prevConfirm = pendingStageConfirmRef.current;
                if (prevConfirm && prevConfirm.opId !== wireOp.opId && prevConfirm.runtime === rt) {
                  rt.cancelPendingOp(prevConfirm.opId);
                }

                const stSpec = rt.declaration.shared[wireOp.state] as StageStateSpec | undefined;
                const targetStage = wireOp.op.type === "advance" ? wireOp.op.to : "";
                const locksStates = stSpec?.locks?.[targetStage] ?? [];
                const lockedKinds: SharedStateSpec["kind"][] = [];
                for (const key of locksStates) {
                  const lockedSpec = rt.declaration.shared[key];
                  if (lockedSpec) lockedKinds.push(lockedSpec.kind);
                }
                // Per Tenny r3 #2 & Kirby msg=59b0aa45: confirm dialog title AND primary button
                // are ALWAYS host-generated ("Move to "{stage}"" / "进入「{stage}」"); card button
                // copy never enters the confirmation dialog.
                const title = formatStageConfirmTitle(targetStage, cbRef.current.locale);
                const actionLabel = formatStageFallbackAction(targetStage, cbRef.current.locale);
                const consequence = formatStageConsequence(lockedKinds, cbRef.current.locale);
                const nextConfirm: ActiveStageConfirm = {
                  opId: wireOp.opId,
                  state: wireOp.state,
                  targetStage,
                  title,
                  actionLabel,
                  consequence,
                  wireOp,
                  locksStates,
                  runtime: rt,
                };
                pendingStageConfirmRef.current = nextConfirm;
                setPendingStageConfirm(nextConfirm);
                return;
              }
              dispatchWireOpToHost(rt, wireOp, meta, binding, flushingOnUnmount);
            },
            onLocalOpRejected: (rej, sourceNodeId) => {
              if (runtimeRef.current !== rt || committedIdentityRef.current !== capturedIdentityKey) {
                return;
              }
              if (conflictProbeCaptureRef.current) return;
              rejectedInDispatchRef.current = true;
              if (rej.code === "conflict") {
                setRuleRejection(null);
                return;
              }
              // When the user is editing a conflicting input and the card's handler emits an invalid
              // value for that same state, the conflict row switches to Kirby's unaccepted-draft copy
              // instead of stacking a duplicate rule-rejection row.
              const activeInput = activeDispatchInputRef.current;
              if (
                activeInput?.isTextChange &&
                conflictNoticesRef.current.some(
                  (c) => c.state === rej.state && c.anchorNodeId === activeInput.nodeId,
                )
              ) {
                return;
              }
              // Never clear open conflict drafts or transport failures on an unrelated rule rejection.
              const localItemLabel =
                findVNodeItemLabel(preDispatchRootRef.current ?? lastRenderedRootRef.current, sourceNodeId) ??
                (sanitizeHostDisplayText(rej.state, MAX_STAGE_NAME_CHARS) || undefined);
              const rejInfo = buildRuleRejectionInfo(rej.code, rej.state);
              setRuleRejection({
                kind: "rule",
                code: rej.code,
                state: rej.state,
                itemLabel: localItemLabel,
                message: rejInfo.message,
                closedBy: rejInfo.closedBy,
                isPoll: rejInfo.isPoll,
              });
            },
            onDelayedRemoveQueued: (localOp: LocalPendingOp) => {
              if (
                cancelled ||
                runtimeRef.current !== rt ||
                committedIdentityRef.current !== capturedIdentityKey
              ) {
                return;
              }
              if (conflictProbeCaptureRef.current) {
                conflictProbeCaptureRef.current.probeDelayedRemoveOpIds.push(localOp.opId);
                return;
              }
              const itemId =
                localOp.op.type === "remove" && "id" in localOp.op ? localOp.op.id : "";
              const delay = Math.max(0, cbRef.current.delayedRemoveMs);
              const itemLabel = resolveRemovedItemLabel(
                rt,
                preDispatchRootRef.current ?? lastRenderedRootRef.current,
                localOp.state,
                itemId,
              );
              const entry: HostDelayedRemoveItem = {
                opId: localOp.opId,
                state: localOp.state,
                itemId,
                itemLabel,
                enqueuedAt: localOp.enqueuedAt,
                expiresAt: localOp.enqueuedAt + delay,
              };
              setDelayedRemoves((prev) => [...prev.filter((d) => d.opId !== localOp.opId), entry]);
              const timer = setTimeout(() => {
                activeDelayed.delete(localOp.opId);
                // Per security review #1 (r3): if the card/actor identity changed or this runtime
                // was torn down before the timer fired, cancel cleanly instead of flushing.
                if (
                  cancelled ||
                  runtimeRef.current !== rt ||
                  committedIdentityRef.current !== capturedIdentityKey
                ) {
                  rt.undoDelayedRemove(localOp.opId);
                  return;
                }
                setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
                // Per review #15: NEVER emit delayed remove while offline or read-only.
                if (!onlineRef.current || cbRef.current.effectiveReadOnly) {
                  applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(localOp.opId));
                  return;
                }
                rt.flushDelayedRemove(localOp.opId);
              }, delay);
              activeDelayed.set(localOp.opId, timer);
            },
            onDelayedRemoveCancelled: (localOp) => {
              const t = activeDelayed.get(localOp.opId);
              if (t !== undefined) {
                clearTimeout(t);
                activeDelayed.delete(localOp.opId);
              }
              setDelayedRemoves((prev) => prev.filter((d) => d.opId !== localOp.opId));
            },
            onDraft: (text) => {
              if (conflictProbeCaptureRef.current) return;
              if (runtimeRef.current === rt && committedIdentityRef.current === capturedIdentityKey) {
                binding.onDraft?.(text);
              }
            },
            onOpenLink: (url) => {
              if (conflictProbeCaptureRef.current) return;
              if (runtimeRef.current === rt && committedIdentityRef.current === capturedIdentityKey) {
                binding.onOpenLink?.(url);
              }
            },
            onHostAction: (action, params) => {
              if (conflictProbeCaptureRef.current) return;
              if (runtimeRef.current === rt && committedIdentityRef.current === capturedIdentityKey) {
                binding.onHostAction?.(action, params);
              }
            },
            onLog: (level, msg) => {
              if (runtimeRef.current === rt && committedIdentityRef.current === capturedIdentityKey) {
                binding.onLog?.(level, msg);
              }
            },
            onEvict: (lastFrame) => {
              if (
                cancelled ||
                !lastFrame ||
                runtimeRef.current !== rt ||
                committedIdentityRef.current !== capturedIdentityKey
              ) {
                return;
              }
              // Never cache an evicted frame that contains unconfirmed optimistic state.
              if (hasUnconfirmedHostState(rt, lastFrame)) return;
              const snap = mod.toStaticTreeSnapshot(lastFrame);
              if (snap) {
                setEvictedSnapshot({ identityKey: capturedIdentityKey, snapshot: snap });
                emitStaticSnapshotIfChanged(rt, lastFrame);
              }
            },
          },
        });
        createdRuntime = rt;
        runtimeBindingsRef.current.set(rt, binding);
        runtimeRef.current = rt;
        prefetchedSpecsRef.current.clear();
        inFlightSpecsRef.current.clear();
        prefetchDiagnosticsRef.current.clear();
        lastSyncedSnapshotRef.current = initialSnapshotPropRef.current;
        lastSyncedColorSchemeRef.current = initialColorSchemeRef.current;
        lastSyncedChatContextRef.current = initialChatContextRef.current;
        lastSyncedReducedMotionRef.current = initialReducedMotionRef.current;
        setHydrationFailed(false);
        // Per review r4 #6: monotonic generation counter (not boolean `coreLoaded`) so
        // React batching cleanup + same-identity recreate outside `act` ALWAYS triggers
        // source/snapshot/tick effects on the new runtime instance.
        runtimeGenRef.current += 1;
        setRuntimeGen(runtimeGenRef.current);
      } catch (err) {
        if (!cancelled && committedIdentityRef.current === capturedIdentityKey) {
          pendingActivationQueueRef.current = [];
          setActivatingNodeIds(new Set());
          setNeedsSourceSync(false);
          setShowColdSkeleton(false);
          setHydrationFailed(true);
          // Per review #6 & #10: never leak raw load errors into host chrome; emit to `onDiagnostics`.
          binding.onDiagnostics?.([
            {
              code: "RUNTIME_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          ]);
        }
      }
    })();

    return () => {
      cancelled = true;
      for (const rec of activeInFlight.values()) {
        if (rec.timerId !== null) clearTimeout(rec.timerId);
      }
      activeInFlight.clear();
      const heldOpIds = [...activeDelayed.keys()];
      for (const timer of activeDelayed.values()) {
        clearTimeout(timer);
      }
      activeDelayed.clear();
      pendingStageConfirmRef.current = null;
      if (createdRuntime) {
        // Detach `runtimeRef` BEFORE `dispose()` so any genuine unmount flush of delayed removes
        // emits without arming orphan pending-indicator timers, and clear `pendingActivationQueueRef`
        // only when tearing down an actual runtime (never when retrying a failed loadCore).
        pendingActivationQueueRef.current = [];
        setActivatingNodeIds(new Set());
        if (runtimeRef.current === createdRuntime) runtimeRef.current = null;
        // Per security review #1/#2: ONLY a genuine component unmount while online & writable
        // for the same committed card identity may flush held 5s delayed removes; card/actor/
        // catalog/pool/hydrate-mode switches and offline/read-only always cancel via undoDelayedRemove.
        const allowUnmountFlush =
          isUnmountingRef.current &&
          committedIdentityRef.current === capturedIdentityKey &&
          onlineRef.current &&
          !cbRef.current.effectiveReadOnly;
        if (!allowUnmountFlush) {
          for (const opId of heldOpIds) {
            createdRuntime.undoDelayedRemove(opId);
          }
          createdRuntime.dispose();
        } else {
          flushingOnUnmount = true;
          try {
            createdRuntime.dispose();
          } finally {
            flushingOnUnmount = false;
          }
        }
        for (const rec of activeInFlight.values()) {
          if (rec.timerId !== null) clearTimeout(rec.timerId);
        }
        activeInFlight.clear();
      }
      setPendingStageConfirm(null);
      setDelayedRemoves([]);
      setConflictNotices([]);
      setRuleRejection(null);
      setTransportFailures([]);
      setVisiblePendingStates(new Set());
      setVisiblePendingNodeIds(new Set());
      setVisibleStagePendingNodeIds(new Set());
      setRuntimeGen(0);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- dynamic values sync via dedicated effects below; keyed on policy/version (not catalog wrapper identity).
  }, [shouldHydrate, messageId, catalogVersionKey, catalogPolicyRef, actorKey, pool, hydrationAttempt]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    let rafId = 0;

    const runSync = () => {
      const liveRt = getLiveRuntime();
      if (!liveRt || liveRt !== rt) return;
      const binding = runtimeBindingsRef.current.get(liveRt);
      if (streaming) {
        lastStreamSyncAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
      } else {
        lastStreamSyncAtRef.current = 0;
      }

      // Close P1-1 TOCTOU window: always sync the latest committed external snapshot BEFORE
      // `updateSource` and pre-activation replay check `stateSeq`.
      const latestSnap = initialSnapshotPropRef.current;
      if (latestSnap && lastSyncedSnapshotRef.current !== latestSnap) {
        lastSyncedSnapshotRef.current = latestSnap;
        try {
          liveRt.setViewerSnapshot(latestSnap);
        } catch {
          // Ignore malformed external snapshot.
        }
      }

      const res = liveRt.updateSource(source, { streaming });
      setDeclaration(res.declaration);
      computedFallbackRef.current = safeRenderFallback(liveRt);

      // Parallel Multi-CDN / Local Mirror prefetch: start fetching external pure-JS/React
      // imports as soon as `@sprout/compiler` discovers them (even while still streaming!),
      // then re-sync automatically once bundles register into the QuickJS sandbox.
      const policy = cbRef.current.modulePolicy;
      const missingImports =
        policy && res.imports && res.imports.length > 0
          ? res.imports.filter((imp) => {
              const spec = imp.specifier;
              if (!imp.complete || !spec) return false;
              if (BUILTIN_VIRTUAL_IMPORTS.has(spec)) return false;
              if (policy.virtualModules && Object.hasOwn(policy.virtualModules, spec)) return false;
              return !prefetchedSpecsRef.current.has(spec) && !inFlightSpecsRef.current.has(spec);
            })
          : [];
      const hasInFlightImports =
        policy !== undefined &&
        res.imports !== undefined &&
        res.imports.some((imp) => imp.specifier && inFlightSpecsRef.current.has(imp.specifier));

      if (policy && missingImports.length > 0) {
        for (const imp of missingImports) inFlightSpecsRef.current.add(imp.specifier);
        let resolver = sharedModuleResolvers.get(policy);
        if (!resolver && moduleResolverCtorRef.current) {
          resolver = new moduleResolverCtorRef.current(policy);
          sharedModuleResolvers.set(policy, resolver);
        }
        const targetRt = liveRt;
        void targetRt
          .prefetchModules(resolver ?? policy, missingImports)
          .then((prefetched) => {
            if (runtimeRef.current !== targetRt) return;
            for (const imp of missingImports) {
              inFlightSpecsRef.current.delete(imp.specifier);
              prefetchedSpecsRef.current.add(imp.specifier);
            }
            if (prefetched.diagnostics.length > 0) {
              for (const imp of missingImports) {
                const relevant = prefetched.diagnostics.filter(
                  (d) =>
                    d.message.includes(`"${imp.specifier}"`) ||
                    d.message.includes(imp.specifier.split("@")[0] ?? imp.specifier),
                );
                if (relevant.length > 0) {
                  prefetchDiagnosticsRef.current.set(imp.specifier, relevant);
                }
              }
              // Fallback: attach any unmatched diagnostics under the first specifier
              if (prefetchDiagnosticsRef.current.size === 0 && missingImports[0]) {
                prefetchDiagnosticsRef.current.set(missingImports[0].specifier, prefetched.diagnostics);
              }
            }
            setModuleSyncGen((g) => g + 1);
          })
          .catch((err) => {
            if (runtimeRef.current !== targetRt) return;
            for (const imp of missingImports) {
              inFlightSpecsRef.current.delete(imp.specifier);
              prefetchedSpecsRef.current.add(imp.specifier);
            }
            if (missingImports[0]) {
              prefetchDiagnosticsRef.current.set(missingImports[0].specifier, [
                {
                  code: "MODULE_LOAD_ERROR",
                  message: err instanceof Error ? err.message : String(err),
                },
              ]);
            }
            setModuleSyncGen((g) => g + 1);
          });
      }

      const waitingOnModules =
        (missingImports.length > 0 || hasInFlightImports) &&
        Boolean(res.error && /import is not supported|tried to import/i.test(res.error.message));

      const activePrefetchDiags: Diagnostic[] = [];
      if (res.imports) {
        for (const imp of res.imports) {
          const cachedDiags = prefetchDiagnosticsRef.current.get(imp.specifier);
          if (cachedDiags) activePrefetchDiags.push(...cachedDiags);
        }
      }

      const isEmptyInitialStreamingFrame =
        streaming &&
        res.frame !== null &&
        res.frame.root.length === 0 &&
        (!lastRenderedRootRef.current || lastRenderedRootRef.current.length === 0);
      if (res.frame && !isEmptyInitialStreamingFrame) {
        applyFrameUpdate(liveRt, res.frame);
      }
      if (res.error && !streaming && !waitingOnModules) {
        setShowColdSkeleton(false);
        if (!res.frame) {
          setFrame(null);
          setCompileFailed(true);
          setStrictFailAfterStream(false);
        } else {
          setStrictFailAfterStream(true);
          setHostNotice(
            cbRef.current.locale === "zh"
              ? "这张卡片暂时无法更新。"
              : "This card couldn't update right now.",
          );
        }
      } else if (!res.error) {
        setCompileFailed(false);
        setStrictFailAfterStream(false);
        setHostNotice(null);
      }
      if (!waitingOnModules) {
        const mergedDiags =
          activePrefetchDiags.length > 0 ? [...activePrefetchDiags, ...res.diagnostics] : res.diagnostics;
        if (mergedDiags.length > 0) binding?.onDiagnostics?.(mergedDiags);
      }

      // Source/stream sync complete: allow `on-interaction` mode to release the runtime once the
      // final source has compiled & rendered into `frame` and emitted its clean static snapshot.
      if (!streaming && !waitingOnModules) {
        setNeedsSourceSync(false);
      }

      const queued = pendingActivationQueueRef.current;
      if (queued.length > 0) {
        pendingActivationQueueRef.current = [];
        setActivatingNodeIds(new Set());
        if (res.frame && !res.error && !cbRef.current.effectiveReadOnly && !streaming) {
          const first = queued[0]!;
          const sameSeq = res.frame.stateSeq === first.seenSeq;
          const sameTree = normalizeScopePrefixesJson(res.frame.root) === first.seenRootJson;
          if (!sameSeq || !sameTree) {
            setHostNotice(
              cbRef.current.locale === "zh"
                ? "卡片刚刚更新了，请再试一次。"
                : "This card just updated — please try again.",
            );
            return;
          }
          let currentFrame = res.frame;
          for (let i = 0; i < queued.length; i++) {
            const ev = queued[i]!;
            if (i > 0) {
              if (
                currentFrame.stateSeq !== ev.seenSeq ||
                !hasMatchingTargetHandler(currentFrame.root, ev.sourceNodeId, ev.handlerId)
              ) {
                setHostNotice(
                  cbRef.current.locale === "zh"
                    ? "卡片刚刚更新了，请再试一次。"
                    : "This card just updated — please try again.",
                );
                break;
              }
            }
            preDispatchRootRef.current = currentFrame.root;
            const pendingEventKey =
              ev.eventKey ?? findEventKeyForHandler(currentFrame.root, ev.sourceNodeId, ev.handlerId);
            activeDispatchInputRef.current = {
              nodeId: ev.sourceNodeId,
              text: extractInputEventText(ev.args),
              handlerId: ev.handlerId,
              eventKey: pendingEventKey,
              argsKind: detectInputArgsKind(ev.args),
              isTextChange: isTextChangeEvent(ev.args, pendingEventKey),
            };
            let disp: ReturnType<SproutRuntime["dispatch"]>;
            try {
              disp = liveRt.dispatch(ev.handlerId, ev.args, {
                expectedRevision: currentFrame.revision,
              });
            } finally {
              activeDispatchInputRef.current = null;
            }
            if (disp.frame) {
              currentFrame = disp.frame;
              applyFrameUpdate(liveRt, disp.frame);
            }
            if (disp.diagnostics.length > 0) binding?.onDiagnostics?.(disp.diagnostics);
            if (disp.error) {
              setHostNotice(
                cbRef.current.locale === "zh"
                  ? "刚才的操作未能完成。"
                  : "Couldn't complete that action.",
              );
              break;
            }
          }
        }
      }
    };

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const shouldCoalesceStream =
      streaming &&
      lastRenderedRootRef.current !== undefined &&
      lastStreamSyncAtRef.current > 0 &&
      nowMs - lastStreamSyncAtRef.current < 16 &&
      typeof requestAnimationFrame === "function";

    if (shouldCoalesceStream) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        runSync();
      });
      return () => {
        if (rafId) cancelAnimationFrame(rafId);
      };
    }

    runSync();
    return undefined;
  }, [runtimeGen, moduleSyncGen, source, streaming, getLiveRuntime, applyFrameUpdate]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt || !safeSnapshotProp) return;
    if (lastSyncedSnapshotRef.current === safeSnapshotProp) return;
    lastSyncedSnapshotRef.current = safeSnapshotProp;
    let next: V2SurfaceFrame | null = null;
    try {
      next = rt.setViewerSnapshot(safeSnapshotProp);
    } catch {
      return;
    }
    computedFallbackRef.current = safeRenderFallback(rt);
    applyRuntimeMutationFrame(rt, next);
    reconcileHostStateWithSnapshot(rt, safeSnapshotProp);
  }, [runtimeGen, safeSnapshotProp, getLiveRuntime, applyRuntimeMutationFrame, reconcileHostStateWithSnapshot]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    if (lastSyncedColorSchemeRef.current === resolvedScheme) return;
    lastSyncedColorSchemeRef.current = resolvedScheme;
    const next = rt.setColorScheme(resolvedScheme);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, resolvedScheme, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    const normalized = chatContext ?? null;
    if (lastSyncedChatContextRef.current === normalized) return;
    lastSyncedChatContextRef.current = normalized;
    const next = rt.setChatContext(normalized);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, chatContext, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt) return;
    if (lastSyncedReducedMotionRef.current === reducedMotion) return;
    lastSyncedReducedMotionRef.current = reducedMotion;
    const next = rt.setReducedMotion(reducedMotion);
    applyRuntimeMutationFrame(rt, next);
  }, [runtimeGen, reducedMotion, getLiveRuntime, applyRuntimeMutationFrame]);

  useEffect(() => {
    slowPausedRef.current = slowPaused ?? isSlowKeyPaused(slowResetKey);
    if (slowPausedRef.current) tickCancelRef.current?.();
    else setSlowResumeSeq((s) => s + 1);
  }, [slowResetKey, slowPaused]);

  useEffect(() => {
    const rt = getLiveRuntime();
    if (runtimeGen === 0 || !rt || effectiveReadOnly) return;
    const myEpoch = tickEpochRef.current;
    const myIdentity = committedIdentityRef.current;
    let rafId = 0;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const isStillLive = () =>
      !cancelled &&
      !slowPausedRef.current &&
      tickEpochRef.current === myEpoch &&
      runtimeRef.current === rt &&
      committedIdentityRef.current === myIdentity;

    const suspendTimers = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const cancelAll = () => {
      cancelled = true;
      suspendTimers();
    };
    tickCancelRef.current = cancelAll;
    tickSuspendRef.current = suspendTimers;

    const arm = () => {
      if (!isStillLive()) return;
      if (rafId !== 0 || timerId !== null) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (!inViewportRef.current) return;
      const sched = rt.schedule();
      if (sched.raf) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (!isStillLive()) return;
          const out = rt.tick(Date.now());
          if (!isStillLive()) return;
          if (out.frame) applyFrameUpdate(rt, out.frame);
          arm();
        });
      } else if (sched.nextAt !== null) {
        // Clamp to signed 32-bit int max so huge guest delays never wrap to 1ms tight loops.
        const delay = Math.min(2_147_483_647, Math.max(4, sched.nextAt - Date.now()));
        timerId = setTimeout(() => {
          timerId = null;
          if (!isStillLive()) return;
          const out = rt.tick(Date.now());
          if (!isStillLive()) return;
          if (out.frame) applyFrameUpdate(rt, out.frame);
          arm();
        }, delay);
      }
    };

    tickArmRef.current = arm;
    arm();
    const onVisibility = () => {
      if (document.hidden) {
        suspendTimers();
        rt.pause?.();
      } else if (isStillLive()) {
        rt.resume?.();
        arm();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      cancelAll();
      if (tickCancelRef.current === cancelAll) tickCancelRef.current = null;
      if (tickSuspendRef.current === suspendTimers) tickSuspendRef.current = null;
      if (tickArmRef.current === arm) tickArmRef.current = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [runtimeGen, effectiveReadOnly, slowResumeSeq, getLiveRuntime, applyFrameUpdate]);

  const dispatchEvent = useCallback(
    (handlerId: string, args: readonly unknown[], sourceNodeId: string): boolean | "queued" => {
      if (effectiveReadOnly || streaming || effectiveStrictFailAfterStream) return false;

      // Per Kirby's Rule 4 & review #16: clear rule rejection & transient host notice on next action,
      // while preserving unsent transport retry bars and open conflict drafts.
      setRuleRejection(null);
      setHostNotice(null);

      const rt = getLiveRuntime();
      if (!rt) {
        const seenRoot =
          effectiveFrame?.root ??
          (effectiveEvictedSnapshot
            ? [effectiveEvictedSnapshot.root]
            : canUseWarmCache && initialSnapshot
              ? [initialSnapshot.root]
              : null);
        const seenSeq =
          effectiveFrame?.stateSeq ??
          effectiveEvictedSnapshot?.stateSeq ??
          (canUseWarmCache && initialSnapshot ? initialSnapshot.stateSeq : null);
        if (seenRoot !== null && seenSeq !== null) {
          const eventKey = findEventKeyForHandler(seenRoot, sourceNodeId, handlerId);
          // Do not trigger lazy Path A hydration on passive hover/move events brushing over an inactive card.
          if (
            eventKey === "pointerMove" ||
            eventKey === "mouseMove" ||
            eventKey === "pointerEnter" ||
            eventKey === "pointerLeave" ||
            eventKey === "pointerCancel" ||
            eventKey === "mouseEnter" ||
            eventKey === "mouseLeave"
          ) {
            return false;
          }
          const textChange = isTextChangeEvent(args, eventKey);
          const entry: PendingActivationEvent = {
            handlerId,
            args,
            sourceNodeId,
            eventKey,
            isTextChange: textChange,
            seenRootJson: normalizeScopePrefixesJson(seenRoot),
            seenSeq,
          };
          const q = pendingActivationQueueRef.current;
          if (textChange) {
            // Coalesce consecutive text edits on the same input so typing "hello" replays the full draft.
            const prevIdx = q.findIndex(
              (item) =>
                item.isTextChange &&
                item.sourceNodeId === sourceNodeId &&
                item.eventKey === eventKey,
            );
            if (prevIdx !== -1 && prevIdx === q.length - 1) {
              q[prevIdx] = entry;
            } else if (q.length < MAX_PRE_ACTIVATION_QUEUE) {
              q.push(entry);
            }
          } else if (q.length < MAX_PRE_ACTIVATION_QUEUE) {
            q.push(entry);
          }
          setActivatingNodeIds((prev) => {
            if (prev.has(sourceNodeId)) return prev;
            const next = new Set(prev);
            next.add(sourceNodeId);
            return next;
          });
          setInteractionRequested(true);
          // Per review #10: only retry when a prior hydration attempt actually failed
          // (never cancel an already in-flight `loadCore()` on rapid multi-clicks).
          if (hydrationFailed) {
            setHydrationFailed(false);
            setHydrationAttempt((n) => n + 1);
          }
          return "queued";
        }
        return false;
      }

      preDispatchRootRef.current = effectiveFrame?.root ?? lastRenderedRootRef.current;
      rejectedInDispatchRef.current = false;
      const eventKey = findEventKeyForHandler(preDispatchRootRef.current, sourceNodeId, handlerId);
      const argsKind = detectInputArgsKind(args);
      const textChange = isTextChangeEvent(args, eventKey);
      const emittedOps = new Map<string, SharedOpRequest>();
      const suppressedOpIds: string[] = [];
      activeDispatchInputRef.current = {
        nodeId: sourceNodeId,
        text: extractInputEventText(args),
        handlerId,
        eventKey,
        argsKind,
        isTextChange: textChange,
      };
      activeDispatchEmittedOpsRef.current = emittedOps;
      activeDispatchSuppressedOpsRef.current = suppressedOpIds;
      let res: ReturnType<SproutRuntime["dispatch"]>;
      try {
        res = rt.dispatch(handlerId, args, {
          expectedRevision: effectiveFrame?.revision,
        });
      } finally {
        activeDispatchInputRef.current = null;
        activeDispatchEmittedOpsRef.current = null;
        activeDispatchSuppressedOpsRef.current = null;
      }
      let nextFrame = res.frame;
      for (const sid of suppressedOpIds) {
        const cancelled = rt.cancelPendingOp(sid);
        if (cancelled) nextFrame = cancelled;
      }
      if (nextFrame) applyFrameUpdate(rt, nextFrame);
      if (res.diagnostics.length > 0) {
        runtimeBindingsRef.current.get(rt)?.onDiagnostics?.(res.diagnostics);
      }
      if (res.error) {
        // Per review #6: fixed host copy only; NEVER render card-thrown `Error.message` in host chrome.
        setHostNotice(
          cbRef.current.locale === "zh"
            ? "刚才的操作未能完成。"
            : "Couldn't complete that action.",
        );
        return false;
      }
      // Per review #3: when an evicted/stale surface refused replay and refreshed instead,
      // give clear neutral host feedback and return `false` so input guards retain unsent text.
      if (res.replayed === false || res.staleFrame === true) {
        setHostNotice(
          cbRef.current.locale === "zh"
            ? "卡片刚刚更新了，请再试一次。"
            : "This card just updated — please try again.",
        );
        return false;
      }
      // Per review r4 #2 & Kirby msg=c930ff5b: track whether the card's input handler actually
      // emitted an accepted op for each conflicting state bound to this input. If not, hide
      // "Use mine" and tell the user the card doesn't accept the current draft; restore it
      // once the draft changes to a value the handler accepts.
      if (textChange && conflictNoticesRef.current.some((c) => c.anchorNodeId === sourceNodeId)) {
        let changed = false;
        const nextList = conflictNoticesRef.current.map((c) => {
          if (c.anchorNodeId !== sourceNodeId) return c;
          const acceptedOp = emittedOps.get(c.state);
          const nextUnaccepted = acceptedOp === undefined;
          const nextOp = acceptedOp ?? c.originalOp;
          const nextEventKey = eventKey ?? c.draftEventKey;
          const nextArgsKind = argsKind ?? c.draftArgsKind;
          if (
            c.draftUnaccepted !== nextUnaccepted ||
            c.originalOp !== nextOp ||
            c.draftHandlerId !== handlerId ||
            c.draftEventKey !== nextEventKey ||
            c.draftArgsKind !== nextArgsKind
          ) {
            changed = true;
            return {
              ...c,
              draftUnaccepted: nextUnaccepted,
              originalOp: nextOp,
              draftHandlerId: handlerId,
              draftEventKey: nextEventKey,
              draftArgsKind: nextArgsKind,
            };
          }
          return c;
        });
        if (changed) {
          conflictNoticesRef.current = nextList;
          setConflictNotices(nextList);
        }
      }
      return !rejectedInDispatchRef.current;
    },
    [
      effectiveReadOnly,
      streaming,
      effectiveStrictFailAfterStream,
      canUseWarmCache,
      initialSnapshot,
      effectiveEvictedSnapshot,
      hydrationFailed,
      effectiveFrame,
      getLiveRuntime,
      applyFrameUpdate,
    ],
  );

  const handleRetryTransport = useCallback(
    (targetOpId?: string) => {
      if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
      const list = transportFailuresRef.current;
      const notice = targetOpId
        ? list.find((t) => t.retryOp.opId === targetOpId)
        : list[list.length - 1];
      if (!notice) return;
      // Synchronously remove from ref first so duplicate same-tick calls cannot double-emit.
      const remaining = list.filter((t) => t.retryOp.opId !== notice.retryOp.opId);
      transportFailuresRef.current = remaining;
      setTransportFailures(remaining);
      const rt = getLiveRuntime();
      if (!rt) return;
      const res = rt.submitHostOp(notice.retryOp, {
        sourceNodeId: notice.sourceNodeId,
        opId: notice.retryOp.opId,
      });
      if (res.ok) {
        applyRuntimeMutationFrame(rt, res.frame);
        dispatchWireOpToHost(rt, res.wireOp, res.meta, undefined, false, {
          bindsInput: notice.bindsInput === true,
          draftText: notice.draftText,
          draftKind: notice.draftKind,
          draftHandlerId: notice.draftHandlerId,
          draftEventKey: notice.draftEventKey,
          draftArgsKind: notice.draftArgsKind,
          fromInputMismatch: notice.fromInputMismatch,
        });
      } else {
        applyRuntimeMutationFrame(rt, res.frame);
        if (res.rejection.code === "conflict") {
          // Per review #10: never silently drop the user's draft if a retry hits a newer seq;
          // restore an inline conflict bar so the user can still choose "Use mine" or "Use theirs".
          const latest = rt.confirmedViewerSnapshot.states[notice.state];
          const anchorNodeId = notice.bindsInput
            ? locateConflictInputAnchor(
                lastRenderedRootRef.current ?? preDispatchRootRef.current,
                notice.sourceNodeId,
              )
            : undefined;
          const restored: HostConflictNotice = {
            state: notice.state,
            itemLabel: notice.itemLabel,
            draftValue: anchorNodeId ? notice.draftText : undefined,
            draftKind: anchorNodeId ? notice.draftKind : undefined,
            draftHandlerId: anchorNodeId ? notice.draftHandlerId : undefined,
            draftEventKey: anchorNodeId ? notice.draftEventKey : undefined,
            draftArgsKind: anchorNodeId ? notice.draftArgsKind : undefined,
            conflict: {
              currentSeq: latest && "seq" in latest && typeof latest.seq === "number" ? latest.seq : 0,
              currentValue: latest && "value" in latest ? latest.value : null,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : null,
            },
            originalOp: notice.retryOp,
            sourceNodeId: notice.sourceNodeId,
            anchorNodeId,
          };
          const nextConflicts = [
            ...conflictNoticesRef.current.filter((item) => item.state !== notice.state),
            restored,
          ];
          conflictNoticesRef.current = nextConflicts;
          setConflictNotices(nextConflicts);
        } else {
          const rejInfo = buildRuleRejectionInfo(res.rejection.code, res.rejection.state);
          setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            itemLabel: notice.itemLabel,
            message: rejInfo.message,
            closedBy: rejInfo.closedBy,
            isPoll: rejInfo.isPoll,
          });
        }
      }
    },
    [getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionInfo],
  );

  const handleDismissRejection = useCallback((opId?: string) => {
    if (opId) {
      transportFailuresRef.current = transportFailuresRef.current.filter(
        (t) => t.retryOp.opId !== opId,
      );
      setTransportFailures(transportFailuresRef.current);
    } else {
      setRuleRejection(null);
      transportFailuresRef.current = [];
      setTransportFailures([]);
    }
  }, []);

  const handleConflictKeepMine = useCallback(
    (targetState?: string) => {
      if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
      const list = conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c || c.draftUnaccepted) return;
      const rt = getLiveRuntime();
      if (!rt) return;
      // Synchronously remove from ref first so same-tick double clicks cannot emit two ops.
      const remaining = list.filter((item) => item.state !== c.state);
      conflictNoticesRef.current = remaining;

      // Per review r4 #2 & Kirby msg=c930ff5b: when bound to a mounted input, re-run the input's
      // own handler against the user's current draft in probe-capture mode and submit ONLY the op
      // the card's handler emits for `c.state` (cancelling all probe pending ops in `finally`).
      // Host never synthesizes or coerces a value that the card's handler wouldn't write.
      let opToSubmit: SharedOpRequest = c.originalOp;
      let probeFrame: V2SurfaceFrame | null = null;
      if (c.anchorNodeId) {
        const liveHandler = resolveLiveInputHandler(
          lastRenderedRootRef.current,
          c.anchorNodeId,
          c.draftEventKey,
        );
        if (liveHandler.mounted) {
          if (!liveHandler.handlerId) {
            const restored = [...remaining, { ...c, draftUnaccepted: true }];
            conflictNoticesRef.current = restored;
            setConflictNotices(restored);
            return;
          }
          const probeArgs = buildInputProbeArgs(
            c.draftValue ?? "",
            c.draftArgsKind,
            liveHandler.eventKey ?? c.draftEventKey,
          );
          const probe: ConflictProbeCapture = {
            targetState: c.state,
            capturedOp: null,
            probeOpIds: [],
            probeDelayedRemoveOpIds: [],
          };
          conflictProbeCaptureRef.current = probe;
          let probeError = false;
          try {
            const disp = rt.dispatch(liveHandler.handlerId, probeArgs);
            if (disp.frame) probeFrame = disp.frame;
            probeError = Boolean(disp.error);
          } finally {
            conflictProbeCaptureRef.current = null;
            for (const pid of probe.probeOpIds) {
              const f = rt.cancelPendingOp(pid);
              if (f) probeFrame = f;
            }
            for (const did of probe.probeDelayedRemoveOpIds) {
              const f = rt.undoDelayedRemove(did);
              if (f) probeFrame = f;
            }
          }
          const emptyNumberZero = isEmptyNumberZeroCoercion(
            c.draftValue ?? "",
            isNumericConflictInput(c.draftKind, rt.declaration, c.state, lastRenderedRootRef.current, c.anchorNodeId),
            probe.capturedOp,
          );
          if (probeError || !probe.capturedOp || emptyNumberZero) {
            if (probeFrame) applyRuntimeMutationFrame(rt, probeFrame);
            const restored = [...remaining, { ...c, draftUnaccepted: true }];
            conflictNoticesRef.current = restored;
            setConflictNotices(restored);
            return;
          }
          opToSubmit = probe.capturedOp;
        }
      }

      const freshOpId = `${opToSubmit.opId}_r${++retrySeqRef.current}`;
      const res = rt.submitHostOp(
        { ...opToSubmit, opId: freshOpId, ifSeq: c.conflict.currentSeq },
        { sourceNodeId: c.sourceNodeId, opId: freshOpId },
      );
      if (res.ok) {
        setConflictNotices(remaining);
        applyRuntimeMutationFrame(rt, res.frame ?? probeFrame);
        dispatchWireOpToHost(rt, res.wireOp, res.meta, undefined, false, {
          bindsInput: c.anchorNodeId !== undefined,
          draftText: c.draftValue,
          draftKind: c.draftKind,
          draftHandlerId: c.draftHandlerId,
          draftEventKey: c.draftEventKey,
          draftArgsKind: c.draftArgsKind,
          fromInputMismatch: c.anchorNodeId === undefined && c.sourceNodeId !== undefined,
        });
      } else {
        applyRuntimeMutationFrame(rt, res.frame ?? probeFrame);
        if (res.rejection.code === "conflict") {
          // Preserve user's draft and refresh the conflict detail against the latest confirmed state.
          const latest = rt.confirmedViewerSnapshot.states[c.state];
          const refreshed: HostConflictNotice = {
            ...c,
            originalOp: opToSubmit,
            conflict: {
              currentSeq:
                latest && "seq" in latest && typeof latest.seq === "number"
                  ? latest.seq
                  : c.conflict.currentSeq,
              currentValue: latest && "value" in latest ? latest.value : c.conflict.currentValue,
              updatedBy:
                latest && "updatedBy" in latest && typeof latest.updatedBy === "string"
                  ? latest.updatedBy
                  : c.conflict.updatedBy,
            },
          };
          const restored = [...remaining, refreshed];
          conflictNoticesRef.current = restored;
          setConflictNotices(restored);
        } else {
          setConflictNotices(remaining);
          const rejInfo = buildRuleRejectionInfo(res.rejection.code, res.rejection.state);
          setRuleRejection({
            kind: "rule",
            code: res.rejection.code,
            state: res.rejection.state,
            itemLabel: c.itemLabel,
            message: rejInfo.message,
            closedBy: rejInfo.closedBy,
            isPoll: rejInfo.isPoll,
          });
        }
      }
    },
    [getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost, buildRuleRejectionInfo],
  );

  const handleConflictDraftChange = useCallback((nodeId: string, nextValue: string) => {
    const list = conflictNoticesRef.current;
    if (!list.some((c) => c.anchorNodeId === nodeId)) return;
    const nextList = list.map((c) => {
      if (c.anchorNodeId !== nodeId) return c;
      const liveHandler = resolveLiveInputHandler(lastRenderedRootRef.current, nodeId, c.draftEventKey);
      const inert = liveHandler.mounted && !liveHandler.handlerId;
      return {
        ...c,
        draftValue: nextValue,
        ...(inert ? { draftUnaccepted: true } : {}),
      };
    });
    conflictNoticesRef.current = nextList;
    setConflictNotices(nextList);
  }, []);

  const handleConflictUseTheirs = useCallback(
    (targetState?: string) => {
      const list = conflictNoticesRef.current;
      const c = targetState ? list.find((item) => item.state === targetState) : list[0];
      if (!c) return;
      const remaining = list.filter((item) => item.state !== c.state);
      conflictNoticesRef.current = remaining;
      setConflictNotices(remaining);
      const rt = getLiveRuntime();
      if (!rt) return;
      applyRuntimeMutationFrame(rt, rt.clearStateFeedback(c.state));
    },
    [getLiveRuntime, applyRuntimeMutationFrame],
  );

  const handleUndoDelayedRemove = useCallback(
    (opId: string) => {
      const timer = delayedTimersRef.current.get(opId);
      if (timer !== undefined) {
        clearTimeout(timer);
        delayedTimersRef.current.delete(opId);
      }
      setDelayedRemoves((prev) => prev.filter((d) => d.opId !== opId));
      const rt = getLiveRuntime();
      if (!rt) return;
      applyRuntimeMutationFrame(rt, rt.undoDelayedRemove(opId));
    },
    [getLiveRuntime, applyRuntimeMutationFrame],
  );

  const handleConfirmStage = useCallback(() => {
    if (cbRef.current.effectiveReadOnly || !onlineRef.current) return;
    const pending = pendingStageConfirmRef.current;
    if (!pending) return;
    pendingStageConfirmRef.current = null;
    setPendingStageConfirm(null);
    const rt = getLiveRuntime();
    // Per review #5 & #14: verify the confirmation belongs to this live runtime AND is still valid.
    if (!rt || pending.runtime !== rt) return;
    if (!isStageConfirmStillValid(rt, pending)) {
      applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
      return;
    }
    const localOp = rt.getPendingOps().find((o) => o.opId === pending.opId);
    const meta: LocalOpMeta = {
      localOp: localOp ?? {
        ...pending.wireOp,
        enqueuedAt: Date.now(),
      },
      isIrreversibleStageTransition: true,
      delayedRemove: false,
    };
    dispatchWireOpToHost(rt, pending.wireOp, meta);
  }, [getLiveRuntime, applyRuntimeMutationFrame, dispatchWireOpToHost]);

  const handleCancelStage = useCallback(() => {
    const pending = pendingStageConfirmRef.current;
    if (!pending) return;
    pendingStageConfirmRef.current = null;
    setPendingStageConfirm(null);
    const rt = getLiveRuntime();
    if (!rt || pending.runtime !== rt) return;
    applyRuntimeMutationFrame(rt, rt.cancelPendingOp(pending.opId));
  }, [getLiveRuntime, applyRuntimeMutationFrame]);

  const isPreHydrationWarmCache = !effectiveFrame && !effectiveEvictedSnapshot && canUseWarmCache;

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // Intercept primary click AND middle-click (`auxclick` button === 1) so links cannot bypass `onOpenLink`.
      if (event.type === "auxclick" && event.button !== 1) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      if (href.startsWith("#")) {
        if (event.type === "auxclick") event.preventDefault();
        return;
      }
      event.preventDefault();
      // Per review #8: never open links from an unreconciled pre-hydration warm cache.
      if (!streaming && !effectiveReadOnly && !isPreHydrationWarmCache && isSafeHttpUrl(href)) {
        cbRef.current.onOpenLink?.(href);
      }
    },
    [streaming, effectiveReadOnly, isPreHydrationWarmCache],
  );

  // Per raft-design#1616: ALL host actions (conflicts, delayed removes, rejections, retries)
  // render strictly outside `[data-sprout-content]` in `[data-sprout-frame-footer]`. Inside the
  // card we pass only passive `conflictNodeIds` + `conflictDescribedBy` (neutral outline +
  // `aria-describedby` pointing to the out-of-box conflict explanation, never `aria-invalid`).
  const addressedConflicts = useMemo<readonly HostConflictNotice[]>(
    () =>
      effectiveConflictNotices.map((c, idx) =>
        c.descriptionId ? c : { ...c, descriptionId: `sp_cf_${hostIdBase}_${idx}` },
      ),
    [effectiveConflictNotices, hostIdBase],
  );
  const { conflictNodeIds, conflictDescribedBy, conflictFields } = useMemo(() => {
    if (addressedConflicts.length === 0) {
      return {
        conflictNodeIds: new Set<string>() as ReadonlySet<string>,
        conflictDescribedBy: undefined as Readonly<Record<string, string>> | undefined,
        conflictFields: undefined as Readonly<Record<string, ConflictFieldMeta>> | undefined,
      };
    }
    const ids = new Set<string>();
    const descMap: Record<string, string> = {};
    const fieldMap: Record<string, ConflictFieldMeta> = {};
    for (const c of addressedConflicts) {
      if (c.anchorNodeId) {
        ids.add(c.anchorNodeId);
        const prevDesc = descMap[c.anchorNodeId];
        const nextDesc = c.descriptionId
          ? prevDesc
            ? `${prevDesc} ${c.descriptionId}`
            : c.descriptionId
          : prevDesc;
        if (nextDesc) descMap[c.anchorNodeId] = nextDesc;
        fieldMap[c.anchorNodeId] = {
          describedBy: nextDesc,
          draft: c.draftValue ?? fieldMap[c.anchorNodeId]?.draft,
        };
      }
    }
    return {
      conflictNodeIds: ids as ReadonlySet<string>,
      conflictDescribedBy: Object.keys(descMap).length > 0 ? descMap : undefined,
      conflictFields: Object.keys(fieldMap).length > 0 ? fieldMap : undefined,
    };
  }, [addressedConflicts]);

  const effectiveDeclaration = effectiveDeclarationState ?? propDeclaration ?? null;
  const matchedLiveRuntime =
    !switchingCards &&
    runtimeRef.current &&
    runtimeBindingsRef.current.get(runtimeRef.current)?.identityKey === cardIdentityKey
      ? runtimeRef.current
      : null;
  const effectiveSnapshot = matchedLiveRuntime?.projectedSnapshot ?? safeSnapshotProp ?? null;
  const stageBadge = useMemo(() => {
    try {
      return deriveStageBadge(effectiveDeclaration, effectiveSnapshot);
    } catch {
      return null;
    }
  }, [effectiveDeclaration, effectiveSnapshot]);
  const transparency = useMemo(() => {
    try {
      return deriveHostTransparency(effectiveDeclaration, {
        locale,
        anonymityMode,
        authorName,
        agentName,
        sourceName,
        wakeLogs,
      });
    } catch {
      return EMPTY_TRANSPARENCY;
    }
  }, [effectiveDeclaration, locale, anonymityMode, authorName, agentName, sourceName, wakeLogs]);

  const overlaySourceName = sourceName ?? authorName ?? agentName;
  const primaryRejection =
    effectiveRuleRejection ??
    effectiveTransportFailures[effectiveTransportFailures.length - 1] ??
    null;

  const chromeProps: HostChromeRenderProps = {
    locale,
    readOnly: effectiveReadOnly,
    sourceName: overlaySourceName,
    sourceIcon,
    rejection: primaryRejection,
    ruleRejection: effectiveRuleRejection,
    transportFailures: effectiveTransportFailures,
    conflict: addressedConflicts[0] ?? null,
    conflicts: addressedConflicts,
    delayedRemoves: effectiveDelayedRemoves,
    pendingStageConfirm: effectivePendingStageConfirm,
    transparency,
    onRetryTransport: handleRetryTransport,
    onDismissRejection: handleDismissRejection,
    onConflictKeepMine: handleConflictKeepMine,
    onConflictUseTheirs: handleConflictUseTheirs,
    onUndoDelayedRemove: handleUndoDelayedRemove,
    onConfirmStage: handleConfirmStage,
    onCancelStage: handleCancelStage,
  };

  const hostChromeNode = renderHostChrome ? (
    renderHostChrome(chromeProps)
  ) : (
    <DefaultHostChrome {...chromeProps} />
  );

  const combinedFooter =
    hostChromeNode || footer ? (
      <>
        {hostChromeNode}
        {footer}
      </>
    ) : undefined;

  if (isUnknownCatalogVersion) {
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={fallbackText || computedFallbackRef.current || undefined}
          unknownCatalogVersion
          catalogMismatchKind={resolvedCatalogMismatch}
          onUpdateApp={onUpdateApp}
          locale={locale}
          label={label}
          stageBadge={stageBadge}
          theme={theme}
          maxHeight={maxHeight}
          reducedMotion={reducedMotion}
          footer={combinedFooter}
          className={className}
          style={style}
        />
      </div>
    );
  }

  if (!effectiveFrame && !effectiveEvictedSnapshot && !canUseWarmCache) {
    if (isSlowPausedView) {
      return (
        <div ref={containerRef}>
          <SproutFallbackView
            fallbackText={fallbackText || computedFallbackRef.current || undefined}
            slowPaused
            onRetrySlow={() => {
              setSlowKeyPaused(slowResetKey, false);
              slowPausedRef.current = false;
              setSlowResumeSeq((s) => s + 1);
              onSlowResume?.();
            }}
            locale={locale}
            label={label}
            stageBadge={stageBadge}
            theme={theme}
            maxHeight={maxHeight}
            reducedMotion={reducedMotion}
            footer={combinedFooter}
            className={className}
            style={style}
          />
        </div>
      );
    }
    const unavailableText =
      hydrationFailed || effectiveCompileFailed
        ? fallbackText ||
          computedFallbackRef.current ||
          (locale === "zh"
            ? "这张互动卡片暂时无法显示。"
            : "This interactive card can't be displayed right now.")
        : fallbackText;
    return (
      <div ref={containerRef}>
        <SproutFallbackView
          fallbackText={unavailableText}
          showSkeleton={(showColdSkeleton || streaming) && !hydrationFailed && !effectiveCompileFailed}
          locale={locale}
          label={label}
          stageBadge={stageBadge}
          theme={theme}
          maxHeight={maxHeight}
          reducedMotion={reducedMotion}
          footer={combinedFooter}
          className={className}
          style={style}
        />
      </div>
    );
  }

  // Per raft-design#1616 & #1618: host status messages (streaming, >1s pending saves naming
  // items in `<bdi>` chips, host errors) live strictly outside `[data-sprout-content]`.
  const statusNodes: ReactNode[] = [];
  if (effectiveHostNotice) {
    statusNodes.push(<span key="notice">{effectiveHostNotice}</span>);
  } else if (streaming) {
    statusNodes.push(<span key="stream">{locale === "zh" ? "生成预览中…" : "Streaming preview…"}</span>);
  }
  if (
    visiblePendingStates.size > 0 ||
    visiblePendingNodeIds.size > 0 ||
    visibleStagePendingNodeIds.size > 0
  ) {
    const pendingLabels: string[] = [];
    for (const stName of visiblePendingStates) {
      const clean = formatHostToken(stName, MAX_STAGE_NAME_CHARS, true);
      if (clean) pendingLabels.push(clean);
    }
    if (pendingLabels.length > 0) {
      const shown = pendingLabels.slice(0, 3);
      const extra = pendingLabels.length - shown.length;
      const chips: ReactNode[] = [];
      for (let idx = 0; idx < shown.length; idx++) {
        if (idx > 0) chips.push(locale === "zh" ? "、" : ", ");
        chips.push(
          <bdi key={`p_${idx}`} data-sprout-host-token="" style={HOST_TOKEN_CHIP_STYLE}>
            {shown[idx]}
          </bdi>,
        );
      }
      statusNodes.push(
        <span key="pending">
          {locale === "zh" ? (
            extra > 0 ? (
              <>
                {chips} 等 {pendingLabels.length} 项保存中…
              </>
            ) : (
              <>{chips} 保存中…</>
            )
          ) : extra > 0 ? (
            <>
              Saving {chips} (+{extra} more)…
            </>
          ) : (
            <>Saving {chips}…</>
          )}
        </span>,
      );
    } else {
      statusNodes.push(
        <span key="pending">{locale === "zh" ? "有改动正在保存…" : "Saving changes…"}</span>,
      );
    }
  }
  const statusNode: ReactNode =
    statusNodes.length === 0
      ? null
      : statusNodes.length === 1
        ? statusNodes[0]
        : statusNodes.map((n, i) => (
            <span key={i}>
              {i > 0 ? " · " : null}
              {n}
            </span>
          ));

  return (
    <div ref={containerRef} onClick={handleLinkClick} onAuxClick={handleLinkClick}>
      <SproutStaticView
        frame={effectiveFrame}
        snapshot={
          effectiveFrame
            ? null
            : (effectiveEvictedSnapshot ?? (canUseWarmCache ? initialSnapshot : null))
        }
        catalog={catalog}
        dispatch={dispatchEvent}
        readOnly={effectiveReadOnly || streaming || effectiveStrictFailAfterStream}
        offlineReadOnly={offlineReadOnly}
        linksHeld={streaming || isPreHydrationWarmCache}
        reducedMotion={reducedMotion}
        allowedImageOrigins={effectiveAllowedImageOrigins}
        sourceName={overlaySourceName}
        sourceIcon={sourceIcon}
        scopeSeed={messageId}
        pendingStates={visiblePendingStates}
        pendingNodeIds={visiblePendingNodeIds}
        activatingNodeIds={effectiveActivatingNodeIds}
        stagePendingNodeIds={visibleStagePendingNodeIds}
        conflictNodeIds={conflictNodeIds}
        conflictDescribedBy={conflictDescribedBy}
        conflictFields={conflictFields}
        onConflictDraftChange={handleConflictDraftChange}
        fallbackText={fallbackText || computedFallbackRef.current || undefined}
        onUpdateApp={onUpdateApp}
        locale={locale}
        label={label}
        stageBadge={stageBadge}
        status={statusNode}
        footer={combinedFooter}
        theme={theme}
        maxHeight={maxHeight}
        fadeIn={didFadeRef.current}
        errorResetKey={`${cardIdentityKey}:${effectiveFrame?.revision ?? 0}`}
        slowCardMs={slowCardMs}
        slowPaused={slowPaused}
        slowResetKey={slowResetKey}
        onSlowCard={(info) => {
          slowPausedRef.current = true;
          tickCancelRef.current?.();
          setSlowResumeSeq((s) => s + 1);
          onSlowCard?.(info);
        }}
        onSlowResume={() => {
          slowPausedRef.current = false;
          setSlowResumeSeq((s) => s + 1);
          onSlowResume?.();
        }}
        className={className}
        style={style}
      />
    </div>
  );
});
