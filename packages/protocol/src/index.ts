export * from "./constants.js";
export * from "./types.js";
export {
  compareOrderKeys,
  generateOrderKey,
  generateSequentialOrderKeys,
  validateOrderKey,
} from "./fractionalIndex.js";
export {
  canonicalJsonStringify,
  compareCodePoints,
  countCodePoints,
  encodeCanonicalJsonString,
  escapeCanonicalChars,
  formatCanonicalNumber,
  formatCanonicalPrimitive,
  hasLoneSurrogate,
  isSafeInt,
  isValidScalarValue,
  truncateByCodePoints,
  utf8ByteLength,
  validateObjectValue,
} from "./value.js";
export {
  createInitialSnapshot,
  getLockedStates,
  isTransitionIrreversible,
  resolveAdvanceWakeState,
  validateSharedSchema,
  validateWakeRules,
} from "./schema.js";
export { validateSchemaUpgrade } from "./upgrade.js";
export {
  applyOrderedListPlacement,
  applySharedOp,
  canWrite,
  toWireOp,
  validateRequestEnvelope,
} from "./reducer.js";
export type { EnvelopeValidationResult, OrderedListPlacement } from "./reducer.js";
export { projectOptimisticSnapshot } from "./optimistic.js";
export type { OptimisticProjection, RejectedLocalOp } from "./optimistic.js";
export {
  hasPersonalizedVisibility,
  projectEventForViewer,
  projectSnapshotForViewer,
} from "./visibility.js";
export {
  escapeSingleLineText,
  formatSharedStateForAgent,
  renderPlainTextFallback,
} from "./fallback.js";
export type { FallbackOptions } from "./fallback.js";
export {
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_CHILD_TAGS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_VNODE_PROPS,
  MAX_VNODE_KEYS_PER_MAP,
  collectVNodeIds,
  compareCatalogVersions,
  computeSourceHash,
  extractSlotNames,
  isSafeHttpUrl,
  isSafeSvgPaintValue,
  isSafeVNodePropKey,
  snapshotVNodeTree,
  validateVNodeTree,
} from "./vnode.js";
export type { CatalogVersionComparison, VNodeLimits } from "./vnode.js";
