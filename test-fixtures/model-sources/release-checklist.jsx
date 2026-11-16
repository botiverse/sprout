const TEAM = ["Ana", "Ben", "Chen", "Dee", "Unassigned"];
const PHASES = ["Pre-release", "Release", "Post-release"];
const INITIAL = [
  { id: 1, phase: "Pre-release", title: "Freeze main branch", owner: "Ana", done: false },
  { id: 2, phase: "Pre-release", title: "Run full regression suite", owner: "Ben", done: false },
  { id: 3, phase: "Pre-release", title: "Update changelog & version", owner: "Chen", done: false },
  { id: 4, phase: "Pre-release", title: "Security & dependency audit", owner: "Dee", done: false },
  { id: 5, phase: "Release", title: "Tag release & build artifacts", owner: "Ana", done: false },
  { id: 6, phase: "Release", title: "Deploy to staging, smoke test", owner: "Ben", done: false },
  { id: 7, phase: "Release", title: "Deploy to production", owner: "Ana", done: false },
  { id: 8, phase: "Post-release", title: "Monitor errors & metrics (24h)", owner: "Dee", done: false },
  { id: 9, phase: "Post-release", title: "Publish release notes", owner: "Chen", done: false },
  { id: 10, phase: "Post-release", title: "Retro & close milestone", owner: "Unassigned", done: false },
];

export default function ReleaseChecklist() {
  const [items, setItems] = useSharedState("items", INITIAL);
  const [draft, setDraft] = useState("");
  const [phase, setPhase] = useState("Pre-release");

  const done = items.filter((i) => i.done).length;
  const total = items.length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const variant = pct === 100 ? "success" : pct >= 50 ? "information" : "warning";

  const toggle = (id, checked) =>
    setItems(items.map((i) => (i.id === id ? { ...i, done: checked } : i)));
  const cycleOwner = (id) =>
    setItems(items.map((i) => {
      if (i.id !== id) return i;
      const next = TEAM[(TEAM.indexOf(i.owner) + 1) % TEAM.length];
      return { ...i, owner: next };
    }));
  const remove = (id) => setItems(items.filter((i) => i.id !== id));
  const add = () => {
    const title = draft.trim();
    if (!title) return;
    const id = items.reduce((m, i) => Math.max(m, i.id), 0) + 1;
    setItems([...items, { id, phase, title, owner: "Unassigned", done: false }]);
    setDraft("");
  };

  return (
    <Card>
      <CardHeader>
        <Row justify="between" align="center">
          <CardTitle>🚀 Release v2.4.0 checklist</CardTitle>
          <Badge variant={pct === 100 ? "success" : "muted"} appearance="soft">
            {pct === 100 ? "Ready to ship" : `${total - done} left`}
          </Badge>
        </Row>
        <CardDescription>Click an owner to reassign. Progress is shared with everyone.</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          <Progress value={done} max={Math.max(total, 1)} label={`${done} of ${total} done`} showValue variant={variant} size="md" />
          {PHASES.map((ph) => {
            const list = items.filter((i) => i.phase === ph);
            if (!list.length) return null;
            const d = list.filter((i) => i.done).length;
            return (
              <Stack key={ph} gap="xs">
                <Row justify="between" align="center">
                  <Text weight="bold">{ph}</Text>
                  <Text size="small" tone="muted">{d}/{list.length}</Text>
                </Row>
                {list.map((it) => (
                  <Row key={it.id} justify="between" align="center" gap="sm">
                    <Checkbox label={it.title} checked={it.done} onCheckedChange={(c) => toggle(it.id, c)} />
                    <Row gap="xs" align="center">
                      <div onClick={() => cycleOwner(it.id)} style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Avatar name={it.owner} size="xs" />
                        <Badge variant={it.owner === "Unassigned" ? "warning" : "default"} appearance="outline">{it.owner}</Badge>
                      </div>
                      <Button variant="ghost" size="xs" onClick={() => remove(it.id)}>✕</Button>
                    </Row>
                  </Row>
                ))}
                <Divider />
              </Stack>
            );
          })}
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {PHASES.map((p) => (
                <Button key={p} size="xs" variant={phase === p ? "primary" : "outline"} onClick={() => setPhase(p)}>{p}</Button>
              ))}
            </Row>
            <Row gap="sm" align="end">
              <Input placeholder="Add a task…" value={draft} onChange={(e) => setDraft(e.target.value)} />
              <Button variant="primary" onClick={add} disabled={!draft.trim()}>Add</Button>
            </Row>
          </Stack>
        </Stack>
      </CardContent>
      <CardFooter>
        <Row gap="sm">
          <Button variant="outline" size="sm" onClick={() => setItems(items.map((i) => ({ ...i, done: false })))}>Reset ticks</Button>
          <Button variant="success" size="sm" disabled={pct !== 100} onClick={() => raft.reply("Release checklist complete — ready to ship!")}>Sign off release</Button>
        </Row>
      </CardFooter>
    </Card>
  );
}
