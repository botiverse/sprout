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
} from "./guide";
export type { GuideOptions } from "./guide";
export { createRaftThinRegistry } from "./thinRegistry";
export type { RaftThinRegistryOptions } from "./thinRegistry";
