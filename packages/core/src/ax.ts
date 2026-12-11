/**
 * Host-agnostic Agent Experience (AX) primitives for Sprout (zero QuickJS dependencies).
 */
export { SPROUT_WORKLOAD_LIMITS, formatWorkloadLimitsTable } from "./limits.js";
export type { SproutWorkloadLimits } from "./limits.js";
export {
  CONTRACT_B0,
  CONTRACT_B1,
  CONTRACT_B2,
  CONTRACT_B3,
  CONTRACT_V2_B0,
  CONTRACT_V2_B2,
  CONTRACT_V2_B3,
  buildAuthoringContract,
  buildHostComponentsContract,
  buildHostContract,
  buildV2AuthoringContract,
  measureContract,
} from "./ax/contracts.js";
export type {
  AuthoringContractOptions,
  ContractMetrics,
  HostActionSpec,
  HostManifest,
} from "./ax/contracts.js";
export {
  BLOCKING_DIAGNOSTIC_CODES,
  DEFAULT_RESUBMIT_HINT,
  FUNCTIONAL_GROUP_B_CODES,
  SECURITY_STRIP_CODES,
  requiresDiagnosticAction,
  suggestClosest,
} from "./ax/diagnosticTables.js";
export type {
  DiagnosticErrorInfo,
  DiagnosticsInput,
  FormatDiagnosticsOptions,
} from "./ax/diagnosticTables.js";
export { formatDiagnosticsForAgent } from "./ax/diagnostics.js";
export { formatSurfaceInbound } from "./ax/inbound.js";
export type {
  SurfaceDataEntry,
  SurfaceInboundInput,
  SurfaceLifecycleState,
  SurfaceSubmitItem,
} from "./ax/inbound.js";
export { extractSemanticView, formatSemanticView } from "./ax/semanticView.js";
export type {
  ExtractSemanticViewOptions,
  SemanticStateProjection,
  SemanticView,
  SemanticViewMode,
} from "./ax/semanticView.js";
