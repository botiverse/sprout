# @sprout/core

Hardened QuickJS-WASM micro-React runtime, V2 VNode sanitizer, LRU `SandboxPool`, `SproutRuntime`, multi-CDN module resolver, self-check harness, and agent-experience (AX) diagnostics for Sprout V2.

## Entry Points

- `@sprout/core` — `initEngine`, `createSandbox`, `SandboxPool`, `SproutRuntime`, `sanitizeV2Frame`, `toStaticTreeSnapshot`, `ModuleResolver`, `selfCheckSprout`, and resource helpers.
- `@sprout/core/types` — Lightweight TypeScript type definitions (zero QuickJS runtime bytes).
- `@sprout/core/ax` — Agent-facing semantic view formatter (`formatSemanticView`) and diagnostic contracts (zero QuickJS runtime bytes).

## License

MIT — see [LICENSE](./LICENSE).
