/**
 * Catalogs as a host puts them together, and the capability manifest made from one.
 * A catalog comes from the trusted host only; nothing here reads a frame.
 */
import { eventTextLimit } from "./eventArgs";
import { LIMITS, PORTABLE_STYLE_RULES, PORTABLE_SVG_RULES, PORTABLE_UNITS, PRIMITIVES_VERSION, PRIMITIVES_VERSIONS, PROTOCOL, RESERVED_KEYS, WEB_OPEN_EVENTS, portableDefaults, portablePrimitives } from "@genui/protocol";
import type { Catalog, ComponentSpec, OpenPolicy, Profile } from "@genui/protocol";

/** `code` "UNSUPPORTED_CAPABILITY": what was asked for is known not to exist here (a primitives version). */
export class CatalogError extends Error {
  readonly code: "INVALID_CATALOG" | "UNSUPPORTED_CAPABILITY";
  constructor(message: string, code: "INVALID_CATALOG" | "UNSUPPORTED_CAPABILITY" = "INVALID_CATALOG") {
    super(message);
    this.name = "CatalogError";
    this.code = code;
  }
}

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
  /** portable/1 only: the version of the primitive schema this surface draws (the one
   *  the host chose for it) and its primitives. */
  primitivesVersion: string | null;
  /** portable/1 only: every primitives version this implementation can validate. A host
   *  advertises the ones its renderer draws too; a peer picks one both ends list. */
  primitivesVersions: readonly string[] | null;
  primitives: Record<string, ComponentSpec>;
  /** portable/1 only: the defaults, units and rules of portable-primitives/1 (the same for every host). */
  portable: { defaults: NonNullable<ReturnType<typeof portableDefaults>>; units: typeof PORTABLE_UNITS; styleRules: typeof PORTABLE_STYLE_RULES; svgRules: typeof PORTABLE_SVG_RULES } | null;
  /** What this host uses where the contract says "the host's": the default font, font
   *  size and line height (in the text unit), and its catch-up bound for a resumed clock.
   *  null when the host did not say (a manifest must not claim what it does not know). */
  hostDefaults: HostDefaults | null;
  /** The catalog's components: props, events, children, placement (`svg`). */
  components: Record<string, ComponentSpec>;
  /** Component -> the most code points the text of its input / string events may carry,
   *  for the components whose limit is their controlled prop's and not the protocol's
   *  MAX_EVENT_STRING_CHARS (generated from the prop schema: ComponentSpec.controlledProps). */
  eventTextLimits: Record<string, number>;
  /** web-open/1 only: the events an element may have. */
  openEvents: readonly string[] | null;
  limits: typeof LIMITS;
}

export interface HostDefaults {
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  /** 0..1000: how far the guest's clock may jump when a surface is shown again (default 0). */
  maxCatchUpMs?: number;
}

/** The manifest is generated from the catalog; it is never written by hand next to it. */
export function capabilityManifest(catalog: Catalog, profile: Profile, hostDefaults: HostDefaults | null = null, primitivesVersion: string = PRIMITIVES_VERSION): CapabilityManifest {
  const portable = profile === "portable/1";
  const primitives = portable ? portablePrimitives(primitivesVersion) : null;
  const defaults = portable ? portableDefaults(primitivesVersion) : null;
  if (portable && (primitives === null || defaults === null)) throw new CatalogError(`the primitives version "${primitivesVersion.slice(0, 60)}" is not known here (known: ${PRIMITIVES_VERSIONS.join(", ")})`, "UNSUPPORTED_CAPABILITY");
  return {
    protocol: PROTOCOL,
    catalogId: catalog.id ?? null,
    catalogVersion: catalog.version ?? null,
    profile,
    primitivesVersion: portable ? primitivesVersion : null,
    primitivesVersions: portable ? PRIMITIVES_VERSIONS : null,
    primitives: primitives ?? {},
    portable: defaults ? { defaults, units: PORTABLE_UNITS, styleRules: PORTABLE_STYLE_RULES, svgRules: PORTABLE_SVG_RULES } : null,
    hostDefaults,
    components: catalog.components,
    eventTextLimits: Object.fromEntries(Object.keys(catalog.components).filter((name) => (catalog.components[name]!.controlledProps ?? []).some((prop) => catalog.components[name]!.props[prop]?.kind === "string")).map((name) => [name, eventTextLimit(catalog, "c", name)])),
    openEvents: portable ? null : (catalog.open?.events ?? WEB_OPEN_EVENTS),
    limits: LIMITS,
  };
}
