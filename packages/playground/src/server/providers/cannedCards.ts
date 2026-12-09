/**
 * Deterministic canned Sprout V2 replies used by `ScriptedProvider`.
 */

export const CANNED_POLL_RAFT = `Here is an interactive shared V2 poll styled with **Raft Design** + custom CSS Grid bars:

\`\`\`sprout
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

export const CANNED_POLL_PIKA = `Here is an interactive shared V2 poll styled with **Pika** (\`@pika-lab/react\`) components:

\`\`\`sprout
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

export const CANNED_POLL_OPEN = `Here is an interactive shared V2 poll crafted with **pure HTML & CSS** (no host component library):

\`\`\`sprout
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

export const CANNED_DASHBOARD = `Here is a custom HTML/CSS Grid + SVG dashboard (allowlisted HTML/CSS/SVG directly inside Sprout V2):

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

export const CANNED_CHECKLIST_RAFT = `Here is a collaborative shared **Release Checklist** with 5-second undoable deletes and real-time progress:

\`\`\`sprout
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

export const CANNED_SKILL_PICKER = `Here is a **Kaze Skill Recommendation Card** built with allowlisted HTML/CSS Grid + interactive toggles:

\`\`\`sprout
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
