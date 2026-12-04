import { createContext, useContext } from "react";

export interface SproutSurfaceContextValue {
  readOnly: boolean;
  linkProps(href: string, target?: string): Record<string, unknown>;
}

export interface SproutViewContextValue extends SproutSurfaceContextValue {
  readonly offlineReadOnly: boolean;
  readonly reducedMotion: boolean;
  readonly pendingStates: ReadonlySet<string>;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly stagePendingNodeIds: ReadonlySet<string>;
  readonly lockedStates: ReadonlySet<string>;
}

export interface SproutNodeContextValue {
  readonly nodeId: string;
  readonly pending: boolean;
  readonly stagePending: boolean;
}

const DEFAULT_NODE_STATE: SproutNodeContextValue = {
  nodeId: "",
  pending: false,
  stagePending: false,
};

export const SproutSurfaceContext = createContext<SproutSurfaceContextValue | null>(null);
export const SproutViewContext = createContext<SproutViewContextValue | null>(null);
export const SproutNodeContext = createContext<SproutNodeContextValue>(DEFAULT_NODE_STATE);

export function useSproutView(): SproutViewContextValue | null {
  return useContext(SproutViewContext);
}

export function useSproutNodeState(): SproutNodeContextValue {
  return useContext(SproutNodeContext);
}

/**
 * Returns the nearest Sprout surface context (supports both V2 `<SproutView>` / `<SproutStaticView>`
 * and legacy V1 `<Sprout>` / `<SproutTree>`).
 */
export function useSproutSurface(): SproutSurfaceContextValue | null {
  const v2 = useContext(SproutViewContext);
  const v1 = useContext(SproutSurfaceContext);
  return v2 ?? v1;
}
