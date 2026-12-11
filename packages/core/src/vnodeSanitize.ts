/**
 * Strict Sprout V2 VNode sanitizer backed by `@sprout-build/protocol` public allowlists.
 */
export { MAX_FRAME_TEXT_CHARS, MAX_VNODE_TEXT_LENGTH } from "./sanitize/types.js";
export type { V2SanitizeOptions, V2SurfaceFrame } from "./sanitize/types.js";
export { sanitizeV2Frame, toStaticTreeSnapshot } from "./sanitize/tree.js";
