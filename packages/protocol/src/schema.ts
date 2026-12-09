/**
 * Sprout V2 Shared-State Schema Validation, Wake Rules, and Snapshot Lifecycle.
 */
export { validateSharedSchema } from "./schema/validateShared.js";
export { resolveAdvanceWakeState, validateWakeRules } from "./schema/validateWake.js";
export {
  createInitialSnapshot,
  getLockedStates,
  isStatePermanentlyLocked,
  isTransitionIrreversible,
} from "./schema/snapshot.js";
