/**
 * Canonical, deterministic Sprout workload limits shared across compiler,
 * QuickJS sandbox, VNode sanitizer, renderer, and Agent authoring contracts.
 *
 * Zero QuickJS or runtime dependencies so `@sprout-build/core`, `@sprout-build/core/ax`,
 * and host tooling can import one single source of truth.
 */

import {
  MAX_CSS_SHAPE_TOTAL_CHARS,
  MAX_FRAME_TEXT_CHARS,
  MAX_JSON_PROP_CHARS,
  MAX_JSON_PROP_DEPTH,
  MAX_JSON_PROP_NODES,
  MAX_SNAPSHOT_BYTES,
  MAX_STYLE_TEXT,
  MAX_SVG_USE_EXPANDED,
  MAX_TEXT_NODE_CHARS,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
  MAX_VNODE_KEYS_PER_MAP,
} from "@sprout-build/protocol";

export interface SproutWorkloadLimits {
  /** Max TSX/JSX source UTF-8 byte length (matches `@sprout-build/compiler` `MAX_SOURCE_BYTES`). */
  readonly maxSourceBytes: number;
  /** Max compiled JS output size in chars (matches `@sprout-build/compiler` `MAX_OUTPUT_CHARS`). */
  readonly maxOutputChars: number;
  /** Primary deterministic QuickJS CPU budget per render/dispatch/tick (~10,000 VM ops per tick). */
  readonly defaultInterruptTicks: number;
  /** Deterministic QuickJS CPU budget for initial runtime bootstrap (~10,000 VM ops per tick). */
  readonly startupInterruptTicks: number;
  /** Generous wall-clock safety backstop (ms) guarding C-level stalls when no explicit `budgetMs` is set. */
  readonly defaultWallBackstopMs: number;
  /** Per-card isolated QuickJS heap memory cap in bytes. */
  readonly defaultMemoryBytes: number;
  /** Per-card QuickJS call-stack cap in bytes. */
  readonly defaultMaxStackBytes: number;
  /** Max length allowed in native array ops (`join`/`flat`/`fill`/`sort`/`reverse`/`splice`/`concat`). */
  readonly maxNativeArrayOpLength: number;
  /** Max length allowed in native string expansion ops (`repeat`/`padStart`/`padEnd`). */
  readonly maxNativeStringOpLength: number;
  /** Max single ArrayBuffer / TypedArray byteLength inside guest code. */
  readonly maxSingleBufferBytes: number;
  /** Default LRU sandbox pool active QuickJS VM cap per timeline. */
  readonly defaultPoolMaxActive: number;
  /** Max VNodes emitted per rendered frame (matches `@sprout-build/protocol` `MAX_VNODE_COUNT`). */
  readonly maxVNodes: number;
  /** Max VNode tree nesting depth (matches `@sprout-build/protocol` `MAX_VNODE_DEPTH`). */
  readonly maxVNodeDepth: number;
  /** Max keys in any VNode `props`, `events`, or `slots` map (`MAX_VNODE_KEYS_PER_MAP`). */
  readonly maxVNodeKeysPerMap: number;
  /** Max registered event handlers per rendered frame. */
  readonly maxHandlers: number;
  /** Max concurrent timers (`setTimeout`/`setInterval`) per card. */
  readonly maxTimers: number;
  /** Max concurrent `requestAnimationFrame` callbacks per card. */
  readonly maxRafCallbacks: number;
  /** Max chars in a single text VNode. */
  readonly maxTextNodeChars: number;
  /** Max total text chars across one rendered frame. */
  readonly maxFrameTextChars: number;
  /** Max chars per `<style>` block (`MAX_STYLE_TEXT`). */
  readonly maxStyleTextChars: number;
  /** Max cumulative CSS shape literal chars (`clip-path`/`offset-path`/`shape-outside`). */
  readonly maxCssShapeTotalChars: number;
  /** Max expanded SVG `<use>` geometry cost (`MAX_SVG_USE_EXPANDED`). */
  readonly maxSvgUseExpanded: number;
  /** Max serialized JSON chars of host data (`hostData` / `useHostData()`), separate from the source budget. */
  readonly maxHostDataChars: number;
  /** Max serialized payload chars per `useShared` op envelope. */
  readonly maxSharedPayloadChars: number;
  /** Max UTF-8 bytes per CDN/mirror ES module. */
  readonly maxModuleBytes: number;
  /** Max cumulative UTF-8 bytes across all imported modules for a single card. */
  readonly maxTotalModuleBytes: number;
  /** Max distinct imported modules per card. */
  readonly maxModulesPerCard: number;
  /** Max nesting depth for bounded structured `"json"` component props. */
  readonly maxJsonPropDepth: number;
  /** Max total nodes for bounded structured `"json"` component props. */
  readonly maxJsonPropNodes: number;
  /** Max serialized chars for bounded structured `"json"` component props. */
  readonly maxJsonPropChars: number;
}

export const SPROUT_WORKLOAD_LIMITS: SproutWorkloadLimits = Object.freeze({
  maxSourceBytes: 512_000,
  maxOutputChars: 2_097_152,
  defaultInterruptTicks: 800,
  startupInterruptTicks: 8_000,
  defaultWallBackstopMs: 500,
  defaultMemoryBytes: 32 * 1024 * 1024,
  defaultMaxStackBytes: 256 * 1024,
  maxNativeArrayOpLength: 200_000,
  maxNativeStringOpLength: 4_194_304,
  maxSingleBufferBytes: 4 * 1024 * 1024,
  defaultPoolMaxActive: 8,
  maxVNodes: MAX_VNODE_COUNT,
  maxVNodeDepth: MAX_VNODE_DEPTH,
  maxVNodeKeysPerMap: MAX_VNODE_KEYS_PER_MAP,
  maxHandlers: 2_048,
  maxTimers: 64,
  maxRafCallbacks: 32,
  maxTextNodeChars: MAX_TEXT_NODE_CHARS,
  maxFrameTextChars: MAX_FRAME_TEXT_CHARS,
  maxStyleTextChars: MAX_STYLE_TEXT,
  maxCssShapeTotalChars: MAX_CSS_SHAPE_TOTAL_CHARS,
  maxSvgUseExpanded: MAX_SVG_USE_EXPANDED,
  maxHostDataChars: 1_048_576,
  maxSharedPayloadChars: MAX_SNAPSHOT_BYTES,
  maxModuleBytes: 512_000,
  maxTotalModuleBytes: 2_097_152,
  maxModulesPerCard: 32,
  maxJsonPropDepth: MAX_JSON_PROP_DEPTH,
  maxJsonPropNodes: MAX_JSON_PROP_NODES,
  maxJsonPropChars: MAX_JSON_PROP_CHARS,
});

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) return `${n / (1024 * 1024)} MiB`;
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024} KiB`;
  return `${n.toLocaleString("en-US")} B`;
}

/**
 * Formats the public deterministic workload limits contract for inclusion in
 * Agent system prompts or developer documentation.
 */
export function formatWorkloadLimitsTable(
  overrides: Partial<SproutWorkloadLimits> = {},
): string {
  const L: SproutWorkloadLimits = { ...SPROUT_WORKLOAD_LIMITS, ...overrides };
  return [
    "## Deterministic Workload Limits",
    `- Source size: <= ${fmtBytes(L.maxSourceBytes)} UTF-8`,
    `- Sandbox CPU budget: <= ${L.defaultInterruptTicks.toLocaleString("en-US")} interrupt ticks (~${(L.defaultInterruptTicks * 10_000).toLocaleString("en-US")} VM ops) per render/event`,
    `- Sandbox memory / stack: <= ${fmtBytes(L.defaultMemoryBytes)} heap, <= ${fmtBytes(L.defaultMaxStackBytes)} stack`,
    `- VNode tree: <= ${L.maxVNodes.toLocaleString("en-US")} nodes, depth <= ${L.maxVNodeDepth}, <= ${L.maxVNodeKeysPerMap} props/events/slots per node`,
    `- Handlers & timers: <= ${L.maxHandlers.toLocaleString("en-US")} event handlers, <= ${L.maxTimers} active timers`,
    `- Text & styles: <= ${L.maxTextNodeChars.toLocaleString("en-US")} chars/text node, <= ${L.maxFrameTextChars.toLocaleString("en-US")} chars/frame, <= ${L.maxStyleTextChars.toLocaleString("en-US")} chars/<style>, <= ${L.maxCssShapeTotalChars} chars CSS shape budget, <= ${L.maxSvgUseExpanded} SVG <use> cost`,
    `- Structured JSON component props: depth <= ${L.maxJsonPropDepth}, <= ${L.maxJsonPropNodes} nodes, <= ${L.maxJsonPropChars.toLocaleString("en-US")} chars`,
    `- Imported modules (when enabled by host): <= ${L.maxModulesPerCard} modules, <= ${fmtBytes(L.maxModuleBytes)}/module, <= ${fmtBytes(L.maxTotalModuleBytes)} total`,
  ].join("\n");
}
