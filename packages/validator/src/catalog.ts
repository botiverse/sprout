/**
 * Catalogs as a host puts them together, and the capability manifest made from one.
 * A catalog comes from the trusted host only; nothing here reads a frame.
 */
import { LIMITS, PORTABLE_PRIMITIVES, PRIMITIVES_VERSION, PROTOCOL, RESERVED_KEYS, WEB_OPEN_EVENTS } from "@genui/protocol";
import type { Catalog, ComponentSpec, OpenPolicy, Profile } from "@genui/protocol";

export class CatalogError extends Error {}

/**
 * One catalog out of several, under a new identity. A name two of them register is an
 * error, never the later one winning: the host gives one of them another name. Names
 * that start with "$" are the host's own and cannot be registered.
 */
export function mergeCatalogs(identity: { id: string; version: string }, ...catalogs: Catalog[]): Catalog {
  const components: Record<string, ComponentSpec> = {};
  let open: OpenPolicy | undefined;
  for (const catalog of catalogs) {
    for (const name of Object.keys(catalog.components)) {
      if (name.startsWith("$") || RESERVED_KEYS.includes(name)) throw new CatalogError(`"${name}" is a reserved name and cannot be registered`);
      if (Object.hasOwn(components, name)) throw new CatalogError(`"${name}" is registered by two catalogs${catalog.id ? ` (the second is ${catalog.id})` : ""}: give one of them another name`);
      components[name] = catalog.components[name]!;
    }
    if (catalog.open) {
      if (open) throw new CatalogError("Two catalogs carry an open policy");
      open = catalog.open;
    }
  }
  return open ? { id: identity.id, version: identity.version, components, open } : { id: identity.id, version: identity.version, components };
}

/** What a surface with this catalog and profile can draw and how it is bounded, as data. */
export interface CapabilityManifest {
  protocol: typeof PROTOCOL;
  catalogId: string | null;
  catalogVersion: string | null;
  profile: Profile;
  /** portable/1 only: the version of the primitive schema and the primitives. */
  primitivesVersion: string | null;
  primitives: Record<string, ComponentSpec>;
  /** The catalog's components: props, events, children, placement (`svg`). */
  components: Record<string, ComponentSpec>;
  /** web-open/1 only: the events an element may have. */
  openEvents: readonly string[] | null;
  limits: typeof LIMITS;
}

/** The manifest is generated from the catalog; it is never written by hand next to it. */
export function capabilityManifest(catalog: Catalog, profile: Profile): CapabilityManifest {
  const portable = profile === "portable/1";
  return {
    protocol: PROTOCOL,
    catalogId: catalog.id ?? null,
    catalogVersion: catalog.version ?? null,
    profile,
    primitivesVersion: portable ? PRIMITIVES_VERSION : null,
    primitives: portable ? PORTABLE_PRIMITIVES : {},
    components: catalog.components,
    openEvents: portable ? null : (catalog.open?.events ?? WEB_OPEN_EVENTS),
    limits: LIMITS,
  };
}
