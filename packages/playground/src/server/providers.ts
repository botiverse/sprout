/**
 * Pluggable LLM providers for @sprout/playground (Sprout V2):
 * - ScriptedProvider (deterministic, zero network — supports raft-ui, pika, and free HTML/CSS)
 * - AnthropicProvider (Messages API streaming)
 * - OarProvider (@botiverse/oar — Claude Code / Antigravity runtimes)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildV2AuthoringContract } from "@sprout/core/ax";
import type { SharedSnapshot } from "@sprout/protocol";

const RAFT_UI_CATALOG_VERSION = "raft-ui@1";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export function normalizeDesignSystem(raw: unknown): DesignSystemId {
  return raw === "raft-ui" || raw === "open" ? raw : "pika";
}

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string | null;
  readonly mock?: boolean;
}

/**
 * Locked-down CLI flags for OAR Claude sessions:
 * disables interactive bypass (`--dangerously-skip-permissions`) in favor of `dontAsk`
 * and strips every built-in tool (`--tools ""`) so public playground sessions are strictly text-only.
 */
export const OAR_CLAUDE_LOCKED_LAUNCH_ARGS = ["--permission-mode", "dontAsk", "--tools", ""] as const;

export const OAR_ANTIGRAVITY_SANDBOX_LAUNCH_ARGS = [
  "--sandbox",
  "--include-default-customizations=false",
] as const;

const OAR_NO_TOOLS_GUARD_TEXT =
  "STRICT PLAYGROUND RULE: You are a pure text and Sprout UI generator. Never call any tools, shell commands, file operations, or web searches. Reply directly with prose and optional ```sprout blocks only.";

export interface ProviderMessage {
  role: "user" | "assistant";
  content: string;
}

export interface WakeTurnContext {
  readonly surfaceId: string;
  readonly state: string;
  readonly summary: string;
  readonly inboundText: string;
  readonly actor: string;
}

export interface TurnContext {
  chatId?: string;
  messages: readonly ProviderMessage[];
  cardSnapshots: Readonly<Record<string, SharedSnapshot>>;
  designSystem: DesignSystemId;
  /** Optional model option id requested for this turn (validated by provider). */
  requestedModel?: string | null;
  wake?: WakeTurnContext;
  signal: AbortSignal;
  onChunk(text: string): void;
  /** Optional callback for live model reasoning/thinking deltas streamed prior to answer tokens. */
  onReasoning?(text: string): void;
  /** Invoked once the underlying runtime confirms the active provider & model id. */
  onModelResolved?(info: { provider: string; model: string | null }): void;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string | null;
  /** Selectable models exposed to the Playground UI and accepted as server-side overrides. */
  listModels?(): readonly ModelOption[];
  /** Validate and resolve a requested model option id; returns null if unsupported. */
  resolveModel?(requestedId?: string | null): { provider: string; model: string | null; id: string } | null;
  runTurn(ctx: TurnContext): Promise<void>;
  /** Optional hook invoked when a chat is deleted so providers can release pooled sessions. */
  releaseChat?(chatId: string): void;
  /** Optional cleanup hook invoked on server shutdown. */
  close?(): Promise<void>;
}

import {
  HOST_VISUAL_COMPONENT_NAMES,
  PIKA_COMPONENT_NAMES,
  RAFT_UI_COMPONENT_NAMES,
} from "../shared/hostConfig";
export { PIKA_COMPONENT_NAMES, RAFT_UI_COMPONENT_NAMES };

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
export const catalogVersion = "...";
// Only include \`export const shared = { ... }\` for multi-user persisted state (polls/shared lists/stages); omit it for local \`useState\` tools.
export default function App() { ... }
\`\`\`
2. Keep the component concise, clean, and well-structured (~80–180 lines); for large datasets (like periodic tables), encode compact arrays/strings instead of verbose multi-line objects so it streams and compiles quickly.
3. For wide grids/tables (e.g. 18-column periodic tables, schedules), wrap in \`<div style={{ overflowX: "auto", maxWidth: "100%" }}>\` or use fluid \`minmax(0, 1fr)\` columns so nothing clips horizontally. Never reference raw HTML \`<canvas>\`, browser \`window\`/\`document\` globals, or DOM \`ref\`s (\`getContext("2d")\` does not exist in QuickJS) — use the registered host \`<Canvas>\`, \`<ECharts>\`, \`<Mermaid>\`, or declarative inline \`<svg>\` with \`onPointerDown\`/\`onPointerMove\`.
Otherwise reply in plain text.`;

export function buildSystemPrompt(designSystem: DesignSystemId = "raft-ui"): string {
  const extraHostComponents = [...HOST_VISUAL_COMPONENT_NAMES, "HostSecretInput"];
  if (designSystem === "pika") {
    return buildV2AuthoringContract({
      allowImports: true,
      componentNames: [...PIKA_COMPONENT_NAMES, ...extraHostComponents],
      hostNotes: `## Host Design System Convention: Pika (@pika-lab/react, \`catalogVersion = "pika@1"\`)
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
- \`<Flex vertical? justify="space-between"|"center"|"end" align="center" size="small"|"medium"|"large">\` · \`<Grid cols={2} gap={12}>\` · \`<SegmentedControl options={[...]} value={v} onUpdateValue={setV} />\` · \`<Select options={[...]} value={v} onUpdateValue={setV} />\`

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  if (designSystem === "open") {
    return buildV2AuthoringContract({
      allowImports: true,
      componentNames: extraHostComponents,
      hostNotes: `## Host Design System Convention: Free HTML / CSS / SVG (\`catalogVersion = "open@1"\`)
No UI control library is registered in this host (only the host visual/security components above). Build crisp, responsive interactive UIs directly with standard allowlisted HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, shadows, transitions, \`@keyframes\`, \`var(--sprout-*)\`), inline SVG, plus \`<ECharts>\`, \`<Canvas>\`, and \`<Mermaid>\`.

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  return buildV2AuthoringContract({
    allowImports: true,
    componentNames: [...RAFT_UI_COMPONENT_NAMES, ...extraHostComponents],
    hostNotes: `## Host Design System Convention: Raft Design (@botiverse/raft-ui, \`catalogVersion = "${RAFT_UI_CATALOG_VERSION}"\`)
This host directly registers real \`@botiverse/raft-ui\` components via thin passthrough (no wrapper dialect). Use the registered Raft components above for standard controls (Card, Button, Input, Textarea, Checkbox, Switch, Tabs, Badge, Banner, Progress, Table, etc.) and freely combine them with standard allowlisted HTML/CSS Flexbox/Grid, \`<style>\`, inline SVG, plus \`<ECharts>\`, \`<Canvas>\`, and \`<Mermaid>\`.

${HOST_CAPABILITIES_NOTE}

${OUTPUT_FORMAT_NOTE}`,
  });
}

const CANNED_POLL_RAFT = `Here is an interactive shared V2 poll styled with **Raft Design** + custom CSS Grid bars:

\`\`\`sprout
export const catalogVersion = "${RAFT_UI_CATALOG_VERSION}";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Ramen", "Tacos", "Sushi"] },
    aggregate: "count",
    write: "channelMembers",
    read: "all",
  },
  phase: {
    kind: "stage",
    stages: ["open", "closed"],
    initial: "open",
    advance: { "open->closed": "author" },
    locks: { closed: ["vote"] },
  },
};
export const wake = [{ on: "advance", state: "phase", to: "closed" }];

export default function LunchPoll() {
  const vote = useShared("vote");
  const phase = useShared("phase");
  const options = ["Ramen", "Tacos", "Sushi"];
  const total = vote.total || 0;
  return (
    <div className="poll">
      <style>{\`
        .poll { display: grid; gap: 10px; font-family: system-ui, sans-serif; }
        .poll-row { display: grid; grid-template-columns: 90px 1fr auto; gap: 10px; align-items: center; }
        .bar-track { height: 10px; border-radius: 999px; background: var(--sprout-bg-raised); overflow: hidden; }
        .bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--sprout-accent), #8b5cf6); transition: width 240ms ease; }
      \`}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Team Lunch Poll</h3>
        <Badge variant="primary">{total} votes</Badge>
      </div>
      {options.map((name) => {
        const n = vote.counts?.[name] ?? 0;
        const pct = total > 0 ? Math.round((n / total) * 100) : 0;
        const chosen = vote.mine === name;
        return (
          <div key={name} className="poll-row">
            <strong>{name}</strong>
            <div className="bar-track"><div className="bar-fill" style={{ width: pct + "%" }} /></div>
            {vote.canWrite ? (
              <Button size="sm" variant={chosen ? "primary" : "outline"} onClick={() => vote.set(name)}>
                {chosen ? "Voted" : "Vote"} ({n})
              </Button>
            ) : (
              <Badge variant={chosen ? "primary" : "neutral"}>{n} ({pct}%)</Badge>
            )}
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <Button size="sm" variant="ghost" onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</Button>
        {phase.canAdvanceTo("closed") ? (
          <Button size="sm" variant="primary" onClick={() => phase.advance("closed")}>Close &amp; Summarize</Button>
        ) : null}
      </div>
    </div>
  );
}
\`\`\``;

const CANNED_POLL_PIKA = `Here is an interactive shared V2 poll styled with **Pika** (\`@pika-lab/react\`) components:

\`\`\`sprout
export const catalogVersion = "pika@1";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Ramen", "Tacos", "Sushi"] },
    aggregate: "count",
    write: "channelMembers",
    read: "all",
  },
  phase: {
    kind: "stage",
    stages: ["open", "closed"],
    initial: "open",
    advance: { "open->closed": "author" },
    locks: { closed: ["vote"] },
  },
};
export const wake = [{ on: "advance", state: "phase", to: "closed" }];

export default function PikaLunchPoll() {
  const vote = useShared("vote");
  const phase = useShared("phase");
  const [spice, setSpice] = useState(2);
  const options = ["Ramen", "Tacos", "Sushi"];
  const total = vote.total || 0;
  return (
    <Card title="Team Lunch Poll (Pika)" size="small">
      <Flex vertical size="medium">
        {options.map((name) => {
          const n = vote.counts?.[name] ?? 0;
          const pct = total > 0 ? Math.round((n / total) * 100) : 0;
          const chosen = vote.mine === name;
          return (
            <div key={name} style={{ display: "grid", gridTemplateColumns: "72px 1fr auto", gap: 10, alignItems: "center" }}>
              <Text strong>{name}</Text>
              <LinearProgress percentage={pct} />
              <Button size="small" type={chosen ? "primary" : "default"} secondary={!chosen} disabled={!vote.canWrite} onClick={() => vote.set(name)}>
                {chosen ? "Voted" : "Vote"} ({n})
              </Button>
            </div>
          );
        })}
        <Separator />
        <Flex align="center" justify="space-between" size="small">
          <Text depth={3}>Spice tolerance: {spice}/5</Text>
          <div style={{ width: 150 }}><Slider value={spice} min={0} max={5} step={1} onUpdateValue={setSpice} /></div>
        </Flex>
        <Flex justify="flex-end" size="small">
          <Button size="small" ghost onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</Button>
          {phase.canAdvanceTo("closed") ? (
            <Button size="small" type="primary" onClick={() => phase.advance("closed")}>Close &amp; Summarize</Button>
          ) : null}
        </Flex>
      </Flex>
    </Card>
  );
}
\`\`\``;

const CANNED_POLL_OPEN = `Here is an interactive shared V2 poll crafted with **pure HTML & CSS** (no host component library):

\`\`\`sprout
export const catalogVersion = "open@1";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Ramen", "Tacos", "Sushi"] },
    aggregate: "count",
    write: "channelMembers",
    read: "all",
  },
  phase: {
    kind: "stage",
    stages: ["open", "closed"],
    initial: "open",
    advance: { "open->closed": "author" },
    locks: { closed: ["vote"] },
  },
};
export const wake = [{ on: "advance", state: "phase", to: "closed" }];

export default function OpenLunchPoll() {
  const vote = useShared("vote");
  const phase = useShared("phase");
  const options = ["Ramen", "Tacos", "Sushi"];
  const total = vote.total || 0;
  return (
    <section className="card">
      <style>{\`
        .card { display: grid; gap: 12px; font-family: system-ui, sans-serif; }
        .head { display: flex; justify-content: space-between; align-items: center; }
        .pill { font-size: 12px; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .row { display: grid; grid-template-columns: 80px 1fr auto; gap: 10px; align-items: center; }
        .track { height: 10px; border-radius: 999px; background: var(--sprout-bg-raised); overflow: hidden; }
        .fill { height: 100%; background: linear-gradient(90deg, #0ea5e9, #6366f1); transition: width 220ms ease; }
        .btn { padding: 5px 11px; border-radius: 8px; border: 1px solid var(--sprout-border); background: var(--sprout-bg-raised); color: var(--sprout-fg); font-weight: 600; cursor: pointer; }
        .btn.primary { background: var(--sprout-accent); border-color: var(--sprout-accent); color: var(--sprout-accent-fg, #fff); }
      \`}</style>
      <div className="head"><strong>Team Lunch Poll (Pure HTML/CSS)</strong><span className="pill">{total} votes</span></div>
      {options.map((name) => {
        const n = vote.counts?.[name] ?? 0;
        const pct = total > 0 ? Math.round((n / total) * 100) : 0;
        const chosen = vote.mine === name;
        return (
          <div key={name} className="row">
            <span>{name}</span>
            <div className="track"><div className="fill" style={{ width: pct + "%" }} /></div>
            <button type="button" className={chosen ? "btn primary" : "btn"} disabled={!vote.canWrite} onClick={() => vote.set(name)}>
              {chosen ? "Voted" : "Vote"} ({n})
            </button>
          </div>
        );
      })}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn" onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</button>
        {phase.canAdvanceTo("closed") ? (
          <button type="button" className="btn primary" onClick={() => phase.advance("closed")}>Close &amp; Summarize</button>
        ) : null}
      </div>
    </section>
  );
}
\`\`\``;

const CANNED_DASHBOARD = `Here is a custom HTML/CSS Grid + SVG dashboard (allowlisted HTML/CSS/SVG directly inside Sprout V2):

\`\`\`sprout
export default function MetricsCard() {
  const [range, setRange] = useState("7d");
  const series = range === "7d" ? [42, 58, 51, 69, 74, 83, 91] : [30, 44, 62, 55, 79, 88, 96];
  const points = series.map((v, i) => (i * 42 + 12) + "," + (92 - v * 0.8)).join(" ");
  return (
    <div className="dash">
      <style>{\`
        .dash { display: grid; gap: 12px; }
        .kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
        .kpi { padding: 10px 12px; border-radius: 10px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .kpi-val { font-size: 20px; font-weight: 800; color: var(--sprout-accent); }
      \`}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong style={{ fontSize: 15 }}>Latency &amp; Throughput</strong>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" onClick={() => setRange("7d")} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid var(--sprout-border)", background: range === "7d" ? "var(--sprout-accent)" : "transparent", color: range === "7d" ? "var(--sprout-accent-fg, #fff)" : "inherit", cursor: "pointer" }}>7d</button>
          <button type="button" onClick={() => setRange("30d")} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid var(--sprout-border)", background: range === "30d" ? "var(--sprout-accent)" : "transparent", color: range === "30d" ? "var(--sprout-accent-fg, #fff)" : "inherit", cursor: "pointer" }}>30d</button>
        </div>
      </div>
      <div className="kpis">
        <div className="kpi"><div style={{ fontSize: 11, opacity: 0.7 }}>p50</div><div className="kpi-val">{range === "7d" ? "1.4 ms" : "1.8 ms"}</div></div>
        <div className="kpi"><div style={{ fontSize: 11, opacity: 0.7 }}>p95</div><div className="kpi-val">{range === "7d" ? "3.2 ms" : "3.9 ms"}</div></div>
        <div className="kpi"><div style={{ fontSize: 11, opacity: 0.7 }}>Success</div><div className="kpi-val" style={{ color: "var(--sprout-success)" }}>99.98%</div></div>
      </div>
      <svg viewBox="0 0 276 100" style={{ width: "100%", height: 100, borderRadius: 8, background: "var(--sprout-bg-raised)" }}>
        <polyline fill="none" stroke="var(--sprout-accent)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" points={points} />
        {series.map((v, i) => <circle key={i} cx={i * 42 + 12} cy={92 - v * 0.8} r="4" fill="var(--sprout-accent)" />)}
      </svg>
    </div>
  );
}
\`\`\``;

const CANNED_CHECKLIST_RAFT = `Here is a collaborative shared **Release Checklist** with 5-second undoable deletes and real-time progress:

\`\`\`sprout
export const catalogVersion = "${RAFT_UI_CATALOG_VERSION}";
export const shared = {
  tasks: {
    kind: "list",
    item: { text: "string<=120", done: "boolean" },
    max: 30,
    write: "channelMembers",
    read: "all",
  },
};

export default function ReleaseChecklist() {
  const tasks = useShared("tasks");
  const [draft, setDraft] = useState("");
  const items = tasks.items || [];
  const doneCount = items.filter((it) => it.value?.done).length;
  const pct = items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0;
  const add = () => {
    const clean = draft.trim();
    if (!clean) return;
    tasks.append({ text: clean, done: false });
    setDraft("");
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Today's Action Checklist</CardTitle>
        <CardDescription>{doneCount} of {items.length} completed</CardDescription>
      </CardHeader>
      <CardContent>
        <div style={{ display: "grid", gap: 10 }}>
          <Progress value={pct} max={100}>
            <ProgressHeader>
              <ProgressLabel>Progress</ProgressLabel>
              <ProgressValue>{pct}%</ProgressValue>
            </ProgressHeader>
            <ProgressTrack><ProgressIndicator /></ProgressTrack>
          </Progress>
          <div style={{ display: "flex", gap: 8 }}>
            <div style={{ flex: 1 }}>
              <Input
                placeholder="Add a task and press Enter…"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") add(); }}
              />
            </div>
            <Button size="sm" variant="primary" onClick={add}>Add</Button>
          </div>
          {items.length === 0 ? (
            <EmptyState>
              <EmptyStateContent>
                <EmptyStateTitle>No tasks yet</EmptyStateTitle>
                <EmptyStateDescription>Add your first checklist item above.</EmptyStateDescription>
              </EmptyStateContent>
            </EmptyState>
          ) : (
            items.map((it) => (
              <div key={it.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <Checkbox
                    checked={Boolean(it.value?.done)}
                    onCheckedChange={(checked) => tasks.update(it.id, { text: it.value?.text || "", done: Boolean(checked) })}
                  />
                  <span>{it.value?.text || ""}</span>
                </label>
                <Button size="sm" variant="ghost" onClick={() => tasks.remove(it.id)}>Remove</Button>
              </div>
            ))
          )}
        </div>
      </CardContent>
    </Card>
  );
}
\`\`\``;

const CANNED_SKILL_PICKER = `Here is a **Kaze Skill Recommendation Card** built with allowlisted HTML/CSS Grid + interactive toggles:

\`\`\`sprout
export const catalogVersion = "open@1";

export default function SkillRecommendations() {
  const skills = [
    { id: "gh-pr", name: "GitHub PR Reviewer", tag: "Engineering", desc: "Inspect diffs, run CI checks, and post structured line reviews." },
    { id: "figma-spec", name: "Figma Spec Reader", tag: "Design", desc: "Extract tokens, spacing, and component specs directly from frames." },
    { id: "sql-safe", name: "Read-Only SQL Explorer", tag: "Data", desc: "Run bounded analytical queries with automatic PII masking." },
  ];
  const [installed, setInstalled] = useState({ "gh-pr": true });
  return (
    <section className="skills">
      <style>{\`
        .skills { display: grid; gap: 10px; font-family: system-ui, sans-serif; }
        .sk-card { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .sk-tag { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--sprout-border); color: var(--sprout-fg-muted); }
        .sk-btn { padding: 5px 11px; border-radius: 8px; border: 1px solid var(--sprout-border); background: var(--sprout-bg); color: var(--sprout-fg); font-weight: 600; cursor: pointer; }
        .sk-btn.on { background: var(--sprout-accent); border-color: var(--sprout-accent); color: var(--sprout-accent-fg, #fff); }
      \`}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Recommended Skills</strong>
        <span style={{ fontSize: 12, color: "var(--sprout-fg-muted)" }}>{Object.values(installed).filter(Boolean).length} enabled</span>
      </div>
      {skills.map((sk) => {
        const on = Boolean(installed[sk.id]);
        return (
          <div key={sk.id} className="sk-card">
            <div style={{ display: "grid", gap: 3 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <strong>{sk.name}</strong>
                <span className="sk-tag">{sk.tag}</span>
              </div>
              <span style={{ fontSize: 12.5, color: "var(--sprout-fg-muted)" }}>{sk.desc}</span>
            </div>
            <button type="button" className={on ? "sk-btn on" : "sk-btn"} onClick={() => setInstalled((m) => ({ ...m, [sk.id]: !on }))}>
              {on ? "Installed" : "Install"}
            </button>
          </div>
        );
      })}
    </section>
  );
}
\`\`\``;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const id = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(id); reject(new Error("aborted")); }, { once: true });
  });

export class ScriptedProvider implements ModelProvider {
  readonly name = "scripted";
  readonly model = null;
  constructor(private readonly delayMs = 12, private readonly chunkSize = 18) {}

  listModels(): readonly ModelOption[] {
    return [{ id: "scripted", label: "Scripted (mock)", provider: "scripted", model: null, mock: true }];
  }

  resolveModel(requestedId?: string | null): { provider: string; model: string | null; id: string } | null {
    if (!requestedId || requestedId === "scripted") {
      return { id: "scripted", provider: "scripted", model: null };
    }
    return null;
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    ctx.onModelResolved?.({ provider: this.name, model: null });
    let reply: string;
    if (ctx.wake) {
      reply = `Wake triggered on \`${ctx.wake.state}\` by ${ctx.wake.actor}.\n\nCurrent summary:\n\n\`\`\`text\n${ctx.wake.summary || "(empty)"}\n\`\`\``;
    } else {
      const last = ctx.messages[ctx.messages.length - 1]?.content.toLowerCase() ?? "";
      if (/dash|chart|metric|graph|css|grid|报表|数据/.test(last)) {
        reply = CANNED_DASHBOARD;
      } else if (/check|todo|task|事务|清单|待办/.test(last)) {
        reply = CANNED_CHECKLIST_RAFT;
      } else if (/skill|plugin|recommend|技能|推荐/.test(last)) {
        reply = CANNED_SKILL_PICKER;
      } else if (ctx.designSystem === "pika") {
        reply = CANNED_POLL_PIKA;
      } else if (ctx.designSystem === "open") {
        reply = CANNED_POLL_OPEN;
      } else {
        reply = CANNED_POLL_RAFT;
      }
    }
    for (let i = 0; i < reply.length; i += this.chunkSize) {
      if (ctx.signal.aborted) break;
      ctx.onChunk(reply.slice(i, i + this.chunkSize));
      if (this.delayMs > 0) await sleep(this.delayMs, ctx.signal);
    }
  }
}

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  private clientPromise: Promise<InstanceType<typeof import("@anthropic-ai/sdk").default>> | null = null;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly baseURL?: string,
    private readonly maxTokens = 8192,
  ) {}

  listModels(): readonly ModelOption[] {
    return [{ id: this.model, label: this.model, provider: this.name, model: this.model }];
  }

  resolveModel(requestedId?: string | null): { provider: string; model: string | null; id: string } | null {
    if (!requestedId || requestedId === this.model) {
      return { id: this.model, provider: this.name, model: this.model };
    }
    return null;
  }

  private getClient() {
    if (!this.clientPromise) {
      this.clientPromise = import("@anthropic-ai/sdk").then(
        ({ default: Anthropic }) =>
          new Anthropic({ apiKey: this.apiKey, ...(this.baseURL ? { baseURL: this.baseURL } : {}) }),
      );
    }
    return this.clientPromise;
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    ctx.onModelResolved?.({ provider: this.name, model: this.model });
    const client = await this.getClient();
    const messages = ctx.messages.map((m) => ({ role: m.role, content: m.content }));
    if (ctx.wake) {
      messages.push({ role: "user", content: ctx.wake.inboundText });
    }
    const stream = client.messages.stream(
      { model: this.model, max_tokens: this.maxTokens, system: buildSystemPrompt(ctx.designSystem), messages },
      { signal: ctx.signal },
    );
    for await (const ev of stream) {
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
        ctx.onChunk(ev.delta.text);
      }
    }
  }
}

const OAR_SESSION_IDLE_TTL_MS = 5 * 60_000;
const OAR_MAX_POOLED_CHAT_SESSIONS = 4;

interface PooledOarSession {
  readonly key: string;
  readonly model: string;
  readonly designSystem: DesignSystemId;
  readonly cwd: string;
  readonly session: import("@botiverse/oar").Session;
  reportedModel: string | null;
  lastSnapshotDigest: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  inUse: boolean;
}

export interface OarProviderOptions {
  readonly model: string;
  readonly runtimeName?: "claude" | "antigravity";
  readonly effort?: string;
  /** Include a `scripted` mock entry in `listModels()` so users can switch to deterministic canned output. Default true. */
  readonly includeScriptedFallback?: boolean;
}

export class OarProvider implements ModelProvider {
  readonly name: string;
  private activeDefaultModel: string;
  private readonly runtimeName: "claude" | "antigravity";
  private readonly effort: string | undefined;
  private readonly includeScriptedFallback: boolean;
  private readonly scriptedFallback = new ScriptedProvider(12);
  private catalog: ModelOption[];
  private discovered = false;
  private readonly effortLevelsByModel = new Map<string, readonly string[]>();
  private readonly effortUnsupportedModels = new Set<string>();
  private cachedOarPromise: Promise<typeof import("@botiverse/oar")> | null = null;
  private cachedInstallPromise: Promise<import("@botiverse/oar").AvailableInstallation> | null = null;
  private readonly chatSessions = new Map<string, PooledOarSession>();
  private warmStandby: PooledOarSession | null = null;
  private warmingKey: string | null = null;
  private closed = false;

  constructor(modelOrOptions: string | OarProviderOptions, runtimeName: "claude" | "antigravity" = "claude") {
    const opts: OarProviderOptions =
      typeof modelOrOptions === "string" ? { model: modelOrOptions, runtimeName } : modelOrOptions;
    this.runtimeName = opts.runtimeName ?? "claude";
    this.name = `oar:${this.runtimeName}`;
    this.activeDefaultModel = opts.model;
    this.effort = opts.effort;
    this.includeScriptedFallback = opts.includeScriptedFallback !== false;
    this.catalog = this.buildFallbackCatalog();
  }

  get model(): string {
    return this.activeDefaultModel;
  }

  private async loadOar(): Promise<typeof import("@botiverse/oar")> {
    if (!this.cachedOarPromise) {
      this.cachedOarPromise = import("@botiverse/oar");
    }
    return this.cachedOarPromise;
  }

  private async getInstallation(): Promise<import("@botiverse/oar").AvailableInstallation> {
    if (!this.cachedInstallPromise) {
      this.cachedInstallPromise = (async () => {
        const oar = await this.loadOar();
        const runtime = this.runtimeName === "antigravity" ? oar.antigravityRuntime : oar.claudeRuntime;
        const install = await runtime.installation();
        if (install.kind !== "available") {
          this.cachedInstallPromise = null;
          throw new Error(`OAR runtime "${this.runtimeName}" unavailable`);
        }
        return install;
      })();
    }
    return this.cachedInstallPromise;
  }

  private sessionKey(model: string, designSystem: DesignSystemId): string {
    return `${this.runtimeName}:${model}:${designSystem}`;
  }

  private async disposePooled(pooled: PooledOarSession): Promise<void> {
    if (pooled.idleTimer !== null) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    await pooled.session.dispose().catch(() => {});
    rmSync(pooled.cwd, { recursive: true, force: true });
  }

  private armIdleTimer(pooled: PooledOarSession, onExpire: () => void): void {
    if (pooled.idleTimer !== null) clearTimeout(pooled.idleTimer);
    pooled.idleTimer = setTimeout(() => {
      if (pooled.inUse) return;
      onExpire();
      void this.disposePooled(pooled);
    }, OAR_SESSION_IDLE_TTL_MS);
    pooled.idleTimer.unref?.();
  }

  private async openFreshSession(model: string, designSystem: DesignSystemId): Promise<PooledOarSession> {
    const oar = await this.loadOar();
    const install = await this.getInstallation();
    const systemPrompt = buildSystemPrompt(designSystem);
    // P0-18: Run OAR in an isolated empty temp directory so repo files are never exposed.
    const isolatedCwd = mkdtempSync(join(tmpdir(), "sprout-oar-"));

    const shouldTryEffort = (): string | undefined => {
      if (!this.effort || this.effortUnsupportedModels.has(model)) return undefined;
      if (this.runtimeName === "antigravity") {
        // OAR's antigravityListModels only populates effortLevels for the account's default model;
        // other Gemini 4 models (hydrogen, carbon) also support `effort: "low"`. Try it and cache refusal.
        return this.effort;
      }
      const supportedEfforts = this.effortLevelsByModel.get(model);
      return !this.discovered || supportedEfforts?.includes(this.effort) ? this.effort : undefined;
    };

    const launchWithEffort = async (effort: string | undefined) =>
      this.runtimeName === "claude"
        ? oar.claudeRuntime.session(install, {
            model,
            cwd: isolatedCwd,
            userConfiguration: "exclude",
            systemPrompt,
            launchArgs: [...OAR_CLAUDE_LOCKED_LAUNCH_ARGS],
            ...(effort ? { effort } : {}),
          })
        : oar.antigravityRuntime.session(install, {
            model,
            cwd: isolatedCwd,
            appendSystemPrompt: `${systemPrompt}\n\n${OAR_NO_TOOLS_GUARD_TEXT}`,
            launchArgs: [...OAR_ANTIGRAVITY_SANDBOX_LAUNCH_ARGS],
            ...(effort ? { effort } : {}),
          });

    const requestedEffort = shouldTryEffort();
    let session: import("@botiverse/oar").Session;
    try {
      session = await launchWithEffort(requestedEffort);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (requestedEffort && /effort|thought_level|Thinking level|UnsupportedOption/i.test(msg)) {
        this.effortUnsupportedModels.add(model);
        try {
          session = await launchWithEffort(undefined);
        } catch (retryErr) {
          rmSync(isolatedCwd, { recursive: true, force: true });
          throw retryErr;
        }
      } else {
        rmSync(isolatedCwd, { recursive: true, force: true });
        throw err;
      }
    }

    return {
      key: this.sessionKey(model, designSystem),
      model,
      designSystem,
      cwd: isolatedCwd,
      session,
      reportedModel: session.model()?.value ?? model,
      lastSnapshotDigest: "",
      idleTimer: null,
      lastUsedAt: Date.now(),
      inUse: false,
    };
  }

  /**
   * Pre-warms one standby OAR session in the background so the next new chat gets 0ms spawn overhead.
   */
  warmup(designSystem: DesignSystemId = "pika", model: string = this.activeDefaultModel): void {
    if (this.closed || !model || model === "scripted") return;
    const key = this.sessionKey(model, designSystem);
    if (this.warmStandby?.key === key || this.warmingKey === key) return;
    this.warmingKey = key;
    void this.openFreshSession(model, designSystem)
      .then((fresh) => {
        if (this.warmingKey === key) this.warmingKey = null;
        if (this.closed) {
          void this.disposePooled(fresh);
          return;
        }
        const previous = this.warmStandby;
        this.warmStandby = fresh;
        this.armIdleTimer(fresh, () => {
          if (this.warmStandby === fresh) this.warmStandby = null;
        });
        if (previous && !previous.inUse) {
          void this.disposePooled(previous);
        }
      })
      .catch(() => {
        if (this.warmingKey === key) this.warmingKey = null;
      });
  }

  releaseChat(chatId: string): void {
    const existing = this.chatSessions.get(chatId);
    if (!existing) return;
    this.chatSessions.delete(chatId);
    if (!existing.inUse) {
      void this.disposePooled(existing);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const tasks: Promise<void>[] = [];
    if (this.warmStandby) {
      const s = this.warmStandby;
      this.warmStandby = null;
      tasks.push(this.disposePooled(s));
    }
    for (const s of this.chatSessions.values()) {
      tasks.push(this.disposePooled(s));
    }
    this.chatSessions.clear();
    await Promise.allSettled(tasks);
  }

  private buildFallbackCatalog(): ModelOption[] {
    const out: ModelOption[] = [
      {
        id: this.activeDefaultModel,
        label: this.activeDefaultModel,
        provider: this.name,
        model: this.activeDefaultModel,
      },
    ];
    if (this.includeScriptedFallback) {
      out.push({ id: "scripted", label: "Scripted (mock)", provider: "scripted", model: null, mock: true });
    }
    return out;
  }

  /**
   * Probes the installed OAR runtime once at startup to populate the allowlisted model catalog
   * and resolve any short alias (e.g. `sonnet` -> `claude-sonnet-5-5`).
   */
  async discoverModels(): Promise<readonly ModelOption[]> {
    const oar = await this.loadOar();
    const runtime = this.runtimeName === "antigravity" ? oar.antigravityRuntime : oar.claudeRuntime;
    const install = await this.getInstallation();
    const listed = await runtime.listModels(install);
    if (listed.kind !== "ok" || !Array.isArray(listed.models) || listed.models.length === 0) {
      this.catalog = this.buildFallbackCatalog();
      return this.catalog;
    }

    const byResolved = new Map<string, { option: ModelOption; effortLevels?: readonly string[] }>();
    let resolvedDefault: string | null = null;
    for (const entry of listed.models as readonly {
      id: string;
      resolvedId?: string;
      displayName?: string;
      effortLevels?: readonly string[];
    }[]) {
      const canonical = entry.resolvedId ?? entry.id;
      if (entry.id === this.activeDefaultModel || canonical === this.activeDefaultModel) {
        resolvedDefault = canonical;
      }
      if (entry.id === "default" && byResolved.has(canonical)) continue;
      const existing = byResolved.get(canonical);
      const label =
        entry.displayName && entry.displayName !== "Default (recommended)"
          ? `${entry.displayName} (${canonical})`
          : canonical;
      if (!existing || entry.id !== "default") {
        byResolved.set(canonical, {
          option: { id: canonical, label, provider: this.name, model: canonical },
          effortLevels: entry.effortLevels,
        });
      }
    }

    if (resolvedDefault) {
      this.activeDefaultModel = resolvedDefault;
    } else if (!byResolved.has(this.activeDefaultModel)) {
      const first = byResolved.keys().next().value;
      if (first) this.activeDefaultModel = first;
    }

    this.effortLevelsByModel.clear();
    const options: ModelOption[] = [];
    const defaultEntry = byResolved.get(this.activeDefaultModel);
    if (defaultEntry) {
      options.push(defaultEntry.option);
      if (defaultEntry.effortLevels) this.effortLevelsByModel.set(defaultEntry.option.id, defaultEntry.effortLevels);
    }
    for (const [id, item] of byResolved.entries()) {
      if (id === this.activeDefaultModel) continue;
      options.push(item.option);
      if (item.effortLevels) this.effortLevelsByModel.set(id, item.effortLevels);
    }
    if (this.includeScriptedFallback) {
      options.push({ id: "scripted", label: "Scripted (mock)", provider: "scripted", model: null, mock: true });
    }
    this.catalog = options;
    this.discovered = true;
    return this.catalog;
  }

  listModels(): readonly ModelOption[] {
    return this.catalog;
  }

  resolveModel(requestedId?: string | null): { provider: string; model: string | null; id: string } | null {
    if (!requestedId) {
      return { id: this.activeDefaultModel, provider: this.name, model: this.activeDefaultModel };
    }
    const found = this.catalog.find((m) => m.id === requestedId || (m.model !== null && m.model === requestedId));
    if (!found) return null;
    return { id: found.id, provider: found.provider, model: found.model };
  }

  private evictExcessChatSessions(): void {
    if (this.chatSessions.size <= OAR_MAX_POOLED_CHAT_SESSIONS) return;
    const idleEntries = [...this.chatSessions.entries()]
      .filter(([, s]) => !s.inUse)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (this.chatSessions.size > OAR_MAX_POOLED_CHAT_SESSIONS && idleEntries.length > 0) {
      const [id, s] = idleEntries.shift()!;
      this.chatSessions.delete(id);
      void this.disposePooled(s);
    }
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    const resolved = this.resolveModel(ctx.requestedModel);
    if (!resolved) {
      throw new Error(`Unsupported model "${ctx.requestedModel ?? ""}"`);
    }
    if (resolved.provider === "scripted") {
      ctx.onModelResolved?.({ provider: "scripted", model: null });
      return this.scriptedFallback.runTurn(ctx);
    }

    const effectiveModel = resolved.model ?? this.activeDefaultModel;
    const oar = await this.loadOar();
    const expectedKey = this.sessionKey(effectiveModel, ctx.designSystem);
    const chatId = ctx.chatId;

    let pooled: PooledOarSession | null = null;
    let isContinuation = false;

    if (chatId) {
      const existing = this.chatSessions.get(chatId);
      if (existing) {
        if (!existing.inUse && existing.key === expectedKey) {
          pooled = existing;
          isContinuation = true;
          if (pooled.idleTimer !== null) {
            clearTimeout(pooled.idleTimer);
            pooled.idleTimer = null;
          }
        } else {
          this.chatSessions.delete(chatId);
          if (!existing.inUse) void this.disposePooled(existing);
        }
      }
    }

    if (!pooled && this.warmStandby && !this.warmStandby.inUse && this.warmStandby.key === expectedKey) {
      pooled = this.warmStandby;
      this.warmStandby = null;
      if (pooled.idleTimer !== null) {
        clearTimeout(pooled.idleTimer);
        pooled.idleTimer = null;
      }
      // Replenish standby slot asynchronously for the next brand-new chat.
      this.warmup(ctx.designSystem, effectiveModel);
    }

    if (!pooled) {
      pooled = await this.openFreshSession(effectiveModel, ctx.designSystem);
    }

    pooled.inUse = true;
    pooled.lastUsedAt = Date.now();
    if (chatId) {
      this.chatSessions.set(chatId, pooled);
    }

    const recent = ctx.messages.slice(-8);
    const snapshotDigest = JSON.stringify(ctx.cardSnapshots);
    let promptText: string;
    if (isContinuation) {
      const parts: string[] = [];
      if (ctx.wake) {
        parts.push(ctx.wake.inboundText);
      } else {
        if (snapshotDigest !== pooled.lastSnapshotDigest && Object.keys(ctx.cardSnapshots).length > 0) {
          const lastAssistant = [...recent].reverse().find((m) => m.role === "assistant");
          if (lastAssistant?.content) {
            parts.push(`[Current interactive card state]\n${lastAssistant.content}`);
          }
        }
        const latestUser = recent.at(-1);
        parts.push(latestUser ? latestUser.content : "");
      }
      promptText = parts.filter(Boolean).join("\n\n");
    } else {
      const historyLines = recent.map((m) => `${m.role}: ${m.content}`);
      if (ctx.wake) historyLines.push(ctx.wake.inboundText);
      promptText =
        recent.length === 1 && recent[0]!.role === "user" && !ctx.wake
          ? recent[0]!.content
          : ["--- Conversation ---", ...historyLines].join("\n");
    }

    const initialReported = pooled.session.model()?.value ?? pooled.reportedModel ?? effectiveModel;
    pooled.reportedModel = initialReported;
    ctx.onModelResolved?.({ provider: this.name, model: initialReported });

    const turnAbort = new AbortController();
    const onParentAbort = () => turnAbort.abort();
    ctx.signal.addEventListener("abort", onParentAbort, { once: true });
    let blockedToolAttempt = false;
    let healthy = false;

    const unsub = pooled.session.events((ev) => {
      const isRoot = !("agentPath" in ev) || ev.agentPath.length === 0;
      if (!isRoot) return;
      if (ev.kind === "text_delta") {
        ctx.onChunk(ev.text);
      } else if (ev.kind === "reasoning") {
        const content = (ev as { content?: { kind?: string; text?: string } }).content;
        if (content?.kind === "text" && content.text) {
          ctx.onReasoning?.(content.text);
        }
      } else if (ev.kind === "tool_call_started") {
        blockedToolAttempt = true;
        turnAbort.abort();
      }
    });

    try {
      await oar.promptAndWait(pooled.session, promptText, { signal: turnAbort.signal });
      const finalReported = pooled.session.model()?.value;
      if (finalReported && finalReported !== initialReported) {
        pooled.reportedModel = finalReported;
        ctx.onModelResolved?.({ provider: this.name, model: finalReported });
      }
      pooled.lastSnapshotDigest = snapshotDigest;
      healthy = !turnAbort.signal.aborted && !blockedToolAttempt;
    } catch (err) {
      if (blockedToolAttempt) {
        throw new Error("Blocked tool execution attempt in text-only playground session");
      }
      throw err;
    } finally {
      ctx.signal.removeEventListener("abort", onParentAbort);
      unsub();
      pooled.inUse = false;
      pooled.lastUsedAt = Date.now();
      if (healthy && chatId && this.chatSessions.get(chatId) === pooled && !this.closed) {
        const keep = pooled;
        this.armIdleTimer(keep, () => {
          if (this.chatSessions.get(chatId) === keep) this.chatSessions.delete(chatId);
        });
        this.evictExcessChatSessions();
      } else {
        if (chatId && this.chatSessions.get(chatId) === pooled) {
          this.chatSessions.delete(chatId);
        }
        void this.disposePooled(pooled);
      }
    }
  }
}
