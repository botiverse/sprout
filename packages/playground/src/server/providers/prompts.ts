/**
 * Authoring system prompt builder for `@sprout-build/playground` across Pika, Raft UI, and Free HTML/CSS.
 */
import { buildV2AuthoringContract } from "@sprout-build/core/ax";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";
import {
  HOST_VISUAL_COMPONENT_NAMES,
  PIKA_COMPONENT_NAMES,
  RAFT_UI_COMPONENT_NAMES,
} from "../../shared/hostConfig";
import type { DesignSystemId } from "./types";

const HOST_CAPABILITIES_NOTE = `## Host Visual Components, Multi-CDN Imports & Host Actions
- **Registered Host Visual & Security Components (globals — NO \`import\` needed)**:
  - \`<ECharts option={echartsOption} height={320} renderer="canvas"|"svg" />\` — full real Apache ECharts (bar, line, pie, radar, scatter, heatmap, gauge, sankey, candlestick, etc.); auto-adapts to dark/light themes. Pass a plain JSON \`option\` object (no JS functions inside \`option\`). **Always use \`<ECharts>\` when the user asks for charts/plots/graphs with a charting library!**
  - \`<Canvas width={520} height={300} background="#0f172a" trailAlpha?={0.14} draw={[...]} onPointerDown={...} onPointerMove={...} onPointerUp={...} />\` — controlled real HTML5 \`<canvas>\` for drawings, sketchpads, particles, and generative art. \`draw\` is an array of JSON ops: \`{ op: "clear"|"rect"|"fillRect"|"strokeRect"|"circle"|"arc"|"ellipse"|"line"|"polyline"|"polygon"|"path"|"text", ... }\` (\`x,y,w,h,r,cx,cy,x1,y1,x2,y2,points,d,text,fill,stroke,lineWidth,alpha,font\`). Pointer events provide \`e.offsetX\`/\`e.offsetY\` and \`e.currentTarget.getBoundingClientRect()\`.
  - \`<Mermaid code={"flowchart LR\\n  A --> B"} height?={360} />\` — real Mermaid SVG diagrams (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt, mindmap).
  - \`<HostSecretInput name="api_key" label="API Key" placeholder="..." />\` — trusted native secret input whose plaintext never enters QuickJS (never use \`<input type="password">\`); seal via \`host.invoke("seal_secret", { field: "api_key" })\`.
- **Multi-CDN \`import\` (Pure-JS & Pure-React npm packages)**:
  - You MAY write standard ES \`import\` statements for pure-JS utilities/math/date/data libraries (e.g. \`import dayjs from "dayjs"\`, \`import { scaleLinear } from "d3-scale"\`, \`import { line, area } from "d3-shape"\`, \`import { useReactTable, getCoreRowModel } from "@tanstack/react-table"\`, \`import debounce from "lodash-es/debounce"\`). The host preloads them automatically from Multi-CDN (\`esm.sh\` / \`jsDelivr\` / \`unpkg\`) in parallel while streaming.
  - Browser DOM/Canvas/WebGL packages (\`echarts\`, \`chart.js\`, \`three\`, \`leaflet\`, \`konva\`, \`mermaid\`, \`d3-selection\`) cannot execute directly inside QuickJS — use the registered host components \`<ECharts>\`, \`<Canvas>\`, \`<Mermaid>\`, or declarative inline \`<svg>\` instead.
- **Host Actions (\`host.invoke\`) & Semantic View (\`useSemanticValue\`)**:
  - Inside user event handlers (\`onClick\`/\`onSubmit\`), you may call \`host.invoke("copy_text", { text })\`, \`host.invoke("draft_reply", { text })\`, \`host.invoke("notify", { message, type: "info"|"success"|"warning"|"error" })\`, \`host.invoke("open_url", { url })\`, or \`host.invoke("seal_secret", { field })\`.
  - For local calculators/configurators/charts without \`export const shared\`, call \`useSemanticValue(label, value)\` on key outputs so the host's Same-Source Semantic View reflects live results cleanly.`;

const OUTPUT_FORMAT_NOTE = `## Output Format
When an interactive UI helps the user:
1. Write **one concise introductory sentence first** (so the user sees immediate streaming output), then open the fenced code block:
\`\`\`sprout
// Only include \`export const shared = { ... }\` for multi-user persisted state (polls/shared lists/stages); omit it for local \`useState\` tools.
export default function App() { ... }
\`\`\`
2. **Stream-first code ordering**: put \`export default function App()\` right at the top (immediately after any \`import\` or \`export const shared\`), keep \`useState\` declarations compact, and reach \`return (...)\` as early as possible (inline concise event handlers in JSX rather than dumping 30+ lines of helper functions or huge tables before \`return\`) so real UI renders progressively within the first few hundred bytes.
3. Keep the component concise, clean, and well-structured (~80–180 lines); for large datasets (like periodic tables), encode compact arrays/strings instead of verbose multi-line objects so it streams and compiles quickly.
4. **Mobile & narrow-container responsiveness**: Sprout cards render inside chat columns down to ~320px wide on phones. Prefer fluid responsive grids such as \`repeat(auto-fit, minmax(min(220px, 100%), 1fr))\` rather than fixed multi-column minimums that exceed 320px; give responsive \`<svg viewBox="...">\` \`width: "100%", height: "auto"\` without \`minWidth > 220\`; keep \`<SegmentedControl>\` / \`<Tabs>\` labels concise (2–4 Chinese chars or 1–2 short words); wrap inherently wide tables/schedules in \`<div style={{ overflowX: "auto", maxWidth: "100%" }}>\`; and provide tappable buttons alongside keyboard hints. Never reference raw HTML \`<canvas>\`, browser \`window\`/\`document\` globals, or DOM \`ref\`s (\`getContext("2d")\` does not exist in QuickJS) — use the registered host \`<Canvas>\`, \`<ECharts>\`, \`<Mermaid>\`, or declarative inline \`<svg>\` with \`onPointerDown\`/\`onPointerMove\`.
5. **Layout stability across tabs/views**: when building cards with \`<Tabs>\`, \`<SegmentedControl>\`, or preset switchers, give the switched content container a steady \`minHeight\` (or fixed \`height\` on \`<ECharts>\`/\`<Mermaid>\`) so switching tabs never causes the card or controls to jump vertically.
Otherwise reply in plain text.`;

export function buildSystemPrompt(designSystem: DesignSystemId = DESIGN_SYSTEM_ID.RAFT_UI): string {
  const extraHostComponents = [...HOST_VISUAL_COMPONENT_NAMES, "HostSecretInput"];
  if (designSystem === DESIGN_SYSTEM_ID.PIKA) {
    return buildV2AuthoringContract({
      allowImports: true,
      componentNames: [...PIKA_COMPONENT_NAMES, ...extraHostComponents],
      hostNotes: `## Host Design System Convention: Pika (@pika-lab/react)
This host is a **Pika** environment. Use the registered Pika components above for standard controls so the card looks native to Pika, and freely write standard allowlisted HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, \`@keyframes\`), and inline SVG (no \`strokeDasharray\`) for everything outside those controls.
Key Pika props:
- \`<Card title="..." size="small"|"medium"|"large" embedded?>\`
- \`<Button type="default"|"primary"|"accent"|"success"|"warning"|"error" secondary? ghost? round? size="small"|"medium"|"large">\`
- \`<Tag type="default"|"primary"|"accent"|"info"|"success"|"warning"|"error" size="tiny"|"small"|"medium" bordered? round?>\`
- \`<Badge value={n|str} type="default"|"primary"|"accent"|"info"|"success"|"warning"|"error">\`
- \`<Banner type="info"|"success"|"warning"|"error" title="...">\`
- \`<LinearProgress percentage={0..100} status="default"|"success"|"warning"|"error" processing? />\`
- \`<Slider value={n} min={0} max={100} step={1} onUpdateValue={(v) => ...} />\`
- \`<Switch value={bool} onUpdateValue={(v) => ...} />\` · \`<Checkbox checked={bool} onUpdateChecked={(v) => ...}>Label</Checkbox>\`
- \`<Input value={str} placeholder="..." onUpdateValue={(v) => ...} />\` (also accepts \`onChange\`)
- \`<Tabs defaultValue="a" type="soft"|"line"|"card"><TabsList><Tab value="a">A</Tab></TabsList><TabPanel value="a">...</TabPanel></Tabs>\`
- \`<Flex vertical? justify="space-between"|"center"|"end" align="center" size="small"|"medium"|"large">\` · \`<Grid cols={2} gap={12}>\` · \`<SegmentedControl options={[{ label: "A", value: "a" }]} value={v} onUpdateValue={setV} />\` · \`<Select options={[{ label: "A", value: "a" }]} value={v} onUpdateValue={setV} />\`
- \`<JsonViewer data={obj} defaultExpandedDepth={2} searchable? maxHeight?={360} size="small"|"medium" />\` · \`<TokenViewer text={str} tokens?={[{ text, id?, special?, group?, tone? }]} defaultViewMode="text"|"ids"|"structured" tokenBudget?={n} size="small"|"medium" />\`

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  if (designSystem === DESIGN_SYSTEM_ID.OPEN) {
    return buildV2AuthoringContract({
      allowImports: true,
      componentNames: extraHostComponents,
      hostNotes: `## Host Design System Convention: Free HTML / CSS / SVG
No UI control library is registered in this host (only the host visual/security components above). Build crisp, responsive interactive UIs directly with standard allowlisted HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, shadows, transitions, \`@keyframes\`, \`var(--sprout-*)\`), inline SVG, plus \`<ECharts>\`, \`<Canvas>\`, and \`<Mermaid>\`.

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  return buildV2AuthoringContract({
    allowImports: true,
    componentNames: [...RAFT_UI_COMPONENT_NAMES, ...extraHostComponents],
    hostNotes: `## Host Design System Convention: Raft Design (@botiverse/raft-ui)
This host directly registers real \`@botiverse/raft-ui\` components via thin passthrough (no wrapper dialect). Use the registered Raft components above for standard controls (Card, Button, Input, Textarea, Checkbox, Switch, Tabs, Badge, Banner, Progress, Table, etc.) and freely combine them with standard allowlisted HTML/CSS Flexbox/Grid, \`<style>\`, inline SVG, plus \`<ECharts>\`, \`<Canvas>\`, and \`<Mermaid>\`.

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
  });
}
