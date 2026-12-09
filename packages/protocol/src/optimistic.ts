/**
 * Sprout V2 Client-Side Optimistic Projection Engine.
 */
export { projectOptimisticSnapshot } from "./optimistic/project.js";
export { remapProvisionalItemId } from "./optimistic/validateRedacted.js";
export type { OptimisticProjection, RejectedLocalOp } from "./optimistic/validateRedacted.js";
