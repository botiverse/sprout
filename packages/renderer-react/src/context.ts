/**
 * What a catalog's component implementation may ask of the surface it is drawn in. A
 * renderer map is trusted host code; this is its way to the host adapters without
 * importing the host.
 */
import { createContext, useContext } from "react";
import type { Profile } from "@genui/protocol";

export interface SproutSurfaceContext {
  surfaceId: string;
  profile: Profile;
  /** The prefix of the ids of this block (for a component that makes ids of its own). */
  idPrefix: string;
  /** Hand a link to the host. The host shows the real target and decides; nothing navigates here. */
  openLink(url: string): void;
}

export const SurfaceContext = createContext<SproutSurfaceContext | null>(null);

/** Inside a catalog component: the surface it is drawn in (null outside a SproutSurface). */
export function useSproutSurface(): SproutSurfaceContext | null {
  return useContext(SurfaceContext);
}
