# Sprout Design Notes & Product Philosophy

> Recorded from product direction and iteration discussions in `#proj-frontend:cb9c70e0` (2026-11-13 – 2026-11-19) and `#proj-frontend:81ab37b9` (2026-11-22), authored by `@Artea`.
>
> This document captures the **why** and non-negotiable architectural axioms of Sprout so future contributors, host integrators, and reviewers do not accidentally drift the library away from its core identity.

---

## 1. Core Identity: Host-Guest Communication & Arbitrary Agent UI (Not JSON Render)

Sprout is **not** a passive JSON Render engine or a rule-based template renderer.

- **What Sprout actually provides**: a safe **communication and synchronous native rendering bridge** between a host environment (such as Raft) and **arbitrary UI + JavaScript interaction logic authored directly by an agent**.
- **Freedom of expression**: beyond registered host components, an agent can write arbitrary interactive UI — custom layout, SVG, animation, local state machines, client-side JavaScript logic, and (where enabled by the host) locked external ESM modules.
- **Why this matters**: passive schema/JSON renderers force every product interaction into a rigid, pre-enumerated template catalog. Sprout's differentiator is letting agents build genuinely interactive, stateful interfaces on the fly while still rendering natively inside the host's view tree.

---

## 2. Flexible, Consumer-Declared Design Systems (Not Hardcoded Rules)

Sprout core must remain **host-agnostic** and **design-system-agnostic**:

- **The consumer declares the design system**: a host consuming Sprout (e.g., Raft) can declare that agents should use a specific design system — such as `raft-design` / `raft-ui` and the host's native light/dark theme tokens — so generated interfaces blend naturally into the host application.
- **Alternative styles stay first-class**: the same consumer (or another consumer / surface) can equally ask agents to use a different design system or an expressive custom style. Styling choices belong to the consumer and prompt/profile contract, **not** hardcoded rule-based restrictions inside Sprout core.
- **Zero-rerun theming**: theme switching (light/dark, contrast) should resolve semantic theme roles in the host renderer without forcing guest code to re-execute or losing user input state.

---

## 3. Synchronous Native Rendering & Millisecond Performance Budget

- **No `iframe`, no ChatGPT-style async GenUI lag**:
  - Architecture: **Agent writes React/JSX → host-side tolerant compiler emits `createElement` calls → QuickJS executes synchronously (QuickJS-WASM on Web, QuickJS JNI on Kotlin/Android) → host renders natively (React on Web, Jetpack Compose on Android)**.
  - Parsing and JSX transformation stay **outside** QuickJS — doing AST work inside the interpreter is too expensive.
- **Dual delivery modes on one execution semantics**:
  - Must support both **streaming output** (DeepSeek-style token-by-token reveal where UI grows live alongside prose and remains interactive mid-stream) and **whole-message delivery** (such as Raft's message model).
  - **Tolerant streaming completion**: partial, syntactically incomplete JSX (e.g. `<A><B><C onCl`) must auto-close open tags / drop the incomplete tail and render `<A><B></B></A>` without crashing or shrinking the rendered tree. Speed and completion are the only goals of this pass.
- **Millisecond frame budget**:
  - Single-instance parse → compile → QuickJS execute → validate → tree output must stay in the **single-digit millisecond range** so first-screen synchronous rendering and mobile scrolling remain smooth without falling back to lazy-loading workarounds.
  - Optimize from first principles: incremental parsing, closed-subtree memoization (`cells`), and per-frame coalescing so per-chunk work scales with the newly arrived delta rather than total document size.

---

## 4. Security Boundary with Real Two-Way Host Communication

- **Isolation without crippling utility**:
  - Guest code is untrusted: no DOM access, no `window`/`document`/`fetch`/`localStorage`, no script injection, bounded CPU/memory/node/timer quotas, and layout containment so a hostile block can never escape its frame or freeze the host page.
  - At the same time, **a sandboxed UI that cannot communicate back to the host chat or let agents inspect updated user state is nearly useless**.
- **Explicit host capabilities & shared state**:
  - Shared state sync (`useSharedState` + CAS-fenced persistence) lets multiple viewers collaborate in real time and lets agents read the latest state and iterate on the interface.
  - Host interaction capabilities (`host.chat.draft`, `host.chat.reply`, `host.chat.submit`, scoped `chat.context`, native theme tokens) are explicitly granted by the host per surface, with host-owned confirmation and server-verified actor identity so guest code can never spoof privileged host actions.

---

## 5. First-Class AX (Agent Experience) & Coexistence with Host Surfaces

- **Do not break ordinary conversation**: adopting Sprout must never make agents forget how to send normal plain-text messages when a UI is unnecessary.
- **AX must be designed deliberately** (in close partnership with the AX team): authoring, error recovery, non-visual reading projections, and agent wakeups should be intuitive, minimal-context, and consistent across local and hosted agents.
- **Unified trajectory with host cards and Artifacts**: Sprout should coexist cleanly with — and provide a principled path to unify — existing host surfaces (prepare/approval/question cards, message cards, link cards, and Artifacts) while respecting strict trust-tier boundaries.

---

## 6. Library Boundaries & Long-Term Engineering Standards

- **Strict separation of library vs. consumer/demo**:
  - Sprout lives in its own standalone repository (`botiverse/sprout`) shared by Web (`packages/*`) and Mobile (`kotlin/*` embedded as an SDK into native apps).
  - Application concerns (conversation memory, model providers / OAR agent orchestration, Raft message IDs, sockets, `raft-ui` styling) stay **out of Sprout core packages**.
- **Real-device & chat-native validation**:
  - Demos and playgrounds (both Web and Android) should feel like real chat channels with a live streaming/non-streaming switch and real model execution, verified on real browsers and cloud Android devices — never left as half-finished prototypes.
- **Maintainer bar**:
  - Hold high standards on code quality, clean abstractions, cross-platform conformance vectors (TS ↔ Kotlin lockstep), reuse, and real measurements before shipping.
  - Record technical designs and design specs as Raft Artifacts for structured review.
