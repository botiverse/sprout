/**
 * @genui/catalog-raft-ui: the raft-ui catalog (data), its React implementations for
 * @genui/renderer-react, and the agent guide generated from the catalog.
 * `@genui/catalog-raft-ui/catalog` is the data alone (no React, no raft-ui).
 */
export * from "./catalog";
export { RAFT_UI_RENDERERS, createRaftUiComponents } from "./components";
export type { RaftUiComponentsOptions } from "./components";
export { AGENT_GUIDE_EXAMPLE, ELEMENTS_END, ELEMENTS_START, REFERENCE_END, REFERENCE_START, agentGuide, componentReference, elementReference } from "./agentGuide";
export type { AgentGuideOptions } from "./agentGuide";
