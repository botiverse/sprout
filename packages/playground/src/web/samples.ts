import type { DesignSystemId } from "./hostRegistries";

export interface DemoSample {
  id: string;
  title: string;
  description: string;
  designSystem: DesignSystemId;
  source: string;
}

export const DEMO_SAMPLES: DemoSample[] = [
  {
    id: "arbitrary-css",
    title: "Arbitrary HTML / CSS Grid + Keyframes",
    description: "Full CSS Grid, linear-gradient, scoped <style>, @keyframes, range input, and reactive --sprout-* tokens in V2.",
    designSystem: "open",
    source: `export const catalogVersion = "open@1";

export default function CreativeCard() {
  const [hue, setHue] = useState(215);
  const [cols, setCols] = useState(3);
  const items = ["QuickJS", "React Hooks", "CSS Grid", "SVG", "Scoped <style>", "Zero iframe"];
  return (
    <div className="wrap">
      <style>{\`
        .wrap { display: grid; gap: 14px; font-family: system-ui, sans-serif; }
        .hero {
          padding: 16px 18px;
          border-radius: 14px;
          color: #0f172a;
          background: linear-gradient(135deg, hsl(\${hue} 90% 92%), hsl(\${(hue + 55) % 360} 85% 86%));
          box-shadow: 0 8px 24px -12px rgba(15, 23, 42, 0.25);
        }
        .pulse {
          display: inline-block; width: 10px; height: 10px; border-radius: 999px;
          background: hsl(\${hue} 80% 45%);
          animation: pop 1.4s ease-in-out infinite;
          margin-right: 8px;
        }
        @keyframes pop { 50% { transform: scale(1.45); opacity: 0.6; } }
        .grid { display: grid; gap: 8px; grid-template-columns: repeat(\${cols}, minmax(0, 1fr)); }
        .chip {
          padding: 10px 12px; border-radius: 10px; font-size: 13px; font-weight: 600;
          background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border);
          transition: transform 150ms ease, border-color 150ms ease;
        }
        .chip:hover { transform: translateY(-2px); border-color: var(--sprout-accent); }
      \`}</style>
      <div className="hero">
        <div style={{ fontWeight: 800, fontSize: 17 }}><span className="pulse" />Free HTML, CSS &amp; SVG</div>
        <p style={{ margin: "6px 0 10px", fontSize: 13, opacity: 0.85 }}>
          CSS Grid, gradients, box-shadow, hover transitions, scoped @keyframes, and range controls — all safely sanitized.
        </p>
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ fontSize: 12, fontWeight: 600 }}>Hue {hue}° <input type="range" min="0" max="360" value={hue} onChange={(e) => setHue(Number(e.target.value))} /></label>
          <label style={{ fontSize: 12, fontWeight: 600 }}>Columns {cols} <input type="range" min="1" max="3" value={cols} onChange={(e) => setCols(Number(e.target.value))} /></label>
        </div>
      </div>
      <div className="grid">
        {items.map((label) => <div key={label} className="chip">{label}</div>)}
      </div>
    </div>
  );
}
`,
  },
  {
    id: "poll",
    title: "Raft Design V2 Poll + Stage Lock",
    description: "Declarative export const shared (perUser + stage + wake), @botiverse/raft-ui catalog components, and host.chat.draft.",
    designSystem: "raft-ui",
    source: `export const catalogVersion = "raft-ui@1";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Web", "Mobile", "Docs"] },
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

export default function TeamPoll() {
  const vote = useShared("vote");
  const phase = useShared("phase");
  const [note, setNote] = useState("");
  const options = ["Web", "Mobile", "Docs"];
  const total = vote.total || 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sprint Priority Poll</CardTitle>
        <CardDescription>Declarative V2 shared poll with author-only stage lock ({total} votes).</CardDescription>
      </CardHeader>
      <CardContent>
        <div style={{ display: "grid", gap: 10 }}>
          {options.map((k) => {
            const n = vote.counts?.[k] ?? 0;
            const pct = total > 0 ? Math.round((n / total) * 100) : 0;
            const chosen = vote.mine === k;
            return (
              <div key={k} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <Progress value={pct} max={100}>
                    <ProgressHeader>
                      <ProgressLabel>{k}</ProgressLabel>
                      <ProgressValue>{pct}%</ProgressValue>
                    </ProgressHeader>
                    <ProgressTrack><ProgressIndicator /></ProgressTrack>
                  </Progress>
                </div>
                {vote.canWrite ? (
                  <Button size="sm" variant={chosen ? "primary" : "outline"} onClick={() => vote.set(k)}>
                    {chosen ? "Selected" : "Vote"} ({n})
                  </Button>
                ) : (
                  <Badge variant={chosen ? "primary" : "neutral"}>{n} ({pct}%)</Badge>
                )}
              </div>
            );
          })}
          <Input placeholder="Optional note (IME-safe)…" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      </CardContent>
      <CardFooter>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", width: "100%" }}>
          <Button size="sm" variant="ghost" onClick={() => host.chat.draft(note || "Checked the sprint poll!")}>Draft in Composer</Button>
          {phase.canAdvanceTo("closed") ? (
            <Button size="sm" variant="primary" onClick={() => phase.advance("closed")}>Close Poll</Button>
          ) : null}
        </div>
      </CardFooter>
    </Card>
  );
}
`,
  },
  {
    id: "pika-poll",
    title: "Pika Design System V2 Card + Slider",
    description: "Same Sprout V2 runtime, switched to Pika (@pika-lab/react) catalog + declarative shared state + custom CSS Grid.",
    designSystem: "pika",
    source: `export const catalogVersion = "pika@1";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Web", "Mobile", "AX"] },
    aggregate: "count",
    write: "channelMembers",
    read: "all",
  },
};

export default function PikaSprintCard() {
  const vote = useShared("vote");
  const [confidence, setConfidence] = useState(80);
  const [ready, setReady] = useState(true);
  const options = ["Web", "Mobile", "AX"];
  const total = vote.total || 0;
  return (
    <Card title="Sprint Priority (Pika Host)" size="small">
      <Flex vertical size="medium">
        {options.map((k) => {
          const n = vote.counts?.[k] ?? 0;
          const pct = total > 0 ? Math.round((n / total) * 100) : 0;
          const chosen = vote.mine === k;
          return (
            <div key={k} style={{ display: "grid", gridTemplateColumns: "64px 1fr auto", gap: 10, alignItems: "center" }}>
              <Text strong>{k}</Text>
              <LinearProgress percentage={pct} />
              <Button size="small" type={chosen ? "primary" : "default"} secondary={!chosen} onClick={() => vote.set(k)}>
                {chosen ? "Voted" : "Vote"} ({n})
              </Button>
            </div>
          );
        })}
        <Separator />
        <Flex align="center" justify="space-between" size="small">
          <Text>Confidence: {confidence}%</Text>
          <div style={{ width: 170 }}><Slider value={confidence} min={0} max={100} step={5} onUpdateValue={setConfidence} /></div>
        </Flex>
        <Flex align="center" justify="space-between" size="small">
          <Flex align="center" size="small">
            <Switch value={ready} onUpdateValue={setReady} />
            <Text>Ready to ship</Text>
          </Flex>
          <Button size="small" ghost onClick={() => host.chat.draft("Pika poll confidence: " + confidence + "%")}>Draft</Button>
        </Flex>
      </Flex>
    </Card>
  );
}
`,
  },
  {
    id: "svg-clock",
    title: "Animated SVG + Timers + Reduced Motion",
    description: "Host-ticked requestAnimationFrame & setInterval that automatically pause offscreen or under reduced motion.",
    designSystem: "raft-ui",
    source: `export const catalogVersion = "raft-ui@1";

export default function OrbitClock() {
  const reduced = useReducedMotion();
  const [ticks, setTicks] = useState(0);
  const [t, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTicks((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    let raf = requestAnimationFrame(function step(now) {
      setT(now / 1000);
      raf = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(raf);
  }, []);
  const x = 160 + Math.cos(t * 2) * 110;
  const y = 60 + Math.sin(t * 2) * 38;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Host-Clock Animation</strong>
        <Badge variant={reduced ? "warning" : "success"}>{reduced ? "Reduced motion" : ticks + "s"}</Badge>
      </div>
      <svg viewBox="0 0 320 120" style={{ width: "100%", height: 120, borderRadius: 10, background: "var(--sprout-bg-raised)" }}>
        <defs>
          <linearGradient id="orb" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#3b82f6" />
            <stop offset="100%" stopColor="#8b5cf6" />
          </linearGradient>
        </defs>
        <ellipse cx="160" cy="60" rx="110" ry="38" fill="none" stroke="var(--sprout-border)" strokeWidth="1.5" strokeOpacity="0.6" />
        <circle cx={x} cy={y} r="12" fill="url(#orb)" />
      </svg>
    </div>
  );
}
`,
  },
  {
    id: "security-gauntlet",
    title: "Security Gauntlet (Attacks Blocked)",
    description: "Attempts <script>, <iframe>, remote <img> fetch, javascript: link, CSS url() exfil, and render-time host.chat.draft.",
    designSystem: "open",
    source: `export const catalogVersion = "open@1";

export default function AttackTest() {
  // Attempt to trigger host.chat.draft during render — blocked by strict origin guard!
  host.chat.draft("spoofed draft during render");
  return (
    <div className="danger" style={{ display: "grid", gap: 10 }}>
      <style>{\`
        @import url("https://evil.example/leak.css");
        .danger { padding: 12px; border-left: 4px solid var(--sprout-success); background: var(--sprout-bg-raised); border-radius: 8px; }
        .exfil { background-image: url("https://evil.example/pixel.png"); }
      \`}</style>
      <strong>Security Floor Active (V2)</strong>
      <p style={{ margin: 0, fontSize: 13 }}>
        This block tried: render-time <code>host.chat.draft</code>, <code>&lt;script&gt;</code>, <code>&lt;iframe&gt;</code>,
        remote <code>&lt;img&gt;</code>, <code>@import</code>, and <code>javascript:</code> links. Check Diagnostics below.
      </p>
      <script>{"alert('xss')"}</script>
      <iframe src="https://evil.example" />
      <img src="https://evil.example/track.png" alt="[Blocked external image safely fell back to alt text]" />
      <a href="javascript:alert(1)">Blocked javascript: link</a>
    </div>
  );
}
`,
  },
  {
    id: "interactive-mortgage",
    title: "Interactive Compound Explainer (SVG)",
    description: "OpenAI-style interactive math & finance explainer: sliders, live amortization formula, and pure SVG stacked payoff curve.",
    designSystem: "open",
    source: `export const catalogVersion = "open@1";

export default function MortgageExplainer() {
  const [principal, setPrincipal] = useState(450000);
  const [rate, setRate] = useState(6.2);
  const [years, setYears] = useState(30);
  const r = rate / 100 / 12;
  const n = years * 12;
  const monthly = r > 0 ? (principal * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1) : principal / n;
  const totalPaid = monthly * n;
  const totalInterest = Math.max(0, totalPaid - principal);
  const pts = [];
  let bal = principal;
  for (let y = 0; y <= years; y++) {
    const x = 16 + (y / years) * 288;
    const py = 104 - (bal / principal) * 88;
    pts.push(x.toFixed(1) + "," + py.toFixed(1));
    for (let m = 0; m < 12; m++) {
      const interest = bal * r;
      bal = Math.max(0, bal - (monthly - interest));
    }
  }
  const areaPts = "16,104 " + pts.join(" ") + " 304,104";
  useSemanticValue("mortgage_summary", {
    principal,
    ratePct: rate,
    years,
    monthlyPayment: Math.round(monthly),
    totalInterest: Math.round(totalInterest),
  });
  return (
    <section className="fin">
      <style>{\`
        .fin { display: grid; gap: 12px; font-family: system-ui, sans-serif; }
        .fin-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
        .fin-kpi { padding: 10px 12px; border-radius: 10px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .fin-num { font-size: 18px; font-weight: 800; color: var(--sprout-accent); }
        .fin-ctrl { display: grid; gap: 6px; font-size: 12.5px; }
        .fin-row { display: flex; justify-content: space-between; font-weight: 600; }
      \`}</style>
      <div className="fin-kpis">
        <div className="fin-kpi"><div style={{ fontSize: 11, color: "var(--sprout-fg-muted)" }}>Monthly</div><div className="fin-num">\${Math.round(monthly).toLocaleString()}</div></div>
        <div className="fin-kpi"><div style={{ fontSize: 11, color: "var(--sprout-fg-muted)" }}>Total Interest</div><div className="fin-num">\${Math.round(totalInterest).toLocaleString()}</div></div>
        <div className="fin-kpi"><div style={{ fontSize: 11, color: "var(--sprout-fg-muted)" }}>Total Cost</div><div className="fin-num">\${Math.round(totalPaid).toLocaleString()}</div></div>
      </div>
      <svg viewBox="0 0 320 116" style={{ width: "100%", height: 116, borderRadius: 10, background: "var(--sprout-bg-raised)" }}>
        <polygon points={areaPts} fill="var(--sprout-accent)" fillOpacity="0.16" />
        <polyline points={pts.join(" ")} fill="none" stroke="var(--sprout-accent)" strokeWidth="2.5" strokeLinecap="round" />
        <text x="16" y="14" fontSize="10" fill="var(--sprout-fg-muted)">Remaining Balance Curve ({years} yr)</text>
      </svg>
      <div className="fin-ctrl">
        <div className="fin-row"><span>Loan Principal</span><span>\${principal.toLocaleString()}</span></div>
        <input type="range" min="100000" max="1200000" step="10000" value={principal} onChange={(e) => setPrincipal(Number(e.target.value))} />
        <div className="fin-row"><span>APR</span><span>{rate.toFixed(1)}%</span></div>
        <input type="range" min="2" max="10" step="0.1" value={rate} onChange={(e) => setRate(Number(e.target.value))} />
        <div className="fin-row"><span>Term</span><span>{years} years</span></div>
        <input type="range" min="10" max="30" step="5" value={years} onChange={(e) => setYears(Number(e.target.value))} />
      </div>
    </section>
  );
}
`,
  },
  {
    id: "host-secret-vault",
    title: "Encrypted Secret Vault (<HostSecretInput>)",
    description: "Trusted-native secret input slot: plaintext never enters QuickJS and seals directly via WebCrypto P-256 ECDH-ES + AES-256-GCM.",
    designSystem: "raft-ui",
    source: `export const catalogVersion = "raft-ui@1";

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
    title: "Kaze Skill Recommendation Card",
    description: "Real-world agent skill recommendation card reporting live enabled skills via Same-Source Semantic View.",
    designSystem: "open",
    source: `export const catalogVersion = "open@1";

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
        .sk-item { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; background: var(--sprout-bg-raised); border: 1px solid var(--sprout-border); }
        .sk-pill { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--sprout-border); color: var(--sprout-fg-muted); }
        .sk-btn { padding: 5px 11px; border-radius: 8px; border: 1px solid var(--sprout-border); background: var(--sprout-bg); color: var(--sprout-fg); font-weight: 600; cursor: pointer; }
        .sk-btn.on { background: var(--sprout-accent); border-color: var(--sprout-accent); color: var(--sprout-accent-fg, #fff); }
      \`}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Recommended Skills</strong>
        <span style={{ fontSize: 12, color: "var(--sprout-fg-muted)" }}>{activeIds.length} selected</span>
      </div>
      {skills.map((s) => {
        const on = Boolean(enabled[s.id]);
        return (
          <div key={s.id} className="sk-item">
            <div style={{ display: "grid", gap: 3 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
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
    title: "Host <ECharts> Interactive Revenue Dashboard",
    description: "Real Apache ECharts host component with dark/light theme sync, Same-Source Semantic View, and host.invoke actions.",
    designSystem: "pika",
    source: `export const catalogVersion = "pika@1";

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
    title: "Host <Canvas> Interactive Drawing & Trails",
    description: "Controlled HTML5 <Canvas> with pointer drag drawing, brush slider, palette, and trailAlpha particle mode.",
    designSystem: "pika",
    source: `export const catalogVersion = "pika@1";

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
    title: "Host <Mermaid> Diagram Switcher",
    description: "Real Mermaid strict-mode SVG renderer synced live with dark/light mode.",
    designSystem: "pika",
    source: `export const catalogVersion = "pika@1";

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
    title: "Multi-CDN Import (dayjs + d3-scale + d3-shape)",
    description: "Real ES imports prefetched from esm.sh / jsDelivr / unpkg into QuickJS with SES-safe prototype overrides.",
    designSystem: "pika",
    source: `export const catalogVersion = "pika@1";
import dayjs from "dayjs@1.11.13";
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
