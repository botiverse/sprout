/**
 * Zero-QuickJS type contracts for `@sprout-build/react/static` and `@sprout-build/react/view`.
 */
import type { ComponentType, ReactNode } from "react";
import type {
  ComponentRegistryPolicy,
  OpConflictDetail,
  SharedOpRequest,
  SproutOpRejectCode,
  ViewerSnapshot,
} from "@sprout-build/protocol";

export type SproutLocale = "en" | "zh";

// oxlint-disable-next-line typescript/no-explicit-any -- Host components accept boundary-sanitized props + rendered slots.
export type V2ComponentMap = Readonly<Record<string, ComponentType<any>>>;

export interface RegistryComponentMetadata {
  readonly signature?: string;
  readonly description?: string;
  readonly slots?: readonly string[];
}

export interface SproutComponentRegistry {
  readonly rules: ComponentRegistryPolicy;
  readonly components: V2ComponentMap;
  readonly componentNames: readonly string[];
  readonly metadata?: Readonly<Record<string, RegistryComponentMetadata>>;
  formatSignatures?(): string;
}

export const EMPTY_COMPONENT_REGISTRY: SproutComponentRegistry = Object.freeze({
  rules: Object.freeze({}),
  components: Object.freeze({}),
  componentNames: Object.freeze([]),
});

export type V2EventDispatcher = (
  handlerId: string,
  args: readonly unknown[],
  sourceNodeId: string,
  rawArgs?: readonly unknown[],
) => boolean | "queued" | void;

export interface StaticEventFields {
  type?: string;
  value?: string;
  selectedValues?: readonly string[];
  checked?: boolean;
  key?: string;
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  isTrusted?: boolean;
  button?: number;
  clientX?: number;
  clientY?: number;
}

export interface StaticEventArgument {
  $event: StaticEventFields;
}

export interface HostStageHeaderBadge {
  readonly label: string;
  readonly tone: "neutral" | "success";
}

export interface HostRuleRejectionNotice {
  readonly kind: "rule";
  readonly code: SproutOpRejectCode;
  readonly state: string;
  /** Author-declared item/field label for out-of-box host row attribution (rendered in a `<bdi>` chip). */
  readonly itemLabel?: string;
  readonly message: string;
  /** Optional stage-locker name for `stage_locked` rejections (rendered in a `<bdi>` chip). */
  readonly closedBy?: string | null;
  readonly isPoll?: boolean;
}

export interface HostTransportFailureNotice {
  readonly kind: "transport";
  readonly state: string;
  /** Author-declared item/field label for out-of-box host row attribution (rendered in a `<bdi>` chip). */
  readonly itemLabel?: string;
  readonly message: string;
  readonly retryOp: SharedOpRequest;
  readonly sourceNodeId?: string;
  readonly bindsInput?: boolean;
  readonly draftText?: string;
  readonly draftKind?: "string" | "number";
  readonly draftHandlerId?: string;
  readonly draftEventKey?: string;
  readonly draftArgsKind?: "string" | "event" | "value-obj";
  readonly fromInputMismatch?: boolean;
}

export type HostRejectionNotice = HostRuleRejectionNotice | HostTransportFailureNotice;

export interface ConflictFieldMeta {
  readonly describedBy?: string;
  readonly draft?: string;
}

export interface HostConflictNotice {
  readonly state: string;
  /** Author-declared item/field label for out-of-box host row attribution (rendered in a `<bdi>` chip). */
  readonly itemLabel?: string;
  /** Stable host DOM ID on the out-of-box conflict explanation text for `aria-describedby`. */
  readonly descriptionId?: string;
  /** User's live draft value retained in the conflicting input so it never rolls back on conflict. */
  readonly draftValue?: string;
  /** Value coercion kind when user edits the conflicting input. */
  readonly draftKind?: "string" | "number";
  /** True when the card's input handler refused/emitted no op for the user's current draft (`raft-design` r4). */
  readonly draftUnaccepted?: boolean;
  /** Original input handler metadata used to re-run the card's handler on `"Use mine"`. */
  readonly draftHandlerId?: string;
  readonly draftEventKey?: string;
  readonly draftArgsKind?: "string" | "event" | "value-obj";
  readonly conflict: OpConflictDetail;
  readonly originalOp: SharedOpRequest;
  readonly sourceNodeId?: string;
  /** VNode ID of the conflicting input/textarea (used strictly for passive in-card conflict marking). */
  readonly anchorNodeId?: string;
}

export interface HostDelayedRemoveItem {
  readonly opId: string;
  readonly state: string;
  readonly itemId: string;
  /** Author-declared item label for out-of-box host row attribution (sanitized & quoted at render). */
  readonly itemLabel?: string;
  readonly enqueuedAt: number;
  readonly expiresAt: number;
  readonly anchorParentId?: string;
  readonly anchorPrevSiblingId?: string | null;
  readonly anchorNextSiblingId?: string | null;
  readonly anchorIndex?: number;
}

export interface HostPendingStageConfirm {
  readonly opId: string;
  readonly state: string;
  readonly targetStage: string;
  /** Host-generated confirmation title (`进入「{stage}」？` / `Move to "{stage}"?`), never card-controlled. */
  readonly title?: string;
  /** Sanitized action verb/label from the triggering control (or host fallback when empty, >20 chars, or colliding with host words). */
  readonly actionLabel: string;
  /** Plain-language human consequence sentence (never raw schema state keys). */
  readonly consequence: string;
  readonly wireOp: SharedOpRequest;
  readonly locksStates: readonly string[];
}

export interface HostWakeLogEntry {
  readonly agentName: string;
  readonly time: string;
}

export interface HostTransparencyInfo {
  readonly visibilityLines: readonly string[];
  readonly anonymityLine: string | null;
  readonly wakeLines: readonly string[];
  readonly wakeLogs: readonly HostWakeLogEntry[];
}

export interface HostChromeRenderProps {
  readonly locale: SproutLocale;
  /** True when the card is offline (>5s) or read-only; disables write actions (Confirm / Retry / Use mine). */
  readonly readOnly?: boolean;
  /** Host-owned card sender/app name displayed in modal confirmation `sourceFooter`. */
  readonly sourceName?: string;
  /** Optional host-owned app icon displayed in modal confirmation `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
  /** Rule rejection notice (or latest transport failure for single-slot consumers). */
  readonly rejection: HostRejectionNotice | null;
  /** Explicit rule rejection notice (separate from `transportFailures` so both can coexist). */
  readonly ruleRejection?: HostRuleRejectionNotice | null;
  /** All pending transport failures that can each be retried independently by `opId`. */
  readonly transportFailures?: readonly HostTransportFailureNotice[];
  /** First unanchored conflict (single-slot fallback). */
  readonly conflict: HostConflictNotice | null;
  /** All unanchored conflicts when inputs are unmounted or inside an isolated iframe. */
  readonly conflicts?: readonly HostConflictNotice[];
  /** Populated only for delayed removes whose list parent is no longer present in the tree. */
  readonly delayedRemoves: readonly HostDelayedRemoveItem[];
  readonly pendingStageConfirm: HostPendingStageConfirm | null;
  readonly transparency: HostTransparencyInfo;
  readonly onRetryTransport: (opId?: string) => void;
  readonly onDismissRejection: (opId?: string) => void;
  readonly onConflictKeepMine: (state?: string) => void;
  readonly onConflictUseTheirs: (state?: string) => void;
  readonly onUndoDelayedRemove: (opId: string) => void;
  readonly onConfirmStage: () => void;
  readonly onCancelStage: () => void;
}

export type SharedOpAck =
  | {
      readonly ok: true;
      readonly snapshot?: ViewerSnapshot;
    }
  | {
      readonly ok: false;
      readonly kind: "rule";
      readonly code: SproutOpRejectCode;
      readonly message?: string;
      readonly conflict?: OpConflictDetail;
    }
  | {
      readonly ok: false;
      readonly kind: "transport";
      readonly message?: string;
    };
