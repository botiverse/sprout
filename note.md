# Sprout Design Notes & Product Philosophy

> Core architectural axioms for `botiverse/sprout`.

1. **Simple, Direct Core (`JSX → QuickJS mini-React → JSON Tree → Host Renderer`)**:
   - Sprout is a thin, fast bridge that compiles React/JSX (streaming or complete), executes it inside QuickJS with a minimal React runtime, sanitizes the resulting JSON tree against one clean security floor, and renders it natively.
   - Keep the core library small, readable, and free of host business logic or heavyweight distributed state middleware.

2. **Arbitrary Safe HTML, CSS & SVG First-Class**:
   - Agents can freely write any standard HTML, CSS (Flexbox, Grid, gradients, shadows, scoped `<style>`, `@keyframes`, media/container queries, CSS variables `--sprout-*`), SVG, and any host-registered React components.
   - Never trap UI authoring inside a tiny hardcoded CSS subset.

3. **Single Renderer Across Web & Mobile**:
   - Because arbitrary HTML/CSS requires a real layout engine, Sprout maintains one clean TypeScript core and React renderer: used directly on Web and embedded inside an offline, network-disabled sandboxed WebView on Android/iOS.
   - Static/historical cards render via `@sprout/react/tree` with zero QuickJS dependency.

4. **Hard Security Floor + Clean 2-Function Chat Bridge**:
   - Untrusted JSX never touches the DOM, network, cookies, or host storage; QuickJS enforces memory/stack/CPU interrupt budgets and primordial isolation.
   - Only real user event handlers (`origin === "event"`) may call `host.chat.draft(text)`, `host.chat.send({ text?, action?, data? })`, `host.openLink(url)`, or mutate `useSharedState`.
   - `host.chat.send` keeps `text` optional so quiet structured actions (votes, claims) never spam conversation timelines, and stays gated behind an out-of-sandbox host confirmation step.

5. **Host Owns Storage, Design System & Theme**:
   - Sprout never couples to Raft, PostgreSQL, or any specific backend. Shared state sync is a simple `(sharedState, onSharedStateChange)` callback boundary; light/dark theme switching resolves purely via CSS custom properties (`--sprout-*`) with zero QuickJS reruns.
