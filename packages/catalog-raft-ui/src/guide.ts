/**
 * Concise LLM authoring guide for Sprout interactive UIs.
 * Teaches clean `host.chat.draft` / `host.chat.send` (optional text), `host.openLink`,
 * `useSharedState`, `useChatContext`, full HTML/CSS/SVG freedom, and optional Raft UI components.
 */

export interface GuideOptions {
  /** Component names registered in the host (omit for HTML/CSS/SVG-only guide). */
  componentNames?: readonly string[];
  /** Optional extra host-specific instructions (e.g. fence syntax or tool rules). */
  hostNotes?: string;
}

export const EXAMPLE_COUNTER = `export default function Counter() {
  const [count, setCount] = useSharedState("count", 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared Counter</CardTitle>
        <CardDescription>Synced across all viewers.</CardDescription>
      </CardHeader>
      <CardContent>
        <Row gap="sm" align="center">
          <Button variant="outline" onClick={() => setCount((n) => n - 1)}>-1</Button>
          <Badge variant="primary">{count}</Badge>
          <Button variant="primary" onClick={() => setCount((n) => n + 1)}>+1</Button>
          <Button variant="ghost" onClick={() => host.chat.send({ action: "summarize", data: { count } })}>
            Notify Agent
          </Button>
        </Row>
      </CardContent>
    </Card>
  );
}
`;

export function buildAgentGuide(options: GuideOptions = {}): string {
  const comps = options.componentNames ?? [];
  const componentSection = comps.length > 0
    ? `## Registered Host Components (Globals, No Imports)
${comps.join(", ")}

You may freely combine these components with **any standard HTML, CSS, and SVG** (including \`<style>\`, Flexbox, CSS Grid, gradients, shadows, transitions, \`@keyframes\`, and responsive media/container queries).`
    : `## Elements & Styling
Use **any standard HTML, CSS, and SVG** freely (including \`<style>\`, Flexbox, CSS Grid, gradients, shadows, transitions, \`@keyframes\`, and CSS variables).`;

  return `# Sprout Interactive UI Guide

Write a self-contained React component using \`export default function ...()\`.
Do NOT write \`import\` statements — React hooks, \`host\`, and registered components are globals.

## Hooks (Globals)
- \`useState\`, \`useReducer\`, \`useMemo\`, \`useCallback\`, \`useRef\`, \`useEffect\`
- \`useSharedState(key, initial)\` — JSON state shared across all viewers of this card (mutations allowed only inside user event handlers).
- \`useChatContext()\` — returns read-only text of the current message if enabled by the host, otherwise \`null\`.
- \`useReducedMotion()\` — returns \`true\` when the viewer prefers reduced motion.

## Host Communication (Inside User Event Handlers Only)
- \`host.chat.draft(text)\` — places a draft into the user's chat input so they can edit and decide whether to send (no confirmation dialog).
- \`host.chat.send({ text?, action?, data? })\` — submits to the chat/agent (host confirms before sending):
  - Include \`text\` ONLY when the user expects a visible message posted to the conversation.
  - Omit \`text\` and pass \`{ action, data }\` for quiet actions (votes, claims, status updates) so you don't spam the chat.
- \`host.openLink(url)\` — asks the host to open an \`https://\` link.

## Theme Tokens (Light & Dark Automatic)
Use CSS variables so light/dark theme switches work automatically without re-running code:
\`var(--sprout-fg)\`, \`var(--sprout-fg-muted)\`, \`var(--sprout-bg)\`, \`var(--sprout-bg-raised)\`, \`var(--sprout-border)\`, \`var(--sprout-accent)\`, \`var(--sprout-success)\`, \`var(--sprout-warning)\`, \`var(--sprout-danger)\`.

${componentSection}

## Safety Boundaries
- No network fetches, no \`<script>\`, no \`<iframe>\`, no \`dangerouslySetInnerHTML\`.
- External image URLs are blocked by default; use inline SVG or CSS for charts and graphics.
- \`setTimeout\`, \`setInterval\`, and \`requestAnimationFrame\` work for animations, but timers/effects/render bodies may only update local \`useState\`, never \`useSharedState\` or \`host.*\`.${options.hostNotes ? `\n\n${options.hostNotes}` : ""}`;
}
