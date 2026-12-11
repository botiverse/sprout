/**
 * Zero-`innerHTML` Keyed VNode -> DOM Morpher for Mobile Tier B WebViews.
 *
 * Security invariants (defense-in-depth inside the shell itself):
 * 1. Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, or `Function`.
 * 2. Every element tag is checked against `ALLOWED_HTML_TAGS` / `ALLOWED_SVG_TAGS` (or mapped
 *    from known semantic catalog tags such as `HostSecretInput`, `Stack`, `Row`, `Button`, etc.).
 *    Blocked tags (`script`, `iframe`, `object`, `embed`, `style`, `link`, `meta`, `base`,
 *    `foreignObject`, `animate`, `set`) are DROPPED fail-closed.
 * 3. Every attribute drops `on*` handlers, `style` string attributes (CSSOM only!), `srcdoc`,
 *    and unsafe URL protocols (`javascript:`, `vbscript:`, `data:text/html`, etc.).
 * 4. Every `<input type="password">` is rejected/downgraded — secrets MUST use `<HostSecretInput>`,
 *    which renders a sealed non-editable trigger button (`data-sprout-secret-trigger`) so
 *    plaintext NEVER enters WebView DOM or QuickJS.
 * 5. Keyed child reconciliation preserves `<input>`/`<textarea>` focus, IME composition, and
 *    CSS transitions across 30-60 Hz streaming updates and optimistic clicks.
 */
import { MAX_VNODE_COUNT, MAX_VNODE_DEPTH } from "@sprout-build/protocol";
import type { VElement, VNode } from "@sprout-build/protocol";
import { ALLOWED_HTML_TAGS, CONTROLLED_SVG_TAGS } from "@sprout-build/protocol/vnode";
import type { MobileInputGuard } from "./inputGuard.js";
import type { PopoverTriggerMeta, SecretTriggerMeta } from "./overlay.js";
import { applySanitizedInlineStyle } from "./style.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const FORBIDDEN_ATTR_NAMES: ReadonlySet<string> = new Set([
  "style",
  "srcdoc",
  "formaction",
  "xlink:href",
  "xmlns:xlink",
]);

const URL_ATTRS: ReadonlySet<string> = new Set(["href", "src", "action", "poster", "cite"]);

const BLOCKED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "link",
  "meta",
  "base",
  "style",
  "title",
  "template",
  "portal",
  "dialog",
  "foreignobject",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
]);

const PRESERVED_SVG_CAMEL_ATTRS: ReadonlySet<string> = new Set([
  "viewBox",
  "preserveAspectRatio",
  "gradientUnits",
  "gradientTransform",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "clipPathUnits",
  "maskUnits",
  "maskContentUnits",
  "filterUnits",
  "primitiveUnits",
  "spreadMethod",
  "stdDeviation",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "startOffset",
  "textLength",
  "lengthAdjust",
  "pathLength",
  "baseFrequency",
  "numOctaves",
  "surfaceScale",
  "specularConstant",
  "specularExponent",
  "tableValues",
  "kernelMatrix",
  "targetX",
  "targetY",
  "edgeMode",
  "stitchTiles",
  "xChannelSelector",
  "yChannelSelector",
  "pointsAtX",
  "pointsAtY",
  "pointsAtZ",
  "limitingConeAngle",
  "baseProfile",
  "zoomAndPan",
]);

function toSvgAttrName(rawKey: string): string {
  if (
    PRESERVED_SVG_CAMEL_ATTRS.has(rawKey) ||
    rawKey.startsWith("data-") ||
    rawKey.startsWith("aria-")
  ) {
    return rawKey;
  }
  return rawKey.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const BOOLEAN_DOM_PROPS: ReadonlySet<string> = new Set([
  "disabled",
  "checked",
  "selected",
  "readOnly",
  "readonly",
  "multiple",
  "required",
  "open",
  "hidden",
]);

const CATALOG_TO_HTML_TAG: Readonly<Record<string, string>> = {
  Stack: "div",
  Row: "div",
  Grid: "div",
  Box: "div",
  Card: "section",
  CardHeader: "header",
  CardTitle: "h3",
  CardDescription: "p",
  CardContent: "div",
  CardFooter: "footer",
  Divider: "hr",
  Separator: "hr",
  Text: "span",
  Heading: "h2",
  Badge: "span",
  Status: "span",
  Avatar: "span",
  Banner: "div",
  EmptyState: "div",
  Progress: "progress",
  Skeleton: "div",
  Spinner: "span",
  Link: "a",
  Table: "table",
  TableHeader: "thead",
  TableBody: "tbody",
  TableRow: "tr",
  TableHead: "th",
  TableCell: "td",
  DescriptionList: "dl",
  DescriptionItem: "div",
  Button: "button",
  Input: "input",
  Textarea: "textarea",
  Checkbox: "input",
  Switch: "input",
  RadioGroup: "div",
  RadioItem: "button",
  SegmentedControl: "div",
  SegmentedItem: "button",
  Select: "select",
  SelectItem: "option",
  Tabs: "div",
  TabsList: "div",
  TabsTab: "button",
  TabsPanel: "div",
  Tooltip: "span",
  Popover: "button",
};

interface NodeMeta {
  key: string;
  vTag: string;
  domTag: string;
  isSvg: boolean;
  styleKeys: Set<string>;
  attrs: Set<string>;
  events: Set<string>;
  nodeId: string;
  secretMeta?: SecretTriggerMeta;
  popoverMeta?: PopoverTriggerMeta;
  tooltipText?: string;
}

export interface MorphContext {
  readonly readOnly: boolean;
  readonly scopeClass: string;
}

export function isSafeMobileUrl(attrName: string, raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return true;
  if (attrName === "src" && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("file:") ||
    lower.startsWith("blob:")
  ) {
    return false;
  }
  if (attrName === "href" && (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:"))) {
    return true;
  }
  if (attrName === "src" && (lower.startsWith("https://sprout.localhost/") || lower.startsWith("sprout-local://"))) {
    return true;
  }
  return false;
}

function resolveDomTag(vTag: string, parentIsSvg: boolean): { domTag: string; isSvg: boolean } | null {
  const lower = vTag.toLowerCase();
  if (BLOCKED_TAGS.has(lower) && !(parentIsSvg && lower === "title")) return null;
  if (vTag === "HostSecretInput") {
    return { domTag: "button", isSvg: false };
  }
  if (vTag === "svg" || (parentIsSvg && CONTROLLED_SVG_TAGS.has(vTag))) {
    return { domTag: vTag, isSvg: true };
  }
  if (ALLOWED_HTML_TAGS.has(lower)) {
    return { domTag: lower, isSvg: false };
  }
  const mapped = CATALOG_TO_HTML_TAG[vTag];
  if (mapped) {
    return { domTag: mapped, isSvg: false };
  }
  return null;
}

export class MobileDomMorpher {
  private readonly metaMap = new WeakMap<Node, NodeMeta>();
  private readonly nodeById = new Map<string, HTMLElement | SVGElement>();
  private budgetRemaining = MAX_VNODE_COUNT;

  constructor(
    private readonly doc: Document,
    private readonly inputGuard: MobileInputGuard,
  ) {}

  getMeta(node: Node): NodeMeta | undefined {
    return this.metaMap.get(node);
  }

  getElementByNodeId(nodeId: string): HTMLElement | SVGElement | undefined {
    return this.nodeById.get(nodeId);
  }

  patchRoot(container: HTMLElement, root: VNode | readonly VNode[], ctx: MorphContext): void {
    this.budgetRemaining = MAX_VNODE_COUNT;
    this.nodeById.clear();
    const list: readonly VNode[] = Array.isArray(root) ? root : [root];
    this.reconcileChildren(container, list, false, 0, ctx);
  }

  clear(container: HTMLElement): void {
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    this.nodeById.clear();
  }

  private reconcileChildren(
    parent: Element,
    vChildren: readonly VNode[],
    parentIsSvg: boolean,
    depth: number,
    ctx: MorphContext,
  ): void {
    if (depth > MAX_VNODE_DEPTH) return;

    const existingByKey = new Map<string, ChildNode>();
    const existingList = Array.from(parent.childNodes);
    for (let i = 0; i < existingList.length; i++) {
      const child = existingList[i]!;
      const meta = this.metaMap.get(child);
      const k = meta ? meta.key : `__text_${i}`;
      if (!existingByKey.has(k)) existingByKey.set(k, child);
    }

    const desired: ChildNode[] = [];
    for (let i = 0; i < vChildren.length; i++) {
      if (this.budgetRemaining <= 0) break;
      const vnode = vChildren[i]!;
      if (typeof vnode === "string") {
        this.budgetRemaining -= 1;
        const textKey = `__text_${i}`;
        const prev = existingByKey.get(textKey);
        if (prev && prev.nodeType === 3) {
          if (prev.nodeValue !== vnode) prev.nodeValue = vnode;
          desired.push(prev);
        } else {
          desired.push(this.doc.createTextNode(vnode));
        }
        continue;
      }
      const domNode = this.patchElement(vnode, i, existingByKey, parentIsSvg, depth, ctx);
      if (domNode) desired.push(domNode);
    }

    const desiredSet = new Set(desired);
    for (const old of existingList) {
      if (!desiredSet.has(old)) {
        parent.removeChild(old);
      }
    }

    for (let i = 0; i < desired.length; i++) {
      const target = desired[i]!;
      const currentAtIndex = parent.childNodes[i];
      if (currentAtIndex !== target) {
        parent.insertBefore(target, currentAtIndex ?? null);
      }
    }
  }

  private patchElement(
    vnode: VElement,
    index: number,
    existingByKey: Map<string, ChildNode>,
    parentIsSvg: boolean,
    depth: number,
    ctx: MorphContext,
  ): HTMLElement | SVGElement | null {
    const resolved = resolveDomTag(vnode.tag, parentIsSvg);
    if (!resolved) return null;
    this.budgetRemaining -= 1;

    const nodeId = vnode.id ?? `${vnode.tag}_${index}`;
    const key = vnode.id ? `id:${vnode.id}` : `idx:${vnode.tag}:${index}`;
    const existing = existingByKey.get(key);
    const existingMeta = existing ? this.metaMap.get(existing) : undefined;

    let el: HTMLElement | SVGElement;
    let meta: NodeMeta;

    if (
      existing &&
      existing.nodeType === 1 &&
      existingMeta &&
      existingMeta.domTag === resolved.domTag &&
      existingMeta.isSvg === resolved.isSvg
    ) {
      el = existing as HTMLElement | SVGElement;
      meta = existingMeta;
      meta.vTag = vnode.tag;
      meta.nodeId = nodeId;
    } else {
      el = resolved.isSvg
        ? this.doc.createElementNS(SVG_NS, resolved.domTag)
        : this.doc.createElement(resolved.domTag);
      meta = {
        key,
        vTag: vnode.tag,
        domTag: resolved.domTag,
        isSvg: resolved.isSvg,
        styleKeys: new Set(),
        attrs: new Set(),
        events: new Set(),
        nodeId,
      };
      this.metaMap.set(el, meta);
    }

    this.nodeById.set(nodeId, el);
    el.setAttribute("data-sprout-node-id", nodeId);
    if (vnode.tag !== resolved.domTag) {
      el.setAttribute("data-sprout-catalog", vnode.tag);
    }

    // Track declared events on this node
    meta.events.clear();
    if (vnode.events) {
      for (const evName of Object.keys(vnode.events)) {
        meta.events.add(evName);
      }
    }

    // Special case: HostSecretInput is ALWAYS a non-editable sealed trigger button (zero plaintext in WebView!)
    if (vnode.tag === "HostSecretInput") {
      const props = vnode.props ?? {};
      const fieldName = typeof props.name === "string" ? props.name : nodeId;
      const label = typeof props.label === "string" ? props.label : "Enter secret securely…";
      const keyId = typeof props.keyId === "string" ? props.keyId : undefined;
      meta.secretMeta = { nodeId, fieldName, label, keyId };
      el.setAttribute("type", "button");
      el.setAttribute("data-sprout-secret-trigger", fieldName);
      if (ctx.readOnly || props.disabled === true) {
        el.setAttribute("disabled", "");
      } else {
        el.removeAttribute("disabled");
      }
      const nextLabel = props.submitted === true ? `${label} (sealed)` : label;
      if (el.textContent !== nextLabel) el.textContent = nextLabel;
      return el;
    }

    meta.secretMeta = undefined;
    meta.popoverMeta = undefined;
    meta.tooltipText = undefined;

    if (vnode.tag === "Popover") {
      const props = vnode.props ?? {};
      meta.popoverMeta = {
        nodeId,
        title: typeof props.title === "string" ? props.title : undefined,
        description: typeof props.description === "string" ? props.description : undefined,
        contentVNodes: vnode.slots?.content ?? vnode.children,
        side: typeof props.side === "string" ? props.side : undefined,
        align: typeof props.align === "string" ? props.align : undefined,
      };
      el.setAttribute("type", "button");
      el.setAttribute("data-sprout-popover-trigger", "");
    } else if (vnode.tag === "Tooltip") {
      const props = vnode.props ?? {};
      meta.tooltipText = typeof props.content === "string" ? props.content : typeof props.text === "string" ? props.text : undefined;
      if (meta.tooltipText) {
        el.setAttribute("data-sprout-tooltip", meta.tooltipText);
      }
    }

    const props = vnode.props ?? {};
    const nextAttrs = new Set<string>();
    let controlledTextValue: string | undefined;

    if (vnode.tag === "Checkbox" || vnode.tag === "Switch") {
      el.setAttribute("type", "checkbox");
      nextAttrs.add("type");
    } else if (resolved.domTag === "button" && props.type === undefined) {
      el.setAttribute("type", "button");
      nextAttrs.add("type");
    }

    for (const [rawKey, rawVal] of Object.entries(props)) {
      if (rawVal === undefined || rawVal === null) continue;
      const lowerKey = rawKey.toLowerCase();
      if (lowerKey.startsWith("on")) continue;
      if (FORBIDDEN_ATTR_NAMES.has(lowerKey)) {
        if (lowerKey === "style") {
          meta.styleKeys = applySanitizedInlineStyle(el, rawVal, meta.styleKeys);
        }
        continue;
      }
      if (lowerKey === "autofocus") continue;
      if (resolved.domTag === "input" && lowerKey === "type") {
        const typeStr = String(rawVal).toLowerCase();
        // Never allow password inputs in WebView; secrets must use HostSecretInput.
        const safeType = typeStr === "password" || typeStr === "file" ? "text" : typeStr;
        el.setAttribute("type", safeType);
        nextAttrs.add("type");
        continue;
      }
      if (lowerKey === "classname" || lowerKey === "class") {
        const cls = typeof rawVal === "string" ? rawVal : "";
        el.setAttribute("class", cls);
        nextAttrs.add("class");
        continue;
      }
      if (lowerKey === "htmlfor") {
        el.setAttribute("for", String(rawVal));
        nextAttrs.add("for");
        continue;
      }
      if (lowerKey === "value" && (resolved.domTag === "input" || resolved.domTag === "textarea")) {
        controlledTextValue = String(rawVal);
        continue;
      }
      if (lowerKey === "checked" && resolved.domTag === "input") {
        (el as HTMLInputElement).checked = Boolean(rawVal);
        if (rawVal) {
          el.setAttribute("checked", "");
          nextAttrs.add("checked");
        }
        continue;
      }
      if (URL_ATTRS.has(lowerKey)) {
        const str = String(rawVal);
        if (!isSafeMobileUrl(lowerKey, str)) continue;
        el.setAttribute(lowerKey, str);
        nextAttrs.add(lowerKey);
        continue;
      }
      if (BOOLEAN_DOM_PROPS.has(rawKey) || BOOLEAN_DOM_PROPS.has(lowerKey)) {
        const attrName = lowerKey === "readonly" ? "readonly" : lowerKey;
        if (rawVal) {
          el.setAttribute(attrName, "");
          nextAttrs.add(attrName);
        }
        continue;
      }
      if (typeof rawVal === "string" || typeof rawVal === "number") {
        const attrName = resolved.isSvg ? toSvgAttrName(rawKey) : lowerKey;
        el.setAttribute(attrName, String(rawVal));
        nextAttrs.add(attrName);
      }
    }

    if (props.style === undefined && meta.styleKeys.size > 0) {
      meta.styleKeys = applySanitizedInlineStyle(el, undefined, meta.styleKeys);
    }

    // Read-only enforcement on interactive elements
    if (ctx.readOnly && (resolved.domTag === "button" || resolved.domTag === "input" || resolved.domTag === "textarea" || resolved.domTag === "select")) {
      el.setAttribute("disabled", "");
      nextAttrs.add("disabled");
    }

    for (const prevAttr of meta.attrs) {
      if (!nextAttrs.has(prevAttr)) {
        el.removeAttribute(prevAttr);
      }
    }
    meta.attrs = nextAttrs;

    if (controlledTextValue !== undefined && (resolved.domTag === "input" || resolved.domTag === "textarea")) {
      this.inputGuard.syncControlledValue(
        el as HTMLInputElement | HTMLTextAreaElement,
        controlledTextValue,
      );
    }

    // Reconcile children (Popover trigger renders trigger slot or fallback label; content goes to native overlay)
    const childNodes: readonly VNode[] =
      vnode.tag === "Popover"
        ? (vnode.slots?.trigger ?? [typeof props.label === "string" ? props.label : "Details"])
        : (vnode.children ?? []);

    if (resolved.domTag !== "input" && resolved.domTag !== "hr" && resolved.domTag !== "br" && resolved.domTag !== "img") {
      this.reconcileChildren(el, childNodes, resolved.isSvg, depth + 1, ctx);
    }

    // Sync controlled <select> selection AFTER child <option> elements exist in DOM.
    if (resolved.domTag === "select" && props.value !== undefined && props.value !== null) {
      const sel = el as HTMLSelectElement;
      const wanted = Array.isArray(props.value) ? props.value.map(String) : [String(props.value)];
      for (const opt of Array.from(sel.options)) {
        opt.selected = wanted.includes(opt.value);
      }
    }

    return el;
  }
}
