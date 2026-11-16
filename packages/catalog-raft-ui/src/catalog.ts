/**
 * The raft-ui catalog, as data: every component name agent code may render, with a
 * schema for each prop, its events and whether it takes children. Ported from the
 * prototype's registry.tsx (REGISTRY) and svgRegistry.tsx; a handler prop there
 * (`onClick: fn`) is the event `click` here. No React and no raft-ui in this file: it
 * is what the validator, the agent guide, a capability manifest and another platform's
 * renderer read. The implementations are in components.tsx.
 *
 * Lower-case entries are SVG elements. In the "portable/1" profile ten tags are the
 * protocol's portable primitives (svg, g, path, circle, rect, text, linearGradient,
 * stop, and div / span): the protocol's schema is theirs and a catalog does not replace
 * it. This catalog adds the rest of the prototype's strict SVG set (ellipse, line,
 * polyline, polygon, tspan, defs, radialGradient, clipPath, mask, title) as catalog
 * components (kind "c", only inside <svg>): drawn by this catalog's web renderer, not
 * claimed to be portable. In "web-open/1" every lower-case tag is the element itself
 * and these entries are not consulted.
 */
import type { Catalog, ComponentSpec, PropSchema } from "@genui/protocol";

export const RAFT_UI_CATALOG_ID = "raft-ui";
/** The raft-ui release the implementations are written against, and this catalog's own revision of it. */
export const RAFT_UI_VERSION = "0.102.2";
export const RAFT_UI_CATALOG_VERSION = `${RAFT_UI_VERSION}+2`;
/** The most Unicode code points an Input's value may have, as a prop and in its change
 *  event (one number: the event's limit is generated from the prop's, ruling 4). */
export const INPUT_VALUE_MAX = 4000;

const en = (...values: string[]): PropSchema => ({ kind: "enum", values });
const str = (max = 500): PropSchema => ({ kind: "string", max });
const num = (min: number, max: number): PropSchema => ({ kind: "number", min, max });
const bool: PropSchema = { kind: "boolean" };
const url: PropSchema = { kind: "url" };
const length: PropSchema = { kind: "length" };
const paint: PropSchema = { kind: "paint" };
const pattern = (chars: RegExp, max: number): PropSchema => ({ kind: "pattern", chars: chars.source, max });
const id: PropSchema = { kind: "id" };
const idRef: PropSchema = { kind: "idRef" };

export const GAPS = ["none", "xs", "sm", "md", "lg"] as const;
export const ALIGN = ["start", "center", "end", "stretch"] as const;
export const JUSTIFY = ["start", "center", "end", "between"] as const;
// Motion without `style`: opacity, a transform the validator parsed and wrote out again,
// and a size in px within a cap.
export const MAX_BOX_WIDTH = 1200;
export const MAX_BOX_HEIGHT = 1600;
const MOTION_PROPS: Record<string, PropSchema> = { opacity: num(0, 1), transform: { kind: "transform", target: "css" } };
const SIZE_PROPS: Record<string, PropSchema> = { width: num(0, MAX_BOX_WIDTH), height: num(0, MAX_BOX_HEIGHT), minHeight: num(0, MAX_BOX_HEIGHT) };
export const BUTTON_VARIANTS = ["default", "primary", "accent", "outline", "ghost", "muted", "success", "warning", "danger", "information", "danger-secondary", "danger-outline"] as const;
export const BUTTON_SIZES = ["xs", "sm", "md", "lg", "xl"] as const;
export const BADGE_VARIANTS = ["default", "primary", "information", "muted", "accent", "success", "warning", "danger"] as const;
export const BADGE_APPEARANCE = ["solid", "soft", "outline"] as const;
export const INPUT_TYPES = ["text", "email", "number", "password", "search", "tel", "url"] as const;
export const TABS_VARIANTS = ["default", "underline"] as const;
export const PROGRESS_VARIANTS = ["primary", "information", "accent", "success", "warning", "danger"] as const;
export const PROGRESS_SIZES = ["sm", "md", "lg"] as const;
export const CELL_ALIGN = ["left", "right"] as const;
export const AVATAR_SIZES = ["xs", "sm", "md", "lg"] as const;
export const AVATAR_TYPES = ["human", "agent", "server"] as const;
export const SEPARATOR_ORIENTATION = ["horizontal", "vertical"] as const;
export const LINK_VARIANTS = ["muted", "strong"] as const;
const CLICK = ["click"] as const;

/** The 32 components (registry.tsx REGISTRY, in its order). */
export const RAFT_UI_COMPONENTS: Record<string, ComponentSpec> = {
  Stack: { props: { gap: en(...GAPS), align: en(...ALIGN), ...MOTION_PROPS, ...SIZE_PROPS } },
  Row: { props: { gap: en(...GAPS), align: en(...ALIGN), justify: en(...JUSTIFY), wrap: bool, ...MOTION_PROPS, ...SIZE_PROPS } },
  Grid: { props: { columns: num(1, 4), gap: en(...GAPS), ...MOTION_PROPS } },
  Box: { props: { clip: bool, ...MOTION_PROPS, ...SIZE_PROPS } },
  Text: { props: { size: en("small", "body", "title"), tone: en("default", "muted", "danger", "success"), weight: en("regular", "bold") } },
  Heading: { props: { level: num(1, 3) } },
  Divider: { props: {}, children: false },

  Button: { props: { variant: en(...BUTTON_VARIANTS), size: en(...BUTTON_SIZES), disabled: bool }, events: CLICK },
  Badge: { props: { variant: en(...BADGE_VARIANTS), appearance: en(...BADGE_APPEARANCE) } },
  Card: { props: {} },
  CardHeader: { props: {} },
  CardTitle: { props: {} },
  CardDescription: { props: {} },
  CardContent: { props: {} },
  CardFooter: { props: {} },
  // controlledProps: the control's own value. A value that does not fit refuses the
  // frame; the change event's text has the same limit (protocol, ComponentSpec.controlledProps).
  // Each may be left out: Input is then an uncontrolled field, Checkbox / Switch are off,
  // Tabs shows `defaultValue`.
  Input: { props: { label: str(120), value: str(INPUT_VALUE_MAX), placeholder: str(200), type: en(...INPUT_TYPES), disabled: bool }, controlledProps: ["value"], events: ["change"], children: false },
  Checkbox: { props: { label: str(200), checked: bool, disabled: bool }, controlledProps: ["checked"], events: ["checkedChange"], children: false },
  Switch: { props: { label: str(200), checked: bool, disabled: bool }, controlledProps: ["checked"], events: ["checkedChange"], children: false },
  Tabs: { props: { value: str(80), defaultValue: str(80) }, controlledProps: ["value"], events: ["valueChange"] },
  TabsList: { props: { variant: en(...TABS_VARIANTS) } },
  TabsTab: { props: { value: str(80), disabled: bool } },
  TabsPanel: { props: { value: str(80) } },
  Progress: { props: { value: num(0, 1e9), max: num(1, 1e9), label: str(120), showValue: bool, variant: en(...PROGRESS_VARIANTS), size: en(...PROGRESS_SIZES) }, children: false },
  Table: { props: {} },
  TableHeader: { props: {} },
  TableBody: { props: {} },
  TableRow: { props: {} },
  TableHead: { props: { align: en(...CELL_ALIGN) } },
  TableCell: { props: { align: en(...CELL_ALIGN) } },
  Avatar: { props: { name: str(80), size: en(...AVATAR_SIZES), type: en(...AVATAR_TYPES) }, children: false },
  Separator: { props: { orientation: en(...SEPARATOR_ORIENTATION) }, children: false },
  Link: { props: { href: url, variant: en(...LINK_VARIANTS) }, events: CLICK },
};

// ---- SVG beyond the portable primitives (svgRegistry.tsx) ------------------------------
export const MAX_SVG_TEXT = 4000;
/** Point lists: numbers and separators. */
const NUMBER_LIST = /^[\d\s,.\-+eE%]*$/;
const FONT_WEIGHT = /^(?:normal|bold|bolder|lighter|[1-9]00)$/;
const svgTransform: PropSchema = { kind: "transform", target: "svg" };
const unit = num(0, 1);
/** Paint, stroke and placement attributes every drawn element takes. */
const PRESENTATION: Record<string, PropSchema> = {
  fill: paint,
  stroke: paint,
  strokeWidth: length,
  strokeLinecap: en("butt", "round", "square"),
  strokeLinejoin: en("miter", "round", "bevel"),
  strokeDasharray: pattern(NUMBER_LIST, 200),
  strokeDashoffset: length,
  opacity: unit,
  fillOpacity: unit,
  strokeOpacity: unit,
  fillRule: en("nonzero", "evenodd"),
  clipRule: en("nonzero", "evenodd"),
  transform: svgTransform,
  id,
  clipPath: idRef,
  mask: idRef,
};
const TEXT: Record<string, PropSchema> = {
  x: length,
  y: length,
  fontSize: length,
  fontWeight: pattern(FONT_WEIGHT, 10),
  textAnchor: en("start", "middle", "end"),
  dominantBaseline: en("auto", "middle", "central", "hanging", "alphabetic", "ideographic", "mathematical", "text-before-edge", "text-after-edge"),
};
const GRADIENT: Record<string, PropSchema> = { id, gradientUnits: en("userSpaceOnUse", "objectBoundingBox"), gradientTransform: svgTransform };
/** A shape: its geometry, the presentation attributes, and a click. */
const shape = (props: Record<string, PropSchema>): ComponentSpec => ({ props: { ...props, ...PRESENTATION }, events: CLICK, svg: "child" });
const child = (props: Record<string, PropSchema>): ComponentSpec => ({ props, svg: "child" });

/** The prototype's strict SVG set minus the protocol's portable primitives. */
export const RAFT_UI_SVG_EXTRAS: Record<string, ComponentSpec> = {
  ellipse: shape({ cx: length, cy: length, rx: length, ry: length }),
  line: shape({ x1: length, y1: length, x2: length, y2: length }),
  polyline: shape({ points: pattern(NUMBER_LIST, MAX_SVG_TEXT) }),
  polygon: shape({ points: pattern(NUMBER_LIST, MAX_SVG_TEXT) }),
  tspan: child({ ...TEXT, fill: paint, stroke: paint, opacity: unit }),
  defs: child({}),
  radialGradient: child({ cx: length, cy: length, r: length, ...GRADIENT }),
  clipPath: child({ id }),
  mask: child({ id, x: length, y: length, width: length, height: length }),
  title: child({}),
};

/**
 * The catalog. It carries no open policy: a surface with profile "web-open/1" gets the
 * validator's default floor (WEB_OPEN_POLICY); a host that wants another floor makes a
 * catalog with `open` of its own.
 */
export const RAFT_UI_CATALOG: Catalog = {
  id: RAFT_UI_CATALOG_ID,
  version: RAFT_UI_CATALOG_VERSION,
  components: { ...RAFT_UI_COMPONENTS, ...RAFT_UI_SVG_EXTRAS },
};
