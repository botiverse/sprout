// Canonical Sprout V2 `raft-ui@1` catalog exports
export {
  RAFT_UI_CATALOG_VERSION,
  RAFT_UI_V1_COMPONENT_NAMES,
  RAFT_UI_V1_POLICY,
} from "./policy";
export { RAFT_UI_V1_CATALOG, RAFT_UI_V1_COMPONENTS } from "./v2Components";
export {
  RaftUiHostChrome,
  RaftUiInlineConflict,
  RaftUiInlineRemoved,
} from "./hostChrome";
export {
  buildV2AgentGuide,
  EXAMPLE_V2_POLL,
  EXAMPLE_V2_CHECKLIST,
  // Legacy V1 guide exports retained temporarily until Phase 1D
  buildAgentGuide,
  EXAMPLE_COUNTER,
} from "./guide";
export type { GuideOptions } from "./guide";

// Legacy V1 catalog exports retained temporarily for @sprout/playground & evals/ax until Phase 1D
export { RAFT_UI_COMPONENTS, RAFT_UI_COMPONENT_NAMES } from "./components";
