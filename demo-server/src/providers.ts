/**
 * Pluggable LLM providers for demo-server:
 * - ScriptedProvider (deterministic, zero network — great for offline dev & testing)
 * - AnthropicProvider (Messages API streaming)
 * - OarProvider (@botiverse/oar — Claude Code / Antigravity runtimes)
 */
import { buildAgentGuide } from "@sprout/catalog-raft-ui/guide";
import type { ChatSendPayload, JsonValue } from "@sprout/core/types";

export interface ProviderMessage {
  role: "user" | "assistant";
  content: string;
}

export interface TurnContext {
  messages: readonly ProviderMessage[];
  surfaceStates: Readonly<Record<string, Record<string, JsonValue>>>;
  action?: { surfaceId: string; payload: ChatSendPayload };
  signal: AbortSignal;
  onChunk(text: string): void;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string | null;
  runTurn(ctx: TurnContext): Promise<void>;
}

const COMPONENT_NAMES = [
  "Stack", "Row", "Grid", "Box", "Text", "Heading", "Divider",
  "Button", "Badge", "Card", "CardHeader", "CardTitle", "CardDescription", "CardContent", "CardFooter",
  "Input", "Checkbox", "Switch", "Tabs", "TabsList", "TabsTab", "TabsPanel",
  "Progress", "Table", "TableHeader", "TableBody", "TableRow", "TableHead", "TableCell",
  "Avatar", "Separator", "Link",
];

export function buildSystemPrompt(): string {
  return buildAgentGuide({
    componentNames: COMPONENT_NAMES,
    hostNotes: `## Output Format
When an interactive UI helps the user, wrap your React component in a fenced code block:
\`\`\`sprout
export default function App() { ... }
\`\`\`
Otherwise reply in plain text.`,
  });
}

const CANNED_POLL = `Here is an interactive shared poll you can vote on together:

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
      <Row justify="between" align="center">
        <Heading level={3}>Latency & Throughput</Heading>
        <Row gap="xs">
          <Button size="sm" variant={range === "7d" ? "primary" : "outline"} onClick={() => setRange("7d")}>7d</Button>
          <Button size="sm" variant={range === "30d" ? "primary" : "outline"} onClick={() => setRange("30d")}>30d</Button>
        </Row>
      </Row>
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
      reply = /dash|chart|metric|graph|css|grid/.test(last) ? CANNED_DASHBOARD : CANNED_POLL;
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
        content: `[Surface action "${ctx.action.payload.action ?? "send"}"]\nData: ${JSON.stringify(ctx.action.payload.data ?? ctx.surfaceStates[ctx.action.surfaceId] ?? {})}`,
      });
    }
    const stream = client.messages.stream(
      { model: this.model, max_tokens: 4096, system: buildSystemPrompt(), messages },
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
      buildSystemPrompt(),
      "",
      "--- Conversation ---",
      ...ctx.messages.slice(-8).map((m) => `${m.role}: ${m.content}`),
    ];
    if (ctx.action) {
      promptLines.push(`user action (${ctx.action.payload.action ?? "send"}): ${JSON.stringify(ctx.action.payload.data ?? {})}`);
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
