export * from "./constants.js";
export * from "./types.js";
export {
  compareOrderKeys,
  generateOrderKey,
  validateOrderKey,
} from "./fractionalIndex.js";
export {
  canonicalJsonStringify,
  countCodePoints,
  formatCanonicalNumber,
  formatCanonicalPrimitive,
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
export { applySharedOp, canWrite, toWireOp } from "./reducer.js";
export {
  projectOptimisticSnapshot,
  type OptimisticProjection,
  type RejectedLocalOp,
} from "./optimistic.js";
export {
  hasPersonalizedVisibility,
  projectEventForViewer,
  projectSnapshotForViewer,
} from "./visibility.js";
export {
  escapeSingleLineText,
  formatSharedStateForAgent,
  renderPlainTextFallback,
  type FallbackOptions,
} from "./fallback.js";
export {
  ALLOWED_SVG_PROPS,
  CONTROLLED_SVG_TAGS,
  FORBIDDEN_VNODE_PROPS,
  collectVNodeIds,
  extractSlotNames,
  isSafeHttpUrl,
  isSafeVNodePropKey,
  validateVNodeTree,
  type VNodeLimits,
} from "./vnode.js";
