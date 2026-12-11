import type { DemoSample } from "./types";

export const RICH_DEMO_SAMPLES: DemoSample[] = [
  {
    id: "host-secret-vault",
    title: "Encrypted secret vault (<HostSecretInput>)",
    description: "Trusted-native secret input slot: plaintext never enters QuickJS and seals directly via WebCrypto P-256 ECDH-ES + AES-256-GCM.",
    designSystem: "raft-ui",
    source: `
export default function SecretVaultCard() {
  const [provider, setProvider] = useState("OpenAI");
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connect API Credential</CardTitle>
        <CardDescription>
          Plaintext stays strictly inside the host trusted slot and is sealed with P-256 JWE before leaving your browser.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div style={{ display: "grid", gap: 10 }}>
          <div style={{ display: "flex", gap: 8 }}>
            {["OpenAI", "Anthropic", "Soniox"].map((p) => (
              <Button key={p} size="sm" variant={provider === p ? "primary" : "outline"} onClick={() => setProvider(p)}>
                {p}
              </Button>
            ))}
          </div>
          <HostSecretInput
            name="api_key"
            label={provider + " API Key"}
            placeholder="sk-..."
            helperText="Zero sandbox access — verified by host policy ($forbidEvents, $forbidFormAncestor)."
            required
          />
        </div>
      </CardContent>
      <CardFooter>
        <div style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
          <Button
            size="sm"
            variant="primary"
            onClick={() => host.invoke("seal_secret", { field: "api_key", provider })}
          >
            Seal &amp; Store ({provider})
          </Button>
        </div>
      </CardFooter>
    </Card>
  );
}
`,
  },
  {
    id: "kaze-skills",
    title: "Kaze skill recommendation card",
    description: "Real-world agent skill recommendation card reporting live enabled skills via Same-Source Semantic View.",
    designSystem: "open",
    source: `
export default function SkillRecommendations() {
  const skills = [
    { id: "gh-pr", name: "GitHub PR Reviewer", tag: "Engineering", desc: "Inspect diffs, verify CI gates, and publish review evidence." },
    { id: "figma-spec", name: "Figma Spec Reader", tag: "Design", desc: "Extract tokens, spacing, and component specs directly from frames." },
    { id: "sql-safe", name: "Read-Only SQL Explorer", tag: "Data", desc: "Run bounded queries with automatic PII masking." },
  ];
  const [enabled, setEnabled] = useState({ "gh-pr": true });
  const activeIds = skills.filter((s) => enabled[s.id]).map((s) => s.id);
  useSemanticValue("selected_skills", activeIds);
  return (
    <section className="sk-wrap">
      <style>{\`
        .sk-wrap { display: grid; gap: 10px; font-family: system-ui, sans-serif; }
        .sk-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 10px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .sk-meta { display: grid; gap: 3px; min-width: 0; flex: 1; }
        .sk-pill { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--sprout-border); color: var(--sprout-fg-muted); flex-shrink: 0; }
        .sk-btn { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--sprout-border); background: var(--sprout-bg); color: var(--sprout-fg); font-weight: 600; cursor: pointer; flex-shrink: 0; white-space: nowrap; }
        .sk-btn.on { background: var(--sprout-accent); border-color: var(--sprout-accent); color: var(--sprout-accent-fg, #fff); }
      \`}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong>Recommended Skills</strong>
        <span style={{ fontSize: 12, color: "var(--sprout-fg-muted)" }}>{activeIds.length} selected</span>
      </div>
      {skills.map((s) => {
        const on = Boolean(enabled[s.id]);
        return (
          <div key={s.id} className="sk-item">
            <div className="sk-meta">
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <strong>{s.name}</strong>
                <span className="sk-pill">{s.tag}</span>
              </div>
              <span style={{ fontSize: 12.5, color: "var(--sprout-fg-muted)" }}>{s.desc}</span>
            </div>
            <button type="button" className={on ? "sk-btn on" : "sk-btn"} onClick={() => setEnabled((m) => ({ ...m, [s.id]: !on }))}>
              {on ? "Enabled" : "Enable"}
            </button>
          </div>
        );
      })}
    </section>
  );
}
`,
  },
  {
    id: "echarts-dashboard",
    title: "Interactive revenue dashboard (<ECharts>)",
    description: "Real Apache ECharts host component with dark/light theme sync, Same-Source Semantic View, and host.invoke actions.",
    designSystem: "pika",
    source: `
export default function QuarterlyChart() {
  const [line, setLine] = useState("all");
  const seriesMap = {
    all: { rev: [420, 510, 635, 790], cost: [260, 295, 340, 410] },
    cloud: { rev: [240, 310, 405, 520], cost: [145, 170, 200, 245] },
    edge: { rev: [180, 200, 230, 270], cost: [115, 125, 140, 165] },
  };
  const active = seriesMap[line];
  const margin = active.rev.map((r, i) => Math.round(((r - active.cost[i]) / r) * 100));
  const totalRev = active.rev.reduce((a, b) => a + b, 0);
  const avgMargin = Math.round(margin.reduce((a, b) => a + b, 0) / margin.length);
  useSemanticValue("segment", line);
  useSemanticValue("total_revenue_k", totalRev);
  useSemanticValue("avg_margin_pct", avgMargin);

  const option = {
    tooltip: { trigger: "axis" },
    legend: { bottom: 0 },
    grid: { top: 28, left: 44, right: 44, bottom: 38 },
    xAxis: { type: "category", data: ["Q1", "Q2", "Q3", "Q4"] },
    yAxis: [
      { type: "value", name: "$k" },
      { type: "value", name: "Margin %", min: 0, max: 100 },
    ],
    series: [
      { name: "Revenue", type: "bar", data: active.rev, itemStyle: { borderRadius: [6, 6, 0, 0] } },
      { name: "Cost", type: "bar", data: active.cost, itemStyle: { borderRadius: [6, 6, 0, 0] } },
      { name: "Margin %", type: "line", yAxisIndex: 1, smooth: true, data: margin },
    ],
  };

  return (
    <Card title="Quarterly Revenue & Margin (ECharts)" size="small">
      <Flex vertical size="small">
        <Flex justify="space-between" align="center" wrap size="small">
          <Flex size="small" align="center">
            {["all", "cloud", "edge"].map((k) => (
              <Button
                key={k}
                size="small"
                type={line === k ? "primary" : "default"}
                secondary={line !== k}
                onClick={() => setLine(k)}
              >
                {k.toUpperCase()}
              </Button>
            ))}
          </Flex>
          <Flex size="small" align="center">
            <Tag type="success" size="small">Rev \${totalRev}k</Tag>
            <Tag type="info" size="small">Avg {avgMargin}%</Tag>
            <Button
              size="small"
              ghost
              onClick={() => host.invoke("copy_text", { text: \`\${line.toUpperCase()}: Revenue $\${totalRev}k, Avg Margin \${avgMargin}%\` })}
            >
              Copy Summary
            </Button>
          </Flex>
        </Flex>
        <ECharts option={option} height={280} aria-label="Quarterly revenue and margin chart" />
      </Flex>
    </Card>
  );
}
`,
  },
  {
    id: "canvas-sketchpad",
    title: "Interactive drawing and trails (<Canvas>)",
    description: "Controlled HTML5 <Canvas> with pointer drag drawing, brush slider, palette, and trailAlpha particle mode.",
    designSystem: "pika",
    source: `
export default function CanvasPad() {
  const [strokes, setStrokes] = useState([
    { color: "#38bdf8", width: 5, points: [[70, 175], [145, 95], [225, 165], [315, 85], [430, 145]] },
  ]);
  const [drawing, setDrawing] = useState(false);
  const [brush, setBrush] = useState(6);
  const [color, setColor] = useState("#f472b6");
  const palette = ["#38bdf8", "#f472b6", "#34d399", "#fbbf24", "#a78bfa"];

  const toPt = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = r.width > 0 ? ((e.clientX - r.left) / r.width) * 520 : (e.offsetX || 0);
    const y = r.height > 0 ? ((e.clientY - r.top) / r.height) * 260 : (e.offsetY || 0);
    return [Math.round(x), Math.round(y)];
  };

  const drawOps = [
    ...strokes.map((s) => ({ op: "polyline", points: s.points, stroke: s.color, lineWidth: s.width })),
    { op: "text", x: 14, y: 24, text: \`Strokes: \${strokes.length} · Drag anywhere to draw\`, fill: "#cbd5e1", font: "600 12px system-ui" },
  ];

  return (
    <Card title="Interactive <Canvas> Sketchpad" size="small">
      <Flex vertical size="small">
        <Flex align="center" justify="space-between" wrap size="small">
          <Flex align="center" size="small">
            {palette.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={\`Color \${c}\`}
                onClick={() => setColor(c)}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 999,
                  background: c,
                  border: color === c ? "2px solid var(--sprout-fg)" : "1px solid transparent",
                  cursor: "pointer",
                }}
              />
            ))}
          </Flex>
          <Flex align="center" size="small" style={{ flex: "1 1 160px", maxWidth: 220 }}>
            <Text>Brush {brush}px</Text>
            <Slider value={brush} min={2} max={20} step={1} onUpdateValue={setBrush} />
          </Flex>
          <Button size="small" secondary onClick={() => setStrokes([])}>Clear</Button>
        </Flex>
        <Canvas
          width={520}
          height={260}
          background="#0f172a"
          draw={drawOps}
          onPointerDown={(e) => {
            const pt = toPt(e);
            setDrawing(true);
            setStrokes((prev) => [...prev, { color, width: brush, points: [pt, [pt[0] + 1, pt[1] + 1]] }]);
          }}
          onPointerMove={(e) => {
            if (!drawing) return;
            const pt = toPt(e);
            setStrokes((prev) => {
              if (prev.length === 0) return prev;
              const copy = [...prev];
              const last = copy[copy.length - 1];
              copy[copy.length - 1] = { ...last, points: [...last.points, pt] };
              return copy;
            });
          }}
          onPointerUp={() => setDrawing(false)}
          onPointerLeave={() => setDrawing(false)}
        />
      </Flex>
    </Card>
  );
}
`,
  },
  {
    id: "mermaid-architecture",
    title: "Diagram switcher (<Mermaid>)",
    description: "Real Mermaid strict-mode SVG renderer synced live with dark/light mode.",
    designSystem: "pika",
    source: `
export default function ArchitectureDiagram() {
  const [view, setView] = useState("flow");
  const flowCode = \`flowchart LR
  Agent[LLM Stream] --> Compiler[Sucrase Tolerant Compiler]
  Compiler --> QuickJS[QuickJS Sandbox]
  QuickJS -->|Pure VNode JSON| Host[Host React Tree]
  Host --> Pika[Pika / Raft UI + ECharts / Canvas]\`;
  const seqCode = \`sequenceDiagram
  participant User
  participant Host as SproutView
  participant QJS as QuickJS
  User->>Host: Click / Drag
  Host->>QJS: Sanitized Event + Rect
  QJS-->>Host: Pure VNode Frame\`;

  return (
    <Card title="Sprout V2 Architecture (<Mermaid>)" size="small">
      <Flex vertical size="small">
        <Flex size="small">
          <Button size="small" type={view === "flow" ? "primary" : "default"} secondary={view !== "flow"} onClick={() => setView("flow")}>
            Pipeline Flowchart
          </Button>
          <Button size="small" type={view === "seq" ? "primary" : "default"} secondary={view !== "seq"} onClick={() => setView("seq")}>
            Interaction Sequence
          </Button>
        </Flex>
        <Mermaid code={view === "flow" ? flowCode : seqCode} height={320} />
      </Flex>
    </Card>
  );
}
`,
  },
  {
    id: "multicdn-d3-dayjs",
    title: "Multi-CDN imports (dayjs + d3)",
    description: "Real ES imports prefetched from esm.sh / jsDelivr / unpkg into QuickJS with SES-safe prototype overrides.",
    designSystem: "pika",
    source: `import dayjs from "dayjs@1.11.13";
import { scaleLinear } from "d3-scale@4.0.2";
import { area, curveMonotoneX, line } from "d3-shape@3.2.0";

export default function SprintBurndown() {
  const [daysLeft, setDaysLeft] = useState(10);
  const targetDate = dayjs("2026-12-09").add(daysLeft, "day").format("YYYY-MM-DD (ddd)");
  const points = Array.from({ length: 8 }, (_, i) => [i, Math.max(0, Math.round(80 - i * (80 / Math.max(4, daysLeft)) * 1.15))]);
  const x = scaleLinear().domain([0, 7]).range([24, 436]);
  const y = scaleLinear().domain([0, 90]).range([136, 18]);
  const linePath = line().x((d) => x(d[0])).y((d) => y(d[1])).curve(curveMonotoneX)(points) || "";
  const areaPath = area().x((d) => x(d[0])).y0(136).y1((d) => y(d[1])).curve(curveMonotoneX)(points) || "";
  useSemanticValue("target_date", targetDate);

  return (
    <Card title="Multi-CDN Burndown (dayjs + d3)" size="small">
      <Flex vertical size="small">
        <Flex justify="space-between" align="center" wrap size="small">
          <Tag type="info" size="small">Target: {targetDate}</Tag>
          <Flex align="center" size="small" style={{ flex: "1 1 160px", maxWidth: 220 }}>
            <Text>Sprint: {daysLeft}d</Text>
            <Slider value={daysLeft} min={5} max={21} step={1} onUpdateValue={setDaysLeft} />
          </Flex>
        </Flex>
        <svg viewBox="0 0 460 156" style={{ width: "100%", height: "auto", display: "block" }}>
          <path d={areaPath} fill="var(--sprout-accent)" fillOpacity="0.16" />
          <path d={linePath} fill="none" stroke="var(--sprout-accent)" strokeWidth="2.5" />
          {points.map((p, idx) => (
            <circle key={idx} cx={x(p[0])} cy={y(p[1])} r="4" fill="var(--sprout-accent)" />
          ))}
        </svg>
      </Flex>
    </Card>
  );
}
`,
  },
];
