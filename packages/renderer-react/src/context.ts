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
  /**
   * Explicit read-only surface (no interactive controls, no guest/host event dispatch,
   * no navigable links). Catalog components check this to stay visually readable while
   * refusing all user mutations.
   */
  readOnly?: boolean;
  /** Hand a link to the host. The host shows the real target and decides; nothing navigates here. */
  openLink(url: string): void;
  /**
   * true while the surface is a preview without a source revision: no link may open, and
   * an anchor must not carry an address the browser could follow by itself. A component
   * that draws its own anchor spreads `linkProps(href)` on it and need not look at this.
   */
  linksHeld: boolean;
  /**
   * The attributes of an anchor this component draws for `href`: spread them on the
   * `<a>`. Live: `href`, `target` (default "_blank") and `rel`. In a preview: no `href`
   * and no `target` at all (nothing to follow, nothing to strip), the surface's mark
   * `data-sprout-link-held`, and a `ref` that tells the surface which address the
   * element stands for (kept in the surface's memory, so that a click can say what was
   * not opened). A click goes through the surface's gate either way.
   */
  linkProps(href: string | undefined, target?: string): SproutLinkProps;
}

/** What `linkProps` returns: spread on an `<a>`. */
export interface SproutLinkProps {
  href?: string;
  target?: string;
  rel?: string;
  "data-sprout-link-held"?: "";
  ref(element: Element | null): void;
}

export const SurfaceContext = createContext<SproutSurfaceContext | null>(null);

/** Inside a catalog component: the surface it is drawn in (null outside a SproutSurface). */
export function useSproutSurface(): SproutSurfaceContext | null {
  return useContext(SurfaceContext);
}
