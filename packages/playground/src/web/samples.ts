import type { DesignSystemId } from "./pikaCatalog";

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
    description: "Full CSS Grid, linear-gradient, scoped <style>, @keyframes, range input, and reactive --sprout-* tokens.",
    designSystem: "open",
    source: `export default function CreativeCard() {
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
    title: "Raft Design Poll + host.chat.{draft, send}",
    description: "Combines @botiverse/raft-ui components, useSharedState, host.chat.draft, and quiet host.chat.send({ action, data }).",
    designSystem: "raft-ui",
    source: `export default function TeamPoll() {
  const [votes, setVotes] = useSharedState("votes", { Web: 3, Mobile: 2, Docs: 1 });
  const [note, setNote] = useState("");
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  const cast = (k) => setVotes((v) => ({ ...v, [k]: (v[k] || 0) + 1 }));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sprint Priority Poll</CardTitle>
        <CardDescription>Click to vote (shared state) or notify the agent via host.chat.send.</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          {Object.entries(votes).map(([k, n]) => (
            <Row key={k} justify="between" align="center" gap="md">
              <div style={{ flex: 1 }}>
                <Progress label={k} value={n} max={total} showValue variant="primary" size="sm" />
              </div>
              <Button size="sm" variant="outline" onClick={() => cast(k)}>Vote ({n})</Button>
            </Row>
          ))}
          <Input label="Optional note" placeholder="Type a note (IME-safe)…" value={note} onChange={(e) => setNote(e.target.value)} />
        </Stack>
      </CardContent>
      <CardFooter>
        <Row gap="sm" justify="end" style={{ width: "100%" }}>
          <Button size="sm" variant="ghost" onClick={() => host.chat.draft(note || "Checked the sprint poll!")}>Draft in Composer</Button>
          <Button size="sm" variant="primary" onClick={() => host.chat.send({ action: "vote_summary", data: { votes, note } })}>Send Quiet Action</Button>
        </Row>
      </CardFooter>
    </Card>
  );
}
`,
  },
  {
    id: "pika-poll",
    title: "Pika Design System Card + Slider",
    description: "Same Sprout runtime, switched to Pika (@pika-lab/react) host components + free custom CSS Grid layout.",
    designSystem: "pika",
    source: `export default function PikaSprintCard() {
  const [votes, setVotes] = useSharedState("votes", { Web: 4, Mobile: 2, AX: 5 });
  const [confidence, setConfidence] = useState(80);
  const [ready, setReady] = useState(true);
  const total = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
  const cast = (k) => setVotes((v) => ({ ...v, [k]: (v[k] || 0) + 1 }));
  return (
    <Card title="Sprint Priority (Pika Host)" size="small">
      <Flex vertical size="medium">
        {Object.entries(votes).map(([k, n]) => (
          <div key={k} style={{ display: "grid", gridTemplateColumns: "64px 1fr auto", gap: 10, alignItems: "center" }}>
            <Text strong>{k}</Text>
            <LinearProgress percentage={Math.round((n / total) * 100)} />
            <Button size="small" secondary onClick={() => cast(k)}>Vote ({n})</Button>
          </div>
        ))}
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
          <Flex size="small">
            <Button size="small" ghost onClick={() => host.chat.draft("Pika poll confidence: " + confidence + "%")}>Draft</Button>
            <Button size="small" type="primary" onClick={() => host.chat.send({ action: "pika_vote", data: { votes, confidence, ready } })}>Submit</Button>
          </Flex>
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
    source: `export default function OrbitClock() {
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
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text weight="bold">Host-Clock Animation</Text>
        <Badge variant={reduced ? "warning" : "success"}>{reduced ? "Reduced motion" : ticks + "s"}</Badge>
      </Row>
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
    </Stack>
  );
}
`,
  },
  {
    id: "security-gauntlet",
    title: "Security Gauntlet (Attacks Blocked)",
    description: "Attempts <script>, <iframe>, remote <img> fetch, javascript: link, CSS url() exfil, and render-time host.chat.send.",
    designSystem: "open",
    source: `export default function AttackTest() {
  // Attempt to trigger host.chat.send during render — blocked by strict origin guard!
  host.chat.send({ text: "spoofed send during render" });
  return (
    <div className="danger" style={{ display: "grid", gap: 10 }}>
      <style>{\`
        @import url("https://evil.example/leak.css");
        .danger { padding: 12px; border-left: 4px solid var(--sprout-success); background: var(--sprout-bg-raised); border-radius: 8px; }
        .exfil { background-image: url("https://evil.example/pixel.png"); }
      \`}</style>
      <strong>Security Floor Active</strong>
      <p style={{ margin: 0, fontSize: 13 }}>
        This block tried: render-time <code>host.chat.send</code>, <code>&lt;script&gt;</code>, <code>&lt;iframe&gt;</code>,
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
];
