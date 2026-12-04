/**
 * Zero-QuickJS type contracts for `@sprout/react/static` and `@sprout/react/view`.
 */
import type { ComponentType } from "react";
import type {
  OpConflictDetail,
  SharedOpRequest,
  SproutOpRejectCode,
  VNodeCatalogPolicy,
  ViewerSnapshot,
} from "@sprout/protocol";

export type SproutLocale = "en" | "zh";

// oxlint-disable-next-line typescript/no-explicit-any -- Catalog components accept schema-validated props + rendered slots.
export type V2ComponentMap = Readonly<Record<string, ComponentType<any>>>;

export interface SproutCatalog {
  readonly version: string;
  readonly policy: VNodeCatalogPolicy;
  readonly components: V2ComponentMap;
  readonly componentNames: readonly string[];
}

export type V2EventDispatcher = (
  handlerId: string,
  args: readonly unknown[],
  sourceNodeId: string,
) => boolean | void;

export interface StaticEventFields {
  type?: string;
  value?: string;
  checked?: boolean;
  key?: string;
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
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

export type HostRejectionNotice =
  | {
      readonly kind: "rule";
      readonly code: SproutOpRejectCode;
      readonly state: string;
      readonly message: string;
    }
  | {
      readonly kind: "transport";
      readonly state: string;
      readonly message: string;
      readonly retryOp: SharedOpRequest;
      readonly sourceNodeId?: string;
    };

export interface HostConflictNotice {
  readonly state: string;
  readonly conflict: OpConflictDetail;
  readonly originalOp: SharedOpRequest;
  readonly sourceNodeId?: string;
}

export interface HostDelayedRemoveItem {
  readonly opId: string;
  readonly state: string;
  readonly itemId: string;
  readonly enqueuedAt: number;
  readonly expiresAt: number;
}

export interface HostPendingStageConfirm {
  readonly opId: string;
  readonly state: string;
  readonly targetStage: string;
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
  readonly rejection: HostRejectionNotice | null;
  readonly conflict: HostConflictNotice | null;
  readonly delayedRemoves: readonly HostDelayedRemoveItem[];
  readonly pendingStageConfirm: HostPendingStageConfirm | null;
  readonly transparency: HostTransparencyInfo;
  readonly onRetryTransport: () => void;
  readonly onDismissRejection: () => void;
  readonly onConflictKeepMine: () => void;
  readonly onConflictUseTheirs: () => void;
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
