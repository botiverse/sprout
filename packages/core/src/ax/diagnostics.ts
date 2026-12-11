import {
  ALLOWED_HTML_ATTRS,
  ALLOWED_HTML_TAGS,
  ALLOWED_INPUT_TYPES,
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_TAGS,
} from "@sprout-build/protocol/vnode";
import { SPROUT_WORKLOAD_LIMITS } from "../limits.js";
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES } from "../types.js";
import {
  BLOCKING_DIAGNOSTIC_CODES,
  COMMON_REACT_EVENTS,
  DEFAULT_RESUBMIT_HINT,
  DIAGNOSTIC_PRIORITY,
  DOCS_HINT_CODES,
  JSX_EVENT_ATTR_ALIASES,
  JSX_HTML_ATTR_ALIASES,
  JSX_SVG_PROP_ALIASES,
  MAX_FORMAT_DIAGNOSTICS,
  MAX_REPORTED_MATCH_LINES,
  MAX_SOURCE_LOCATE_DIAGNOSTICS,
  SECURITY_STRIP_CODES,
  extractExplicitLineCol,
  firstLineOf,
  formatLocation,
  locationSortCol,
  locationSortLine,
  requiresDiagnosticAction,
  singleLine,
  suggestClosest,
} from "./diagnosticTables.js";
import type {
  DiagnosticLocation,
  DiagnosticsInput,
  FormatDiagnosticsOptions,
  RawDiagEntry,
} from "./diagnosticTables.js";
import {
  camelToKebab,
  formatSharedSchemaFix,
  formatSourceExcerpt,
  locateDiagnosticLines,
} from "./sourceLocate.js";

function formatSingleDiagnostic(
  entry: RawDiagEntry,
  options: FormatDiagnosticsOptions,
  sourceLines: readonly string[],
  location: DiagnosticLocation,
): string {
  const msg = firstLineOf(entry.message);
  const showSnippet = sourceLines.length > 0 && options.includeSourceSnippets !== false;
  const loc = formatLocation(location);
  const snippet = showSnippet ? formatSourceExcerpt(sourceLines, location) : "";

  switch (entry.code) {
    case "COMPILE_ERROR": {
      let cleanMsg = msg;
      const posMatch = /\s*\((\d+):(\d+)\)\s*$/.exec(cleanMsg);
      if (posMatch) {
        cleanMsg = cleanMsg.slice(0, posMatch.index).trim();
      }
      const header = `- [COMPILE_ERROR]${loc} ${cleanMsg || "syntax error"}${snippet}`;
      // Only attach a deterministic Fix for explicit import/budget/size errors; never guess syntax-error causes.
      if (/\bimport\b/i.test(cleanMsg)) {
        return `${header}\n  Fix: remove all import statements; React hooks, host, and registered components are globals.`;
      }
      if (/compile budget exceeded/i.test(cleanMsg)) {
        return `${header}\n  Fix: simplify deeply nested TypeScript types or oversized expressions.`;
      }
      if (/exceeds maximum allowed length/i.test(cleanMsg)) {
        return `${header}\n  Fix: keep component source compact and within the source size limit.`;
      }
      return header;
    }

    case "SHARED_SCHEMA_ERROR": {
      const clean = singleLine(msg) || "invalid static declaration";
      return `- [SHARED_SCHEMA_ERROR]${loc} ${clean}${snippet}\n  Fix: ${formatSharedSchemaFix(clean)}`;
    }

    case "DECLARATION_AFTER_HEADER": {
      return `- [DECLARATION_AFTER_HEADER]${loc} ${singleLine(msg) || "static declaration placed after runtime statements and ignored."}${snippet}\n  Fix: move \`export const shared\`, \`wake\`, and \`fallbackTemplate\` to the very top of the file (only comments and \`type\`/\`interface\` declarations may precede them).`;
    }

    case "RUNTIME_ERROR": {
      const header = `- [RUNTIME_ERROR]${loc} ${msg || "runtime error"}${snippet}`;
      if (/import is not supported|tried to import/i.test(msg)) {
        return `${header}\n  Fix: remove all import statements; React hooks, host, and registered components are globals.`;
      }
      if (/no root component|waiting for default export|default export/i.test(msg)) {
        return `${header}\n  Fix: export one root component with \`export default function App() { ... }\`.`;
      }
      const unknownShared = /Unknown shared state "([^"]+)"/.exec(msg)?.[1];
      if (unknownShared) {
        const inlineDeclared = /Declared:\s*([^.]+)\./.exec(msg)?.[1]
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean) ?? [];
        const declaredSet = new Set<string>([
          ...(options.sharedNames ?? []).map((s) => s.trim()).filter(Boolean),
          ...inlineDeclared,
        ]);
        const declared = [...declaredSet];
        const cand = suggestClosest(unknownShared, declared);
        if (cand) {
          return `${header}\n  Fix: change \`useShared("${unknownShared}")\` to \`useShared("${cand}")\`.`;
        }
        if (declared.length > 0) {
          return `${header}\n  Fix: declare "${unknownShared}" in \`export const shared\` at the top of the file, or use a declared state: ${declared.join(", ")}.`;
        }
        return `${header}\n  Fix: declare "${unknownShared}" in \`export const shared = { ${unknownShared}: { ... } }\` at the top of the file.`;
      }
      if (/\buseSharedState\b/.test(msg)) {
        return `${header}\n  Fix: \`useSharedState\` was removed in Sprout V2; declare \`export const shared = { ... }\` at the top of the file and call \`useShared(name)\`.`;
      }
      if (/host\.chat\.send|chat\.send/i.test(msg)) {
        return `${header}\n  Fix: \`host.chat.send\` was removed in Sprout V2; use \`useShared(name)\` (with \`export const wake\` if needed) or \`host.chat.draft(text)\`.`;
      }
      if (/Hooks can only be called inside a component/i.test(msg)) {
        return `${header}\n  Fix: call React hooks and \`useShared\` at the top level of your component function, not inside callbacks or conditions.`;
      }
      return header;
    }

    case "DOM_API_UNSUPPORTED": {
      const comps = (options.componentNames ?? []).map((c) => c.trim()).filter(Boolean);
      const compHint = comps.length > 0 ? ` Registered host components: ${comps.join(", ")}.` : "";
      return `- [DOM_API_UNSUPPORTED]${loc} ${msg || "browser DOM/Canvas/WebGL API is unavailable in QuickJS."}${snippet}\n  Fix: remove browser DOM/Canvas/WebGL dependencies; build with pure JSX/SVG/CSS or a registered host component.${compHint}`;
    }

    case "MODULE_LOAD_ERROR": {
      return `- [MODULE_LOAD_ERROR]${loc} ${msg || "module could not be loaded."}${snippet}\n  Fix: use a host-allowed pure-JS package specifier or implement the logic inline without unsupported imports.`;
    }

    case "INTERRUPTED": {
      if (/memory limit exceeded/i.test(msg)) {
        return `- [INTERRUPTED]${loc} execution exceeded sandbox memory limit.${snippet}\n  Fix: remove large buffers, oversized string repeats, or unbounded object/array allocations.`;
      }
      const tickMatch = /(\d+)\s*ticks/i.exec(msg);
      if (tickMatch) {
        return `- [INTERRUPTED]${loc} execution exceeded ${tickMatch[1]!} deterministic CPU ticks.${snippet}\n  Fix: remove infinite loops or unbounded recursion/re-renders.`;
      }
      const msMatch = /(\d+)\s*ms/i.exec(msg);
      const budgetMs = msMatch ? Number(msMatch[1]) : (options.budgetMs ?? 50);
      return `- [INTERRUPTED]${loc} execution exceeded ${budgetMs}ms CPU limit.${snippet}\n  Fix: remove infinite loops or unbounded recursion/re-renders.`;
    }

    case "ORIGIN_DENIED": {
      let what = "host action";
      let origin = "render";
      const streamingMatch = /^(.+?)\s+(?:is|are)\s+disabled while streaming/i.exec(msg);
      const deniedMatch = /^([^\s(]+)(?:\s*\([^)]*\))?\s+denied outside user event \(origin:\s*([^)]+)\)/i.exec(msg);
      const preformattedMatch = /^(.+?)\s+blocked during\s+([^\s(]+)/i.exec(msg);

      if (streamingMatch) {
        what = streamingMatch[1]!.trim();
        origin = "streaming";
      } else if (deniedMatch) {
        what = deniedMatch[1]!.trim();
        origin = deniedMatch[2]!.trim();
      } else if (preformattedMatch) {
        what = preformattedMatch[1]!.trim();
        origin = preformattedMatch[2]!.trim();
      }

      if (/^sharedState$/i.test(what) || /^shared state writes?$/i.test(what)) {
        what = "useShared write";
      }
      return `- [ORIGIN_DENIED]${loc} ${what} blocked during ${origin} (only allowed inside user event handlers).${snippet}\n  Fix: move ${what} into an \`onClick\`, \`onSubmit\`, or \`onChange\` handler.`;
    }

    case "UNSUPPORTED_COMPONENT": {
      const tagMatch = /<([A-Za-z][A-Za-z0-9]*)>/.exec(msg);
      const tag = tagMatch ? tagMatch[1]! : "Component";
      const comps = (options.componentNames ?? []).map((c) => c.trim()).filter(Boolean);
      const lower = tag.toLowerCase();
      const closestComp = comps.length > 0 ? suggestClosest(tag, comps) : null;
      let fix: string;
      if (closestComp) {
        fix = `replace <${tag}> with <${closestComp}>.`;
      } else if (ALLOWED_HTML_TAGS.has(lower) || CONTROLLED_SVG_TAGS.has(lower)) {
        fix = `replace <${tag}> with lowercase <${lower}> (HTML/SVG tags must be lowercase).`;
      } else if (comps.length > 0) {
        fix = `replace <${tag}> with standard HTML/SVG, or use a registered component: ${comps.join(", ")}.`;
      } else {
        fix = `replace <${tag}> with standard HTML/SVG or define ${tag} in this file.`;
      }
      return `- [UNSUPPORTED_COMPONENT]${loc} <${tag}> replaced with fallback notice (not registered in this host).${snippet}\n  Fix: ${fix}`;
    }

    case "TAG_BLOCKED": {
      const inputTypeMatch = /<input\s+type="([^"]+)"/i.exec(msg);
      if (inputTypeMatch) {
        const badType = inputTypeMatch[1]!;
        const allowedTypes = [...ALLOWED_INPUT_TYPES].join(", ");
        const extra = badType.toLowerCase() === "password"
          ? "password inputs are blocked for security; "
          : "";
        return `- [TAG_BLOCKED]${loc} <input type="${badType}"> stripped (disallowed input type).${snippet}\n  Fix: ${extra}use an allowed input type: ${allowedTypes}.`;
      }

      const parentMatch = /<([A-Za-z][A-Za-z0-9]*)>\s+outside required (parent|ancestor)\s+\(([^)]+)\)/.exec(msg);
      if (parentMatch) {
        return `- [TAG_BLOCKED]${loc} <${parentMatch[1]!}> stripped (outside required ${parentMatch[2]!}: ${parentMatch[3]!}).${snippet}\n  Fix: render <${parentMatch[1]!}> inside ${parentMatch[3]!}.`;
      }

      const hasRegisteredComponent = (name: string): boolean =>
        (options.componentNames?.includes(name) === true) ||
        Boolean(options.components && Object.hasOwn(options.components, name));

      const tagMatch = /<([A-Za-z][A-Za-z0-9]*)>/.exec(msg);
      if (tagMatch) {
        const tag = tagMatch[1]!;
        const lower = tag.toLowerCase();
        if (lower === "dialog") {
          const dialogFix = hasRegisteredComponent("Popover")
            ? "use <Popover> for anchored details or render content inline inside the card."
            : "render disclosure content inline inside the card (e.g. `<details>`/`<summary>` or a `useState`-toggled panel).";
          return `- [TAG_BLOCKED]${loc} <${tag}> stripped (modal dialogs are disallowed).${snippet}\n  Fix: ${dialogFix}`;
        }
        if (lower === "title") {
          const titleFix = hasRegisteredComponent("CardTitle")
            ? "move <title> inside <svg>, or use <h3> / <CardTitle> for card headings."
            : "move <title> inside <svg>, or use <h3> for card headings.";
          return `- [TAG_BLOCKED]${loc} <${tag}> stripped (only allowed inside <svg>).${snippet}\n  Fix: ${titleFix}`;
        }
        if (lower === "canvas") {
          const canvasFix = hasRegisteredComponent("Canvas")
            ? `use the registered host \`<Canvas width={520} height={300} draw={[...]} onPointerDown={...} onPointerMove={...} />\` component, or declarative inline \`<svg viewBox="0 0 520 300">\` (with \`e.currentTarget.getBoundingClientRect()\` / \`e.offsetX\` / \`e.offsetY\`).`
            : `replace <${tag}> with declarative inline \`<svg viewBox="0 0 520 300">\` rendered via \`useState\` + \`setInterval\`/\`requestAnimationFrame\`, using \`onPointerDown\`/\`onPointerMove\` and \`e.currentTarget.getBoundingClientRect()\` (or \`e.offsetX\`/\`e.offsetY\`) for interactive drawing.`;
          return `- [TAG_BLOCKED]${loc} <${tag}> stripped (QuickJS has no browser DOM or \`getContext("2d")\`).${snippet}\n  Fix: ${canvasFix}`;
        }
        if (lower === "script" || lower === "iframe" || lower === "object" || lower === "embed") {
          return `- [TAG_BLOCKED]${loc} <${tag}> stripped (disallowed element).${snippet}\n  Fix: remove <${tag}>; build interactive behavior with JSX and \`useState\`.`;
        }
        const cand = suggestClosest(tag, [...ALLOWED_HTML_TAGS, ...CONTROLLED_SVG_TAGS]);
        if (cand) {
          return `- [TAG_BLOCKED]${loc} <${tag}> stripped (not in HTML/SVG allowlist).${snippet}\n  Fix: replace <${tag}> with <${cand}>.`;
        }
        return `- [TAG_BLOCKED]${loc} <${tag}> stripped (disallowed element).${snippet}\n  Fix: remove <${tag}>; build interactive behavior with JSX and \`useState\`.`;
      }
      const fallback = singleLine(msg).replace(/\.+$/, "") || "disallowed element stripped";
      return `- [TAG_BLOCKED]${loc} ${fallback}.${snippet}\n  Fix: remove disallowed elements; build interactive behavior with JSX and \`useState\`.`;
    }

    case "PROP_DROPPED": {
      if (/duplicate element id/i.test(msg)) {
        return `- [PROP_DROPPED]${loc} ${singleLine(msg)}.${snippet}\n  Fix: make every \`id\` unique across the card (add a suffix inside loops).`;
      }
      if (/invalid or overlong id/i.test(msg)) {
        return `- [PROP_DROPPED]${loc} ${singleLine(msg)}.${snippet}\n  Fix: use a unique \`id\` matching \`[A-Za-z_][A-Za-z0-9_-]*\` (max 64 chars, never starting with \`ctl_\`).`;
      }
      const sanitizeMatch = /"([^"]+)"\s+on\s+<([A-Za-z][A-Za-z0-9]*)>/.exec(msg);
      const fnPropMatch = /<([A-Za-z][A-Za-z0-9]*)>:\s*function prop "([^"]+)"/.exec(msg);
      const prop = sanitizeMatch ? sanitizeMatch[1]! : fnPropMatch ? fnPropMatch[2]! : "prop";
      const tag = sanitizeMatch ? sanitizeMatch[2]! : fnPropMatch ? fnPropMatch[1]! : "element";
      const lowerProp = prop.toLowerCase();

      if (lowerProp === "popover" || lowerProp === "popovertarget" || lowerProp === "popovertargetaction") {
        const hasPopover =
          (options.componentNames?.includes("Popover") === true) ||
          Boolean(options.components && Object.hasOwn(options.components, "Popover"));
        const popoverFix = hasPopover
          ? `the \`${prop}\` attribute is not supported in a card; use the \`<Popover>\` component.`
          : `the \`${prop}\` attribute is not supported in a card; render inline disclosure content with \`useState\` or \`<details>\`.`;
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: ${popoverFix}`;
      }
      if (/disallowed event|forbidden event/i.test(msg)) {
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}> (disallowed lifecycle/capture event).${snippet}\n  Fix: remove \`${prop}\`; only explicit user events (\`onClick\`, \`onChange\`, \`onInput\`, \`onSubmit\`, \`onKeyDown\`, \`onFocus\`, \`onBlur\`) are supported.`;
      }
      if (
        lowerProp === "strokedasharray" ||
        lowerProp === "stroke-dasharray" ||
        lowerProp === "strokedashoffset" ||
        lowerProp === "stroke-dashoffset"
      ) {
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: SVG dashed strokes (\`strokeDasharray\`/\`strokeDashoffset\`) are disabled; use solid SVG strokes or HTML \`border-style: dashed\`.`;
      }
      if (fnPropMatch) {
        const evCand = JSX_EVENT_ATTR_ALIASES[lowerProp] ?? suggestClosest(prop, COMMON_REACT_EVENTS);
        if (evCand && evCand !== prop) {
          return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}> (non-event function prop).${snippet}\n  Fix: rename \`${prop}\` to \`${evCand}\` (only event handlers may be functions).`;
        }
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}> (non-event function prop).${snippet}\n  Fix: remove function prop \`${prop}\`; only event handlers (\`onClick\`, \`onChange\`, \`onSubmit\`, etc.) may be functions, and pass JSX via children or named slots.`;
      }

      // Lowercase DOM event attribute (e.g. `onclick="..."`) on HTML, SVG, or registered host components
      const eventAlias = JSX_EVENT_ATTR_ALIASES[lowerProp];
      if (eventAlias && eventAlias !== prop) {
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: rename \`${prop}\` to \`${eventAlias}\` and pass a function handler.`;
      }

      // HTML / SVG attribute alias & typo suggestions
      const isSvgTag = CONTROLLED_SVG_TAGS.has(tag);
      const attrAlias = isSvgTag ? JSX_SVG_PROP_ALIASES[lowerProp] : JSX_HTML_ATTR_ALIASES[lowerProp];
      if (attrAlias && attrAlias !== prop) {
        return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: rename \`${prop}\` to \`${attrAlias}\`.`;
      }
      if (/disallowed (HTML|SVG) (attribute|prop)/i.test(msg)) {
        const cand = suggestClosest(
          prop,
          isSvgTag ? ALLOWED_SVG_PROPS : [...ALLOWED_HTML_ATTRS, "className", "style", "id", "name", "htmlFor", "href", "src"],
        );
        if (cand) {
          return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: rename \`${prop}\` to \`${cand}\`.`;
        }
      }

      return `- [PROP_DROPPED]${loc} "${prop}" dropped on <${tag}>.${snippet}\n  Fix: omit \`dangerouslySetInnerHTML\`, \`srcDoc\`, \`formAction\`, dangerous URLs, and non-event function props.`;
    }

    case "RESOURCE_BLOCKED": {
      const targetMatch = /on\s+<([^>]+)>/.exec(msg);
      if (targetMatch) {
        return `- [RESOURCE_BLOCKED]${loc} external resource blocked on <${targetMatch[1]!}>.${snippet}\n  Fix: external URLs are not fetched; use inline SVG/CSS or omit remote media.`;
      }
      if (/host\.openLink/i.test(msg)) {
        return `- [RESOURCE_BLOCKED]${loc} external resource blocked on host.openLink.${snippet}\n  Fix: pass a valid \`https://\` URL to \`host.openLink\`.`;
      }
      if (/<use>/i.test(msg)) {
        return `- [RESOURCE_BLOCKED]${loc} external resource blocked on <use>.${snippet}\n  Fix: external URLs are not fetched; use local \`#id\` references or inline SVG.`;
      }
      return `- [RESOURCE_BLOCKED]${loc} external resource blocked (${singleLine(msg) || "disallowed URL"}).${snippet}\n  Fix: external URLs are not fetched; use inline SVG/CSS or omit remote media.`;
    }

    case "STYLE_DROPPED": {
      const propMatch = /in\s+"([^"]+)"/.exec(msg);
      const prop = propMatch ? propMatch[1]! : "style";
      const kebab = camelToKebab(prop).toLowerCase();
      if (kebab === "stroke-dasharray" || kebab === "stroke-dashoffset") {
        return `- [STYLE_DROPPED]${loc} unsafe CSS value dropped in "${prop}".${snippet}\n  Fix: SVG dashed strokes (\`stroke-dasharray\`/\`stroke-dashoffset\`) are disabled; use solid strokes or HTML \`border-style: dashed\`.`;
      }
      if (
        kebab === "clip-path" ||
        kebab === "-webkit-clip-path" ||
        kebab === "offset-path" ||
        kebab === "offset" ||
        kebab === "shape-outside"
      ) {
        return `- [STYLE_DROPPED]${loc} unsafe CSS value dropped in "${prop}".${snippet}\n  Fix: check one of two causes for \`${prop}\`: remove \`var()\`/\`attr()\`/\`env()\` from the shape value, or shorten literal \`path()\`/\`polygon()\` values to fit the 1,024-char card-wide budget.`;
      }
      return `- [STYLE_DROPPED]${loc} unsafe CSS value dropped in "${prop}".${snippet}\n  Fix: avoid \`@import\`, remote \`url(...)\`, or \`javascript:\`; use CSS colors, gradients, or inline SVG.`;
    }

    case "TREE_LIMIT": {
      if (/text content exceeded|stylesheet exceeded/i.test(msg)) {
        return `- [TREE_LIMIT]${loc} ${singleLine(msg)}.${snippet}\n  Fix: shorten rendered text or inline \`<style>\` blocks to fit within frame text limits.`;
      }
      if (/exceeded key limit/i.test(msg)) {
        return `- [TREE_LIMIT]${loc} ${singleLine(msg)}.${snippet}\n  Fix: reduce the number of props, events, or slots on a single element (max 256).`;
      }
      if (/event handler count exceeded/i.test(msg)) {
        return `- [TREE_LIMIT]${loc} ${singleLine(msg)}.${snippet}\n  Fix: paginate or simplify lists to stay within the event handler limit.`;
      }
      if (/SVG <use>|clipPath reference/i.test(msg)) {
        return `- [TREE_LIMIT]${loc} ${singleLine(msg)}.${snippet}\n  Fix: keep SVG \`<use>\` chains acyclic and within the ${SPROUT_WORKLOAD_LIMITS.maxSvgUseExpanded.toLocaleString("en-US")} expanded-geometry limit.`;
      }
      const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
      const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
      return `- [TREE_LIMIT]${loc} tree truncated (exceeded ${maxNodes} nodes or depth ${maxDepth}).${snippet}\n  Fix: paginate, filter, or summarize large lists.`;
    }

    case "RATE_LIMITED": {
      const clean = singleLine(msg).replace(/\.+$/, "");
      return `- [RATE_LIMITED]${loc} ${clean || "per-event host action limit exceeded"}.${snippet}\n  Fix: emit at most one host action or a bounded batch of \`useShared\` operations per user event.`;
    }

    case "DUPLICATE_KEY": {
      const keyMatch = /key\s+"([^"]*)"/i.exec(msg);
      const key = keyMatch ? keyMatch[1]! : "";
      return `- [DUPLICATE_KEY]${loc} duplicate sibling key "${key}" fell back to array index.${snippet}\n  Fix: give each sibling item a unique stable \`key\`.`;
    }
  }
}

export function formatDiagnosticsForAgent(
  input: DiagnosticsInput,
  options: FormatDiagnosticsOptions = {},
): string {
  const rawEntries: RawDiagEntry[] = [];

  if (input.error) {
    rawEntries.push({
      code: input.error.code,
      message: input.error.message,
      line: input.error.line,
      column: input.error.column,
    });
  }

  for (const diag of input.diagnostics ?? []) {
    // Avoid duplicating the primary `input.error` entry which SproutRuntime also appends to `diagnostics`.
    if (
      input.error &&
      diag.code === input.error.code &&
      diag.message === input.error.message
    ) {
      continue;
    }
    rawEntries.push({
      code: diag.code,
      message: diag.message,
      line: diag.line,
      column: diag.column,
    });
  }

  if (rawEntries.length === 0) return "";

  const codes = rawEntries.map((e) => e.code);
  const hasBlockingCode = codes.some((c) => BLOCKING_DIAGNOSTIC_CODES.has(c));
  const notRendered = input.rendered !== undefined
    ? !input.rendered
    : Boolean(input.error) || hasBlockingCode;

  // Cheap O(N) raw deduplication + severity/line ordering before any formatting or source scanning.
  const seenRaw = new Set<string>();
  const indexed: Array<{
    entry: RawDiagEntry;
    idx: number;
    priority: number;
    explicitLine?: number;
    explicitCol?: number;
  }> = [];

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const entry = rawEntries[idx]!;
    const { line: explicitLine, column: explicitCol } = extractExplicitLineCol(entry);
    const rawKey = `${entry.code}\0${firstLineOf(entry.message)}\0${explicitLine ?? ""}\0${explicitCol ?? ""}`;
    if (seenRaw.has(rawKey)) continue;
    seenRaw.add(rawKey);
    indexed.push({
      entry,
      idx,
      priority: DIAGNOSTIC_PRIORITY[entry.code] ?? 99,
      explicitLine,
      explicitCol,
    });
  }

  indexed.sort(
    (a, b) =>
      a.priority - b.priority ||
      (a.explicitLine ?? Number.POSITIVE_INFINITY) - (b.explicitLine ?? Number.POSITIVE_INFINITY) ||
      (a.explicitCol ?? Number.POSITIVE_INFINITY) - (b.explicitCol ?? Number.POSITIVE_INFINITY) ||
      a.idx - b.idx,
  );

  const maxItems = Math.max(1, options.maxItems ?? 5);
  const processLimit = Math.max(MAX_FORMAT_DIAGNOSTICS, maxItems);
  const candidates = indexed.slice(0, processLimit);
  const overflowCount = indexed.length - candidates.length;

  // Deduplicate formatted bodies without heuristic source scans (bounded to `processLimit`).
  const seenKey = new Set<string>();
  const uniqueItems: typeof candidates = [];
  for (const item of candidates) {
    const baseLoc: DiagnosticLocation =
      item.explicitLine !== undefined
        ? { kind: "exact", line: item.explicitLine, column: item.explicitCol }
        : { kind: "none" };
    const key = formatSingleDiagnostic(item.entry, options, [], baseLoc);
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    uniqueItems.push(item);
  }

  const shownItems = uniqueItems.slice(0, maxItems);
  const hiddenCount = uniqueItems.length - shownItems.length + overflowCount;

  // Resolve heuristic line locations and source excerpts ONLY for the final displayed items.
  const hasSource = typeof options.source === "string" && options.source.length > 0;
  const needSourceScan =
    hasSource &&
    shownItems.some(
      (item) => item.explicitLine === undefined || options.includeSourceSnippets !== false,
    );
  const sourceLines = needSourceScan
    ? options.source!.slice(0, SPROUT_WORKLOAD_LIMITS.maxSourceBytes).split(/\r?\n/)
    : [];

  let locateBudget = MAX_SOURCE_LOCATE_DIAGNOSTICS;
  const located = shownItems.map((item) => {
    let loc: DiagnosticLocation;
    if (item.explicitLine !== undefined) {
      loc = { kind: "exact", line: item.explicitLine, column: item.explicitCol };
    } else if (sourceLines.length > 0 && locateBudget > 0) {
      locateBudget--;
      const matches = locateDiagnosticLines(sourceLines, item.entry);
      if (matches.length === 1) {
        loc = { kind: "exact", line: matches[0]! };
      } else if (matches.length >= 2 && matches.length <= MAX_REPORTED_MATCH_LINES) {
        loc = { kind: "multiple", lines: matches };
      } else {
        loc = { kind: "none" };
      }
    } else {
      loc = { kind: "none" };
    }
    return { ...item, loc };
  });

  // Final display order: severity tier primary, ascending source line:col within each tier.
  located.sort(
    (a, b) =>
      a.priority - b.priority ||
      locationSortLine(a.loc) - locationSortLine(b.loc) ||
      locationSortCol(a.loc) - locationSortCol(b.loc) ||
      a.idx - b.idx,
  );

  const shown = located.map((item) =>
    formatSingleDiagnostic(item.entry, options, sourceLines, item.loc),
  );

  const lines: string[] = [
    notRendered ? "Not rendered:" : "Rendered, with changes:",
    ...shown,
  ];
  if (hiddenCount > 0) {
    lines.push(`... (${hiddenCount} more not shown)`);
  }

  if (options.docsHint && codes.some((c) => DOCS_HINT_CODES.has(c))) {
    const ref = singleLine(options.docsHint);
    if (ref) lines.push(`Reference: ${ref}`);
  }

  const needsMandatoryNext = notRendered || requiresDiagnosticAction(codes);
  const hasSecurityStrip = codes.some((c) => SECURITY_STRIP_CODES.has(c));
  const hint = options.resubmitHint ? singleLine(options.resubmitHint) : "";

  if (needsMandatoryNext) {
    lines.push(`Next: ${hint || DEFAULT_RESUBMIT_HINT}`);
  } else if (hasSecurityStrip && hint) {
    lines.push(`Next: ${hint}`);
  } else if (options.alwaysIncludeNext && hint) {
    lines.push(`Next: ${hint}`);
  }

  return lines.join("\n");
}
