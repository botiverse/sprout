import { createContext, useContext } from "react";

export interface SproutSurfaceContextValue {
  readOnly: boolean;
  linkProps(href: string, target?: string): Record<string, unknown>;
}

export const SproutSurfaceContext = createContext<SproutSurfaceContextValue | null>(null);

export function useSproutSurface(): SproutSurfaceContextValue | null {
  return useContext(SproutSurfaceContext);
}
