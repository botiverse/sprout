/**
 * @genui/runtime: the guest runtime (a JS string evaluated inside QuickJS) and the web
 * host side on quickjs-emscripten (one runtime, one context per block).
 *
 * The guest runtime is ONE canonical asset for every host: `node scripts/build-guest.mjs`
 * writes the string SANDBOX_RUNTIME, byte for byte, to dist/guest-runtime.js with
 * dist/guest-runtime.manifest.json (version, sha256). The web host evaluates that same
 * string (GUEST_RUNTIME_SOURCE in sandbox.ts); GUEST_RUNTIME_INFO is its identity.
 */
export * from "./sandbox";
export * from "./tickBudget";
export { SANDBOX_RUNTIME } from "./sandboxRuntime";
export { GUEST_RUNTIME_INFO } from "./guestRuntimeInfo";
