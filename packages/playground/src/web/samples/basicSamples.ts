import type { DemoSample } from "./types";

export const BASIC_DEMO_SAMPLES: DemoSample[] = [
  {
    id: "arbitrary-css",
    title: "Arbitrary HTML, CSS Grid, and keyframes",
    description: "Full CSS Grid, linear-gradient, scoped <style>, @keyframes, range input, and reactive --sprout-* tokens in V2.",
    designSystem: "open",
    source: `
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
    title: "Raft Design V2 poll with stage lock",
    description: "Declarative export const shared (perUser + stage + wake), @botiverse/raft-ui components, and host.chat.draft.",
    designSystem: "raft-ui",
    source: `export const shared = {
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
    title: "Pika Design V2 card and slider",
    description: "Same Sprout V2 runtime, switched to Pika (@pika-lab/react) components + declarative shared state + custom CSS Grid.",
    designSystem: "pika",
    source: `export const shared = {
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
    title: "Animated SVG with timers and reduced motion",
    description: "Host-ticked requestAnimationFrame & setInterval that automatically pause offscreen or under reduced motion.",
    designSystem: "raft-ui",
    source: `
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
    title: "Security gauntlet (attacks blocked)",
    description: "Attempts <script>, <iframe>, remote <img> fetch, javascript: link, CSS url() exfil, and render-time host.chat.draft.",
    designSystem: "open",
    source: `
export default function AttackTest() {
  // Attempt to trigger host.chat.draft during render — blocked by strict origin guard!
  host.chat.draft("spoofed draft during render");
  return (
    <div className="danger" style={{ display: "grid", gap: 10 }}>
      <style>{\`
        @import url("https://evil.example/leak.css");
        .danger { padding: 12px; border: 1px solid var(--sprout-border); background: var(--sprout-bg-raised); border-radius: var(--sprout-radius, 8px); }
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
    title: "Interactive compound explainer (SVG)",
    description: "OpenAI-style interactive math & finance explainer: sliders, live amortization formula, and pure SVG stacked payoff curve.",
    designSystem: "open",
    source: `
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
        .fin-num { font-size: 18px; font-weight: 800; color: var(--sprout-accent-text, var(--sprout-accent)); }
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
];
