/**
 * Pure snapshot, warm-cache validation, SVG scope prefix, and stage-lock helpers for `<SproutView>`.
 */
import { validateVNodeTree } from "@sprout-build/protocol/vnode";
import type {
  VNode as ProtocolVNode,
  SproutDeclaration,
  StaticTreeSnapshot,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout-build/protocol";
import type { SproutRuntime } from "@sprout-build/core";
import {
  SPV2_PREFIX_CAPTURE_RE,
  SPV2_PREFIX_GLOBAL_RE,
  isPlainRecord,
  readOwnData,
  safeIsArray,
} from "../constants.js";
import type { SproutTheme } from "../SproutFrame.js";
import type { HostPendingStageConfirm, SproutComponentRegistry } from "../staticTypes.js";

export function normalizeScopePrefixesJson(root: readonly ProtocolVNode[]): string {
  return JSON.stringify(root).replace(SPV2_PREFIX_GLOBAL_RE, "spv2__");
}

export function detectSnapshotScopePrefix(
  nodeOrList: ProtocolVNode | readonly ProtocolVNode[] | null | undefined,
): string | undefined {
  if (!nodeOrList) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (isPlainRecord(n.props)) {
        for (const key of [
          "id",
          "name",
          "htmlFor",
          "href",
          "fill",
          "stroke",
          "clipPath",
          "mask",
          "filter",
        ] as const) {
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
