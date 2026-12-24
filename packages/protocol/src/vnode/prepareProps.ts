import { MAX_VNODE_COUNT, MAX_VNODE_DEPTH } from "../constants.js";
import {
  canonicalizeInlineStyleKey,
  inlineImage,
  sanitizeStyleObject,
} from "../css.js";
import type { CssShapeBudget } from "../css.js";
import type { ComponentRegistryPolicy, HostComponentRules, VNode } from "../types.js";
import { hasLoneSurrogate, isPlainObject, setOwnProp } from "../value.js";
import {
  ALLOWED_HTML_TAGS,
  ALLOWED_INPUT_TYPES,
  ALLOWED_SVG_PROPS,
  BUTTON_TYPES,
  CONTROLLED_SVG_TAGS,
  EMPTY_STRING_SET,
  ID_LIST_HTML_ATTRS,
  MAX_SVG_PATH_D_CHARS,
  MAX_VNODE_KEYS_PER_MAP,
  MAX_VNODE_STRING_PROP_LENGTH,
  NAME_SCOPED_HTML_TAGS,
  PASCAL_TAG_RE,
  PASSTHROUGH_IMAGE_PROPS,
  PASSTHROUGH_URL_PROPS,
  READONLY_HTML_FORM_TAGS,
  SAFE_LOCAL_HASH_RE,
  SAFE_LOCAL_URL_REF_RE,
  SVG_FRAGMENT_REF_TAGS,
  TEXT_ONLY_HTML_TAGS,
  VOID_HTML_TAGS,
} from "./allowlists.js";
import {
  cloneBoundedJsonValue,
  computeSourceHash,
  isSafeHtmlAttrKey,
  isSafeHtmlPropValue,
  isSafeHttpUrl,
  isSafeLocalHashRef,
  isSafeSvgPropValue,
  isSafeVNodePropKey,
  isVNodeParentAllowed,
  sanitizeClassName,
  scopeElementId,
  scopeIdList,
} from "./helpers.js";

import type { SvgRefAnalysis } from './svgRefs.js';

export interface PrepareHtmlPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly readOnly?: boolean;
  readonly linksBlocked?: boolean;
  /** Whether this element is nested inside an author `<form>` (orphan submit/reset downgrade to `button`). */
  readonly inForm?: boolean;
  /** Strip `id`, `name`, `for`/IDREF attrs, and `#` refs during unseeded SSR to prevent cross-card collisions. */
  readonly dropAuthorStyle?: boolean;
  readonly allowedImageOrigins?: readonly string[];
  /** Strip `id` when `analyzeSvgRefGraph` flagged a duplicate or forged ID on this element. */
  readonly dropId?: boolean;
  /** Inline `style` keys to strip when `analyzeSvgRefGraph` flagged unsafe SVG `url(#...)` refs. */
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

export interface PreparedHtmlProps {
  readonly props: Record<string, unknown>;
  readonly dropElement: boolean;
  readonly blockedImage: boolean;
  readonly imageAlt: string;
  readonly isTextInput: boolean;
  readonly isVoid?: boolean;
  readonly isTextOnly?: boolean;
}

const TEXT_INPUT_TYPES_SET: ReadonlySet<string> = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "number",
]);

const SAFE_ORIGIN_RE = /^(https?):\/\/([^/@?#\\\s]+)(?:[/?#]|$)/i;

function isAllowedExternalImage(src: string, allowedOrigins?: readonly string[]): boolean {
  if (!allowedOrigins || allowedOrigins.length === 0 || !isSafeHttpUrl(src)) return false;
  const m = SAFE_ORIGIN_RE.exec(src);
  if (!m) return false;
  const origin = `${m[1]!.toLowerCase()}://${m[2]!.toLowerCase()}`;
  return allowedOrigins.some((o) => o.toLowerCase() === origin);
}

/**
 * Shared single-source-of-truth HTML attribute & style preparer for DOM rendering
 * (`@sprout-build/react/static` defense-in-depth). Scopes classes, IDs, local `#id` refs, and
 * keyframes; blocks `type="password"` inputs; enforces `a[href]` and `img[src]` policies.
 */
export function prepareHtmlRenderProps(
  tag: string,
  rawProps: Record<string, unknown> | undefined,
  opts: PrepareHtmlPropsOptions,
): PreparedHtmlProps {
  const out: Record<string, unknown> = {};
  let blockedImage = false;
  let imageAlt = "";
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (name: string) => `${prefix}c-${name}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId =
    unseededSsr || opts.dropId || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);

  if (rawProps && isPlainObject(rawProps)) {
    for (const [k, v] of Object.entries(rawProps)) {
      if (!isSafeHtmlAttrKey(k)) continue;
      if (k === "type" && tag === "input") {
        if (typeof v !== "string" || !ALLOWED_INPUT_TYPES.has(v.toLowerCase())) {
          return { props: {}, dropElement: true, blockedImage: false, imageAlt: "", isTextInput: false };
        }
        out.type = v.toLowerCase();
        continue;
      }
      if (k === "type" && tag === "button") {
        if (typeof v === "string" && BUTTON_TYPES.has(v.toLowerCase())) {
          out.type = v.toLowerCase();
        }
        continue;
      }
      if (k === "style") {
        const res = sanitizeStyleObject(v, {
          scopePrefix: prefix,
          idScope,
          keyframes: opts.keyframes,
          allowLocalHash: !unseededSsr,
          shapeBudget: opts.shapeBudget,
        });
        if (res && !res.truncated) {
          if (dropStyleKeys) {
            for (const dk of dropStyleKeys) {
              delete res.style[dk];
              const ck = canonicalizeInlineStyleKey(dk)?.outKey;
              if (ck) delete res.style[ck];
            }
          }
          if (Object.keys(res.style).length > 0) out.style = res.style;
        }
        continue;
      }
      if (k === "className") {
        if (typeof v === "string") {
          const scoped = sanitizeClassName(v, classOf);
          if (scoped) out.className = scoped;
        }
        continue;
      }
      if (k === "id") {
        if (!dropId && typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.id = scoped;
        }
        continue;
      }
      if (k === "name") {
        if (!unseededSsr && NAME_SCOPED_HTML_TAGS.has(tag) && typeof v === "string") {
          const scoped = scopeElementId(prefix, v);
          if (scoped) out.name = scoped;
        }
        continue;
      }
      if (ID_LIST_HTML_ATTRS.has(k)) {
        if (!unseededSsr && typeof v === "string") {
          const scoped = scopeIdList(v, prefix);
          if (scoped) out[k] = scoped;
        }
        continue;
      }
      if (k === "alt" && tag === "img" && typeof v === "string" && !hasLoneSurrogate(v)) {
        imageAlt = v.slice(0, MAX_VNODE_STRING_PROP_LENGTH);
        out.alt = imageAlt;
        continue;
      }
      if (k === "src" && tag === "img") {
        if (typeof v === "string") {
          if (inlineImage(v) !== undefined) {
            out.src = v;
          } else if (!opts.readOnly && isAllowedExternalImage(v, opts.allowedImageOrigins)) {
            out.src = v;
          } else {
            blockedImage = true;
          }
        } else {
          blockedImage = true;
        }
        continue;
      }
      if (k === "href" && tag === "a") {
        if (!opts.linksBlocked && typeof v === "string") {
          if (isSafeHttpUrl(v)) {
            out.href = v;
            out.target = "_blank";
            out.rel = "noopener noreferrer";
          } else if (!unseededSsr && SAFE_LOCAL_HASH_RE.test(v)) {
            const scoped = scopeElementId(prefix, v.slice(1));
            if (scoped) out.href = `#${scoped}`;
          }
        }
        continue;
      }
      if (isSafeHtmlPropValue(tag, k, v)) {
        out[k] = v;
      }
    }
  }

  if (tag === "button") {
    if (out.type === undefined) out.type = "button";
    else if (!opts.inForm && (out.type === "submit" || out.type === "reset")) out.type = "button";
  } else if (tag === "input" && !opts.inForm && (out.type === "submit" || out.type === "reset")) {
    out.type = "button";
  }
  if (tag === "input" || tag === "textarea" || tag === "form") {
    out.autoComplete = "off";
  }
  if (opts.readOnly && READONLY_HTML_FORM_TAGS.has(tag)) {
    out.disabled = true;
    out.tabIndex = -1;
  }
  const isTextInput =
    tag === "textarea" ||
    (tag === "input" && TEXT_INPUT_TYPES_SET.has(typeof out.type === "string" ? out.type : ""));
  return {
    props: out,
    dropElement: false,
    blockedImage,
    imageAlt,
    isTextInput,
    isVoid: VOID_HTML_TAGS.has(tag),
    isTextOnly: TEXT_ONLY_HTML_TAGS.has(tag),
  };
}


export interface InspectedStaticFrameInput {
  readonly rootNodes: readonly VNode[];
  readonly lockedStates: ReadonlySet<string>;
  /** True when an explicit `scopeSeed` / `messageId` / `sourceHash` seed is present (required for SSR `<style>`). */
  readonly hasScopeSeed: boolean;
  /** Deterministic SSR-hydration-safe prefix derived strictly from explicit seed + `useId()` (never tree content). */
  readonly baseScopePrefix: string;
  /** True when the rendered VNode tree contains at least one PascalCase component missing from the active host registry. */
  readonly hasUnsupportedComponent: boolean;
  /** Validated runtime author-id prefix (`frame.idScope` / `snapshot.idScope`), or `undefined` when absent/invalid. */
  readonly idScope?: string;
}

const ID_SCOPE_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,15}$/;

/**
 * Defensively inspects untrusted `frame`/`snapshot` props using own data descriptors only
 * (zero getter invocations) and derives a deterministic SSR-hydration-safe `baseScopePrefix`
 * strictly from explicit `scopeSeed` / `messageId` / `sourceHash` + React `useId()`.
 */
export function inspectStaticFrameInput(
  frame: unknown,
  snapshot: unknown,
  rawReactId: string,
  scopeSeed?: string,
  registry?: {
    readonly rules?: ComponentRegistryPolicy;
    readonly components?: Readonly<Record<string, unknown>>;
  },
): InspectedStaticFrameInput {
  const readOwn = (obj: object | null, key: PropertyKey): unknown => {
    if (!obj) return undefined;
    try {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      return d && "value" in d ? d.value : undefined;
    } catch {
      return undefined;
    }
  };
  const readStr = (obj: Record<string, unknown> | null, key: string): string => {
    const v = readOwn(obj, key);
    return typeof v === "string" ? v : "";
  };
  const safeFrame = isPlainObject(frame) ? frame : null;
  const safeSnapshot = isPlainObject(snapshot) ? snapshot : null;

  const frameRoot = readOwn(safeFrame, "root");
  const snapshotRoot = readOwn(safeSnapshot, "root");
  let rootNodes: readonly VNode[] = [];
  try {
    if (safeFrame) {
      if (Array.isArray(frameRoot)) rootNodes = frameRoot as readonly VNode[];
    } else if (safeSnapshot && (typeof snapshotRoot === "string" || isPlainObject(snapshotRoot))) {
      rootNodes = [snapshotRoot as VNode];
    }
  } catch {
    rootNodes = [];
  }

  let lockedSet: Set<string> | null = null;
  const rawLocked = readOwn(safeFrame, "lockedStates");
  try {
    if (Array.isArray(rawLocked)) {
      for (let i = 0, lim = Math.min(rawLocked.length, 256); i < lim; i++) {
        const v = readOwn(rawLocked, i);
        if (typeof v === "string") (lockedSet ??= new Set()).add(v);
      }
    }
  } catch {
    // Ignore hostile proxy traps on untrusted array length/indices.
  }

  const cleanId = rawReactId.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") || "0";
  const shortId = cleanId.length > 12 ? computeSourceHash(cleanId).slice(0, 8) : cleanId;
  const seed =
    scopeSeed ||
    readStr(safeFrame, "messageId") ||
    readStr(safeSnapshot, "messageId") ||
    readStr(safeFrame, "sourceHash") ||
    readStr(safeSnapshot, "sourceHash");
  const hasScopeSeed = seed.length > 0;
  const idScope = safeFrame ? readStr(safeFrame, "idScope") : readStr(safeSnapshot, "idScope");
  const baseScopePrefix = hasScopeSeed
    ? `sp_${computeSourceHash(seed).slice(0, 12)}_${shortId}_`
    : `sp_u_${shortId}_`;

  let hasUnsupportedComponent = false;
  const rulesMap = registry?.rules;
  const cmp = registry?.components;
  if (rootNodes.length > 0 && (rulesMap || cmp)) {
    let seen = 0;
    const scanList = (
      list: unknown,
      depth: number,
      inSvg: boolean,
      parentTag: string | null,
      ancestors: readonly string[],
      allowedChildren: readonly string[] | null,
    ): void => {
      if (hasUnsupportedComponent || depth > MAX_VNODE_DEPTH || seen >= MAX_VNODE_COUNT) return;
      let len = 0;
      try {
        if (!Array.isArray(list)) return;
        len = Math.min(list.length, MAX_VNODE_COUNT);
      } catch {
        return;
      }
      for (let i = 0; i < len && !hasUnsupportedComponent && seen < MAX_VNODE_COUNT; i++) {
        const node = readOwn(list, i);
        seen++;
        if (!isPlainObject(node)) continue;
        const rawTag = readOwn(node, "tag");
        if (typeof rawTag !== "string") continue;
        if (allowedChildren !== null && !allowedChildren.includes(rawTag)) continue;
        if (CONTROLLED_SVG_TAGS.has(rawTag)) {
          if (rawTag !== "svg" && !inSvg) continue;
          scanList(readOwn(node, "children"), depth + 1, true, null, ancestors, null);
          continue;
        }
        if (inSvg) continue;
        if (ALLOWED_HTML_TAGS.has(rawTag)) {
          if (rawTag === "style" || VOID_HTML_TAGS.has(rawTag) || TEXT_ONLY_HTML_TAGS.has(rawTag)) continue;
          if (rawTag === "form" && ancestors.includes("form")) continue;
          scanList(readOwn(node, "children"), depth + 1, false, rawTag, [...ancestors, rawTag], null);
          continue;
        }
        const compRules = rulesMap && Object.hasOwn(rulesMap, rawTag) && isPlainObject(rulesMap[rawTag])
          ? rulesMap[rawTag]!
          : null;
        const hasComp = !cmp || Object.hasOwn(cmp, rawTag);
        if ((rulesMap && !compRules) || !hasComp) {
          if (PASCAL_TAG_RE.test(rawTag)) hasUnsupportedComponent = true;
          continue;
        }
        if (compRules && !isVNodeParentAllowed(compRules, parentTag, ancestors)) continue;
        const nextAnc = [...ancestors, rawTag];
        const nextAllowed = compRules && Array.isArray(compRules.$children) ? compRules.$children : null;
        scanList(readOwn(node, "children"), depth + 1, false, rawTag, nextAnc, nextAllowed);
        const rawSlots = readOwn(node, "slots");
        if (isPlainObject(rawSlots)) {
          const allowedSlots = compRules && Array.isArray(compRules.$slots) ? compRules.$slots : null;
          const slotKeys = Object.keys(rawSlots).slice(0, MAX_VNODE_KEYS_PER_MAP);
          for (const slotKey of slotKeys) {
            if (hasUnsupportedComponent || seen >= MAX_VNODE_COUNT) break;
            if (allowedSlots !== null && !allowedSlots.includes(slotKey)) continue;
            scanList(readOwn(rawSlots, slotKey), depth + 1, false, rawTag, nextAnc, null);
          }
        }
      }
    };
    scanList(rootNodes, 0, false, null, [], null);
  }

  return {
    rootNodes,
    lockedStates: lockedSet ?? EMPTY_STRING_SET,
    hasScopeSeed,
    baseScopePrefix,
    hasUnsupportedComponent,
    ...(ID_SCOPE_RE.test(idScope) ? { idScope } : {}),
  };
}

const SVG_URL_PROPS_SET: ReadonlySet<string> = new Set([
  "fill",
  "stroke",
  "stopColor",
  "clipPath",
]);

export interface PrepareSvgPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly prevalidated?: boolean;
  readonly dropAuthorStyle?: boolean;
  readonly rules?: ComponentRegistryPolicy;
  readonly id: string;
  readonly dropId?: boolean;
  readonly dropPropKeys?: ReadonlySet<string>;
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

/**
 * Shared single-source-of-truth SVG prop preparer for DOM rendering (`@sprout-build/react/static`).
 */
export function prepareSvgRenderProps(
  tag: string,
  rawProps: Record<string, unknown> | undefined,
  opts: PrepareSvgPropsOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rawProps || !isPlainObject(rawProps)) return out;
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId =
    unseededSsr || opts.dropId || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropPropKeys = opts.dropPropKeys ?? (opts.node ? opts.svgRefs?.unsafeProps.get(opts.node) : undefined);
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);

  for (const [k, rawVal] of Object.entries(rawProps)) {
    if (!ALLOWED_SVG_PROPS.has(k) || (tag === "svg" && k === "transform")) continue;
    if (k === "id" && dropId) continue;
    if (dropPropKeys?.has(k)) continue;
    if ((k === "d" || k === "points") && (typeof rawVal !== "string" || rawVal.length > MAX_SVG_PATH_D_CHARS)) {
      continue;
    }
    if (k === "style") {
      const res = sanitizeStyleObject(rawVal, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
        allowLocalHash: !unseededSsr,
        shapeBudget: opts.shapeBudget,
      });
      if (res && !res.truncated) {
        if (dropStyleKeys) {
          for (const dk of dropStyleKeys) {
            delete res.style[dk];
            const ck = canonicalizeInlineStyleKey(dk)?.outKey;
            if (ck) delete res.style[ck];
          }
        }
        if (Object.keys(res.style).length > 0) out.style = res.style;
      }
      continue;
    }
    if (!opts.prevalidated && !isSafeSvgPropValue(k, rawVal, tag)) continue;
    let v: unknown = rawVal;
    if (k === "className" && typeof v === "string") {
      const cls = sanitizeClassName(v, classOf);
      if (!cls) continue;
      v = cls;
    } else if (k === "id" && typeof v === "string") {
      const scoped = scopeElementId(prefix, v);
      if (!scoped) continue;
      v = scoped;
    } else if (k === "href" && typeof v === "string") {
      if (unseededSsr || !SVG_FRAGMENT_REF_TAGS.has(tag) || !isSafeLocalHashRef(v.trim())) continue;
      const scoped = scopeElementId(prefix, v.trim().slice(1));
      if (!scoped) continue;
      v = `#${scoped}`;
    } else if (SVG_URL_PROPS_SET.has(k) && typeof v === "string") {
      const m = SAFE_LOCAL_URL_REF_RE.exec(v.trim());
      if (m) {
        if (unseededSsr) continue;
        const scoped = scopeElementId(prefix, m[1]!);
        if (!scoped) continue;
        v = `url(#${scoped})`;
      }
    }
    out[k] = v;
  }
  return out;
}

export interface PrepareComponentPropsOptions {
  readonly scopePrefix: string;
  readonly keyframes?: readonly string[];
  readonly dropAuthorStyle?: boolean;
  readonly linksBlocked?: boolean;
  readonly id: string;
  readonly dropStyleKeys?: ReadonlySet<string>;
  readonly svgRefs?: SvgRefAnalysis;
  readonly node?: object;
  readonly shapeBudget?: CssShapeBudget;
}

/**
 * Shared single-source-of-truth host component prop preparer.
 * Component-agnostic boundary sanitization for thin-passthrough real UI library components.
 */
export function prepareComponentRenderProps(
  _tag: string,
  rawProps: Record<string, unknown> | undefined,
  rules: HostComponentRules,
  opts: PrepareComponentPropsOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rawProps || !isPlainObject(rawProps)) return out;
  const prefix = opts.scopePrefix;
  const unseededSsr = opts.dropAuthorStyle === true;
  const classOf = (c: string) => `${prefix}c-${c}`;
  const idScope = (id: string) => scopeElementId(prefix, id);
  const dropId = unseededSsr || Boolean(opts.node && opts.svgRefs?.duplicateIdNodes.has(opts.node));
  const dropStyleKeys = opts.dropStyleKeys ?? (opts.node ? opts.svgRefs?.unsafeStyleProps.get(opts.node) : undefined);
  const forbidAuthorStyle = rules.$forbidAuthorStyle === true;

  for (const [k, v] of Object.entries(rawProps)) {
    if (k.startsWith("$") || !isSafeVNodePropKey(k)) continue;
    // Component-agnostic universal `type="password"` gate: untrusted cards can never render password inputs.
    if (k === "type" && typeof v === "string" && v.toLowerCase() === "password") continue;
    if (k === "id") {
      if (!dropId && typeof v === "string") {
        const scoped = scopeElementId(prefix, v);
        if (scoped) setOwnProp(out, "id", scoped);
      }
      continue;
    }
    if (ID_LIST_HTML_ATTRS.has(k)) {
      if (!unseededSsr && typeof v === "string") {
        const scoped = scopeIdList(v, prefix);
        if (scoped) setOwnProp(out, k, scoped);
      }
      continue;
    }
    if (k === "style") {
      if (forbidAuthorStyle) continue;
      const res = sanitizeStyleObject(v, {
        scopePrefix: prefix,
        idScope,
        keyframes: opts.keyframes,
        allowLocalHash: !unseededSsr,
        shapeBudget: opts.shapeBudget,
      });
      if (res && !res.truncated) {
        if (dropStyleKeys) {
          for (const dk of dropStyleKeys) {
            delete res.style[dk];
            const ck = canonicalizeInlineStyleKey(dk)?.outKey;
            if (ck) delete res.style[ck];
          }
        }
        if (Object.keys(res.style).length > 0) setOwnProp(out, "style", res.style);
      }
      continue;
    }
    if (k === "className") {
      if (forbidAuthorStyle) continue;
      if (typeof v === "string") {
        const cls = sanitizeClassName(v, classOf);
        if (cls) setOwnProp(out, "className", cls);
      }
      continue;
    }
    if (PASSTHROUGH_URL_PROPS.has(k)) {
      if (opts.linksBlocked || typeof v !== "string" || !isSafeHttpUrl(v)) continue;
      setOwnProp(out, k, v);
      continue;
    }
    if (PASSTHROUGH_IMAGE_PROPS.has(k)) {
      if (typeof v === "string" && (inlineImage(v) !== undefined || (!opts.linksBlocked && isSafeHttpUrl(v)))) {
        setOwnProp(out, k, v);
      }
      continue;
    }
    if (k === "tabIndex") {
      if (v === 0 || v === -1) setOwnProp(out, k, v);
      continue;
    }
    const cloned = cloneBoundedJsonValue(v, { nodes: 0, chars: 0 }, 0);
    if (cloned !== undefined) setOwnProp(out, k, cloned);
  }
  return out;
}

