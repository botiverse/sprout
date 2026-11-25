/**
 * Pluggable LLM providers for demo-server:
 * - ScriptedProvider (deterministic, zero network — supports raft-ui, pika, and free HTML/CSS)
 * - AnthropicProvider (Messages API streaming)
 * - OarProvider (@botiverse/oar — Claude Code / Antigravity runtimes)
 */
import { buildAuthoringContract, formatSurfaceInbound } from "@sprout/core/ax";
import type { ChatSendPayload, JsonValue } from "@sprout/core/types";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export function normalizeDesignSystem(raw: unknown): DesignSystemId {
  return raw === "pika" || raw === "open" ? raw : "raft-ui";
}

export interface ProviderMessage {
  role: "user" | "assistant";
  content: string;
}

export interface TurnContext {
  messages: readonly ProviderMessage[];
  surfaceStates: Readonly<Record<string, Record<string, JsonValue>>>;
  designSystem: DesignSystemId;
  action?: { surfaceId: string; payload: ChatSendPayload };
  signal: AbortSignal;
  onChunk(text: string): void;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string | null;
  runTurn(ctx: TurnContext): Promise<void>;
}

export const RAFT_UI_COMPONENT_NAMES = [
  "Stack", "Row", "Grid", "Box", "Text", "Heading", "Divider",
  "Button", "Badge", "Card", "CardHeader", "CardTitle", "CardDescription", "CardContent", "CardFooter",
  "Input", "Checkbox", "Switch", "Tabs", "TabsList", "TabsTab", "TabsPanel",
  "Progress", "Table", "TableHeader", "TableBody", "TableRow", "TableHead", "TableCell",
  "Avatar", "Separator", "Link",
] as const;

export const PIKA_COMPONENT_NAMES = [
  "Card", "Button", "ButtonGroup", "Badge", "Banner",
  "Input", "Checkbox", "Switch", "Slider",
  "Tabs", "TabsList", "Tab", "TabPanel",
  "LinearProgress", "CircularProgress", "Separator",
  "Heading", "Text", "Paragraph", "Flex", "Row", "Stack", "Grid",
  "Avatar", "Rate", "Empty", "Link", "Code", "Kbd",
] as const;

const OUTPUT_FORMAT_NOTE = `## Output Format
When an interactive UI helps the user, wrap your React component in a fenced code block:
\`\`\`sprout
export default function App() { ... }
\`\`\`
Otherwise reply in plain text.`;

export function buildSystemPrompt(designSystem: DesignSystemId = "raft-ui"): string {
  if (designSystem === "pika") {
    return buildAuthoringContract({
      componentNames: PIKA_COMPONENT_NAMES,
      hostNotes: `## Host Design System Convention: Pika (@pika-lab/react)
This host is a **Pika** environment. Use the registered Pika components above for standard controls so the card looks native to Pika, and freely write any HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, \`@keyframes\`), and inline SVG for everything outside those controls.
Key Pika props:
- \`<Card title="..." size="small"|"medium"|"large" embedded?>\`
- \`<Button type="default"|"primary"|"accent"|"success"|"warning"|"error" secondary? ghost? round? size="small"|"medium"|"large">\`
- \`<Badge value={n} type="default"|"primary"|"info"|"success"|"warning"|"error">\` (or wrap an element)
- \`<Banner type="info"|"success"|"warning"|"error" title="...">\`
- \`<LinearProgress percentage={0..100} status="default"|"success"|"warning"|"error" processing? />\`
- \`<Slider value={n} min={0} max={100} step={1} onUpdateValue={(v) => ...} />\`
- \`<Switch value={bool} onUpdateValue={(v) => ...} />\` · \`<Checkbox checked={bool} onCheckedChange={(v) => ...}>Label</Checkbox>\`
- \`<Input value={str} placeholder="..." onUpdateValue={(v) => ...} />\` (also accepts \`onChange\`)
- \`<Flex vertical? justify="space-between"|"center"|"flex-end" align="center" size="small"|"medium"|"large">\` · \`<Row>\` · \`<Stack>\`

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  if (designSystem === "open") {
    return buildAuthoringContract({
      componentNames: [],
      hostNotes: `## Host Design System Convention: Free HTML / CSS / SVG
No component library is registered in this host. Build crisp, responsive interactive UIs directly with standard HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, shadows, transitions, \`@keyframes\`, \`var(--sprout-*)\`), and inline SVG.

${OUTPUT_FORMAT_NOTE}`,
    });
  }

  return buildAuthoringContract({
    componentNames: RAFT_UI_COMPONENT_NAMES,
    hostNotes: `## Host Design System Convention: Raft Design (@botiverse/raft-ui)
This host is a **Raft Design** environment. Prefer the registered Raft components above for standard controls (cards, buttons, inputs, tabs, badges, progress) so the card blends seamlessly with Raft; outside them, freely use any standard HTML, CSS (\`<style>\`, Grid, Flexbox, gradients, \`@keyframes\`), and inline SVG.

${OUTPUT_FORMAT_NOTE}`,
  });
}

const CANNED_POLL_RAFT = `Here is an interactive shared poll styled with **Raft Design** + custom CSS Grid bars:

\`\`\`sprout
export default function LunchPoll() {
  const [votes, setVotes] = useSharedState("votes", { Ramen: 2, Tacos: 1, Sushi: 3 });
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  const vote = (name) => setVotes((v) => ({ ...v, [name]: (v[name] || 0) + 1 }));
  return (
    <div className="poll">
      <style>{\`
        .poll { display: grid; gap: 10px; font-family: system-ui, sans-serif; }
        .poll-row { display: grid; grid-template-columns: 90px 1fr auto; gap: 10px; align-items: center; }
        .bar-track { height: 10px; border-radius: 999px; background: var(--sprout-bg-raised); overflow: hidden; }
        .bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--sprout-accent), #8b5cf6); transition: width 240ms ease; }
      \`}</style>
      <Row justify="between" align="center">
        <Heading level={3}>Team Lunch Poll</Heading>
        <Badge variant="primary">{total} votes</Badge>
      </Row>
      {Object.entries(votes).map(([name, n]) => (
        <div key={name} className="poll-row">
          <strong>{name}</strong>
          <div className="bar-track"><div className="bar-fill" style={{ width: Math.round((n / total) * 100) + "%" }} /></div>
          <Button size="sm" variant="outline" onClick={() => vote(name)}>+1 ({n})</Button>
        </div>
      ))}
      <Row gap="sm" justify="end">
        <Button size="sm" variant="ghost" onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</Button>
        <Button size="sm" variant="primary" onClick={() => host.chat.send({ action: "summarize_poll", data: { votes } })}>Ask Agent to Summarize</Button>
      </Row>
    </div>
  );
}
\`\`\``;

const CANNED_POLL_PIKA = `Here is an interactive shared poll styled with **Pika** (\`@pika-lab/react\`) components:

\`\`\`sprout
export default function PikaLunchPoll() {
  const [votes, setVotes] = useSharedState("votes", { Ramen: 3, Tacos: 1, Sushi: 4 });
  const [spice, setSpice] = useState(2);
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  const vote = (name) => setVotes((v) => ({ ...v, [name]: (v[name] || 0) + 1 }));
  return (
    <Card title="Team Lunch Poll (Pika)" size="small">
      <Flex vertical size="medium">
        {Object.entries(votes).map(([name, n]) => (
          <div key={name} style={{ display: "grid", gridTemplateColumns: "72px 1fr auto", gap: 10, alignItems: "center" }}>
            <Text strong>{name}</Text>
            <LinearProgress percentage={Math.round((n / total) * 100)} />
            <Button size="small" secondary onClick={() => vote(name)}>+1 ({n})</Button>
          </div>
        ))}
        <Separator />
        <Flex align="center" justify="space-between" size="small">
          <Text depth={3}>Spice tolerance: {spice}/5</Text>
          <div style={{ width: 150 }}><Slider value={spice} min={0} max={5} step={1} onUpdateValue={setSpice} /></div>
        </Flex>
        <Flex justify="flex-end" size="small">
          <Button size="small" ghost onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</Button>
          <Button size="small" type="primary" onClick={() => host.chat.send({ action: "summarize_poll", data: { votes, spice } })}>Summarize</Button>
        </Flex>
      </Flex>
    </Card>
  );
}
\`\`\``;

const CANNED_POLL_OPEN = `Here is an interactive shared poll crafted with **pure HTML & CSS** (no host component library):

\`\`\`sprout
export default function OpenLunchPoll() {
  const [votes, setVotes] = useSharedState("votes", { Ramen: 3, Tacos: 2, Sushi: 4 });
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  const vote = (name) => setVotes((v) => ({ ...v, [name]: (v[name] || 0) + 1 }));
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
        .btn.primary { background: var(--sprout-accent); border-color: var(--sprout-accent); color: #fff; }
      \`}</style>
      <div className="head"><strong>Team Lunch Poll (Pure HTML/CSS)</strong><span className="pill">{total} votes</span></div>
      {Object.entries(votes).map(([name, n]) => (
        <div key={name} className="row">
          <span>{name}</span>
          <div className="track"><div className="fill" style={{ width: Math.round((n / total) * 100) + "%" }} /></div>
          <button type="button" className="btn" onClick={() => vote(name)}>+1 ({n})</button>
        </div>
      ))}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn" onClick={() => host.chat.draft("Let's go with the current poll leader!")}>Draft Reply</button>
        <button type="button" className="btn primary" onClick={() => host.chat.send({ action: "summarize_poll", data: { votes } })}>Summarize</button>
      </div>
    </section>
  );
}
\`\`\``;

const CANNED_DASHBOARD = `Here is a custom HTML/CSS Grid + SVG dashboard (no rigid layout restrictions):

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
          <button type="button" onClick={() => setRange("7d")} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid var(--sprout-border)", background: range === "7d" ? "var(--sprout-accent)" : "transparent", color: range === "7d" ? "#fff" : "inherit", cursor: "pointer" }}>7d</button>
          <button type="button" onClick={() => setRange("30d")} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid var(--sprout-border)", background: range === "30d" ? "var(--sprout-accent)" : "transparent", color: range === "30d" ? "#fff" : "inherit", cursor: "pointer" }}>30d</button>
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

  async runTurn(ctx: TurnContext): Promise<void> {
    let reply: string;
    if (ctx.action) {
      const state = ctx.surfaceStates[ctx.action.surfaceId] ?? ctx.action.payload.data ?? {};
      reply = `Received action \`${ctx.action.payload.action ?? "message"}\`.\n\nCurrent snapshot:\n\`\`\`json\n${JSON.stringify(state, null, 2)}\n\`\`\``;
    } else {
      const last = ctx.messages[ctx.messages.length - 1]?.content.toLowerCase() ?? "";
      if (/dash|chart|metric|graph|css|grid/.test(last)) {
        reply = CANNED_DASHBOARD;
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
  constructor(private readonly apiKey: string, readonly model: string, private readonly baseURL?: string) {}

  async runTurn(ctx: TurnContext): Promise<void> {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ apiKey: this.apiKey, ...(this.baseURL ? { baseURL: this.baseURL } : {}) });
    const messages = ctx.messages.map((m) => ({ role: m.role, content: m.content }));
    if (ctx.action) {
      messages.push({
        role: "user",
        content: formatSurfaceInbound({
          id: ctx.action.surfaceId,
          rev: 1,
          state: "active",
          unreadSubmits: [
            {
              action: ctx.action.payload.action ?? "send",
              data: ctx.action.payload.data,
              by: "@user",
            },
          ],
          data: ctx.surfaceStates[ctx.action.surfaceId],
        }),
      });
    }
    const stream = client.messages.stream(
      { model: this.model, max_tokens: 4096, system: buildSystemPrompt(ctx.designSystem), messages },
      { signal: ctx.signal },
    );
    for await (const ev of stream) {
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
        ctx.onChunk(ev.delta.text);
      }
    }
  }
}

export class OarProvider implements ModelProvider {
  readonly name = "oar";
  constructor(readonly model: string, private readonly runtimeName: "claude" | "antigravity" = "claude") {}

  async runTurn(ctx: TurnContext): Promise<void> {
    const oar = await import("@botiverse/oar");
    const runtime = this.runtimeName === "antigravity" ? oar.antigravityRuntime : oar.claudeRuntime;
    const install = await runtime.installation();
    if (install.kind !== "available") throw new Error(`OAR runtime "${this.runtimeName}" unavailable`);
    const promptLines = [
      buildSystemPrompt(ctx.designSystem),
      "",
      "--- Conversation ---",
      ...ctx.messages.slice(-8).map((m) => `${m.role}: ${m.content}`),
    ];
    if (ctx.action) {
      promptLines.push(
        formatSurfaceInbound({
          id: ctx.action.surfaceId,
          rev: 1,
          state: "active",
          unreadSubmits: [
            {
              action: ctx.action.payload.action ?? "send",
              data: ctx.action.payload.data,
              by: "@user",
            },
          ],
          data: ctx.surfaceStates[ctx.action.surfaceId],
        }),
      );
    }
    const session = await runtime.session(install, {
      model: this.model,
      cwd: process.cwd(),
    });
    const unsub = session.events((ev) => {
      if (ev.kind === "text_delta") ctx.onChunk(ev.text);
    });
    try {
      await oar.promptAndWait(session, promptLines.join("\n"), { signal: ctx.signal });
    } finally {
      unsub();
      await session.dispose().catch(() => {});
    }
  }
}
