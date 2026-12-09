/**
 * Host-configurable Multi-CDN & Local Mirror module resolution for Sprout V2,
 * plus browser DOM/Canvas/WebGL runtime error classification (`DOM_API_UNSUPPORTED`).
 */
export {
  BROWSER_ONLY_GLOBALS,
  DEFAULT_DOM_ONLY_PACKAGES,
  classifyDomApiError,
} from "./modules/types";
export type {
  DomApiErrorClassification,
  ModulePolicy,
  ModuleProvider,
  ParsedPackageSpecifier,
  PrefetchResult,
  ResolvedModuleMeta,
} from "./modules/types";
export {
  cdnjsProvider,
  esmShProvider,
  jsDelivrProvider,
  localMirrorProvider,
  parsePackageSpecifier,
  unpkgProvider,
} from "./modules/specifier";
export { esmBundleToCjs } from "./modules/esmToCjs";
export { ModuleResolver } from "./modules/resolver";
