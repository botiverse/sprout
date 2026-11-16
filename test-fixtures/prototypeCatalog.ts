/**
 * The prototype's registry (registry.tsx REGISTRY and svgRegistry.tsx SVG_REGISTRY at
 * slock 64956a559d) as catalog data: the names, prop schemas, events and children rules,
 * without the React wrappers. A handler prop of the prototype (`onClick: fn`) is the
 * event `click` here. For tests only; the real catalog is a later step.
 *
 * No imports, so that every package can include this file.
 */
type Prop =
  | { kind: "enum"; values: readonly string[] }
  | { kind: "string"; max: number }
  | { kind: "number"; min: number; max: number }
  | { kind: "boolean" | "url" | "length" | "paint" | "id" | "idRef" }
  | { kind: "pattern"; chars: string; max: number }
  | { kind: "transform"; target: "css" | "svg" };
interface Entry {
  controlledProps?: readonly string[];
  props: Record<string, Prop>;
  events?: readonly string[];
  children?: boolean;
  svg?: "root" | "child";
}

const en = (...values: string[]): Prop => ({ kind: "enum", values });
const str = (max = 500): Prop => ({ kind: "string", max });
const num = (min: number, max: number): Prop => ({ kind: "number", min, max });
const bool: Prop = { kind: "boolean" };
const url: Prop = { kind: "url" };
const length: Prop = { kind: "length" };
const paint: Prop = { kind: "paint" };
const pattern = (chars: RegExp, max: number): Prop => ({ kind: "pattern", chars: chars.source, max });
const id: Prop = { kind: "id" };
const idRef: Prop = { kind: "idRef" };

const GAPS = ["none", "xs", "sm", "md", "lg"];
const ALIGN = ["start", "center", "end", "stretch"];
const JUSTIFY = ["start", "center", "end", "between"];
export const MAX_BOX_WIDTH = 1200;
export const MAX_BOX_HEIGHT = 1600;
const MOTION_PROPS: Record<string, Prop> = { opacity: num(0, 1), transform: { kind: "transform", target: "css" } };
const SIZE_PROPS: Record<string, Prop> = { width: num(0, MAX_BOX_WIDTH), height: num(0, MAX_BOX_HEIGHT), minHeight: num(0, MAX_BOX_HEIGHT) };
const BUTTON_VARIANTS = ["default", "primary", "accent", "outline", "ghost", "muted", "success", "warning", "danger", "information", "danger-secondary", "danger-outline"];
const BUTTON_SIZES = ["xs", "sm", "md", "lg", "xl"];
const BADGE_VARIANTS = ["default", "primary", "information", "muted", "accent", "success", "warning", "danger"];
const BADGE_APPEARANCE = ["solid", "soft", "outline"];
const INPUT_TYPES = ["text", "email", "number", "password", "search", "tel", "url"];
const TABS_VARIANTS = ["default", "underline"];
const PROGRESS_VARIANTS = ["primary", "information", "accent", "success", "warning", "danger"];
const PROGRESS_SIZES = ["sm", "md", "lg"];
const CELL_ALIGN = ["left", "right"];
const AVATAR_SIZES = ["xs", "sm", "md", "lg"];
const AVATAR_TYPES = ["human", "agent", "server"];
const SEPARATOR_ORIENTATION = ["horizontal", "vertical"];
const LINK_VARIANTS = ["muted", "strong"];

export const MAX_SVG_TEXT = 4000;
const GEOMETRY = /^[\d\s,.\-+eEMmLlHhVvCcSsQqTtAaZz]*$/;
const NUMBER_LIST = /^[\d\s,.\-+eE%]*$/;
const WORDS = /^[A-Za-z ]*$/;
const FONT_WEIGHT = /^(?:normal|bold|bolder|lighter|[1-9]00)$/;
const svgTransform: Prop = { kind: "transform", target: "svg" };
const unit = num(0, 1);
const PRESENTATION: Record<string, Prop> = {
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
const TEXT: Record<string, Prop> = {
  x: length,
  y: length,
  fontSize: length,
  fontWeight: pattern(FONT_WEIGHT, 10),
  textAnchor: en("start", "middle", "end"),
  dominantBaseline: en("auto", "middle", "central", "hanging", "alphabetic", "ideographic", "mathematical", "text-before-edge", "text-after-edge"),
};
const GRADIENT: Record<string, Prop> = { id, gradientUnits: en("userSpaceOnUse", "objectBoundingBox"), gradientTransform: svgTransform };
const CLICK = ["click"];
/** A shape: the presentation attributes, and a click. */
const shape = (props: Record<string, Prop>): Entry => ({ props: { ...props, ...PRESENTATION }, events: CLICK, svg: "child" });
const child = (props: Record<string, Prop>): Entry => ({ props, svg: "child" });

const COMPONENTS: Record<string, Entry> = {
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
  Input: { props: { label: str(120), value: str(4000), placeholder: str(200), type: en(...INPUT_TYPES), disabled: bool }, controlledProps: ["value"], events: ["change"], children: false },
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

  svg: {
    svg: "root",
    props: { width: length, height: length, viewBox: pattern(NUMBER_LIST, 100), preserveAspectRatio: pattern(WORDS, 40), fill: paint, stroke: paint, strokeWidth: length, opacity: unit },
    events: CLICK,
  },
  g: shape({}),
  path: shape({ d: pattern(GEOMETRY, MAX_SVG_TEXT) }),
  circle: shape({ cx: length, cy: length, r: length }),
  ellipse: shape({ cx: length, cy: length, rx: length, ry: length }),
  rect: shape({ x: length, y: length, width: length, height: length, rx: length, ry: length }),
  line: shape({ x1: length, y1: length, x2: length, y2: length }),
  polyline: shape({ points: pattern(NUMBER_LIST, MAX_SVG_TEXT) }),
  polygon: shape({ points: pattern(NUMBER_LIST, MAX_SVG_TEXT) }),
  text: shape(TEXT),
  tspan: child({ ...TEXT, fill: paint, stroke: paint, opacity: unit }),
  defs: child({}),
  linearGradient: child({ x1: length, y1: length, x2: length, y2: length, ...GRADIENT }),
  radialGradient: child({ cx: length, cy: length, r: length, ...GRADIENT }),
  stop: child({ offset: length, stopColor: paint, stopOpacity: unit }),
  clipPath: child({ id }),
  mask: child({ id, x: length, y: length, width: length, height: length }),
  title: child({}),
};

/** The prototype's open-mode floor (openMode.ts at the commit). */
const OPEN = {
  neverElements: ["script", "iframe", "frame", "frameset", "object", "embed", "link", "meta", "base", "portal"],
  neverAttributes: ["dangerouslySetInnerHTML", "srcDoc", "srcdoc", "ref", "key", "innerHTML", "outerHTML", "autoFocus", "autofocus", "is", "nonce", "formAction", "formaction", "action", "ping", "download"],
  urlAttributes: ["href", "src", "xlinkHref", "xlink:href", "poster", "srcSet", "srcset", "background", "cite", "data", "manifest"],
  fragmentRefElements: ["use", "mpath", "textPath", "linearGradient", "radialGradient", "pattern", "filter", "animate", "animateTransform", "animateMotion", "set"],
  smilElements: ["animate", "animateTransform", "animateMotion", "set"],
  idListAttributes: ["htmlFor", "for", "aria-labelledby", "aria-describedby", "aria-controls", "aria-owns", "aria-activedescendant", "list", "form", "headers"],
  // Not the prototype's: it took any name of the form on[A-Z][A-Za-z]{1,40}. The protocol's allow-list.
  events: ["click", "doubleClick", "contextMenu", "mouseDown", "mouseUp", "mouseEnter", "mouseLeave", "mouseMove", "mouseOver", "mouseOut", "pointerDown", "pointerUp", "pointerMove", "pointerEnter", "pointerLeave", "pointerOver", "pointerOut", "pointerCancel", "touchStart", "touchMove", "touchEnd", "touchCancel", "keyDown", "keyUp", "keyPress", "focus", "blur", "change", "input", "submit", "reset", "select", "toggle", "wheel", "scroll", "dragStart", "drag", "dragEnd", "dragEnter", "dragLeave", "dragOver", "drop", "animationStart", "animationEnd", "animationIteration", "transitionEnd", "load", "error", "play", "pause", "ended", "timeUpdate"],
};

/** Strict mode: only the registry. */
export const PROTOTYPE_CATALOG = { components: COMPONENTS };
/** Open mode on (the prototype's default). */
export const PROTOTYPE_OPEN_CATALOG = { components: COMPONENTS, open: OPEN };
/** The names the guest gets as globals (registry.tsx HOST_COMPONENT_NAMES). */
export const HOST_COMPONENT_NAMES = Object.keys(COMPONENTS);
