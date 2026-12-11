# @sprout-build/core

Hardened QuickJS-WASM micro-React runtime, V2 VNode sanitizer, LRU `SandboxPool`, `SproutRuntime`, multi-CDN module resolver, self-check harness, and agent-experience (AX) diagnostics for Sprout V2.

## Entry Points

- `@sprout-build/core` — `initEngine`, `createSandbox`, `SandboxPool`, `SproutRuntime`, `sanitizeV2Frame`, `toStaticTreeSnapshot`, `ModuleResolver`, `selfCheckSprout`, and resource helpers.
- `@sprout-build/core/types` — Lightweight TypeScript type definitions (zero QuickJS runtime bytes).
- `@sprout-build/core/ax` — Agent-facing semantic view formatter (`formatSemanticView`) and diagnostic contracts (zero QuickJS runtime bytes).

## License

MIT — see [LICENSE](./LICENSE).
