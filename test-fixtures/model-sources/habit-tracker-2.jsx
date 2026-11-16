const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const START = {
  week: 1,
  habits: [
    { id: "h1", name: "💧 Drink water" },
    { id: "h2", name: "🏃 Exercise" },
    { id: "h3", name: "📖 Read 20 min" },
    { id: "h4", name: "🧘 Meditate" },
  ],
  ticks: {},
  nextId: 5,
};

function Cell({ on, onClick }) {
  return (
    <div
      onClick={onClick}
      style={{
        width: 36, height: 36, borderRadius: 8, borderWidth: 2,
        borderColor: on ? "#16a34a" : "#9ca3af66",
        backgroundColor: on ? "#22c55e" : "transparent",
        color: "#ffffff", fontSize: 18, fontWeight: "bold",
        alignItems: "center", justifyContent: "center", display: "flex",
      }}
    >
      {on ? "✓" : ""}
    </div>
  );
}

export default function HabitTracker() {
  const [data, setData] = useSharedState("tracker", START);
  const [draft, setDraft] = useState("");
  const { habits, ticks, week } = data;

  const toggle = (hid, d) => {
    const k = hid + "-" + d;
    const next = { ...ticks };
    if (next[k]) delete next[k]; else next[k] = true;
    setData({ ...data, ticks: next });
  };
  const add = () => {
    const name = draft.trim();
    if (!name) return;
    setData({ ...data, habits: [...habits, { id: "h" + data.nextId, name }], nextId: data.nextId + 1 });
    setDraft("");
  };
  const remove = (hid) => {
    const next = {};
    Object.keys(ticks).forEach((k) => { if (!k.startsWith(hid + "-")) next[k] = true; });
    setData({ ...data, habits: habits.filter((h) => h.id !== hid), ticks: next });
  };
  const newWeek = () => setData({ ...data, ticks: {}, week: week + 1 });

  const countFor = (hid) => DAYS.filter((_, d) => ticks[hid + "-" + d]).length;
  const total = habits.length * 7;
  const done = habits.reduce((s, h) => s + countFor(h.id), 0);

  return (
    <Card>
      <CardHeader>
        <Row justify="between" align="center">
          <Stack gap="xs">
            <CardTitle>Week {week}</CardTitle>
            <CardDescription>{done} of {total} check-ins done</CardDescription>
          </Stack>
          <Button variant="primary" onClick={newWeek}>New week</Button>
        </Row>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          <Progress value={done} max={Math.max(total, 1)} variant="success" size="sm" />
          <div style={{ gap: 6 }}>
            <div style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
              <div style={{ width: 150 }}><Text size="small" tone="muted">Habit</Text></div>
              {DAYS.map((d) => (
                <div key={d} style={{ width: 36, alignItems: "center" }}>
                  <Text size="small" tone="muted" weight="bold">{d}</Text>
                </div>
              ))}
              <div style={{ width: 44, alignItems: "center" }}><Text size="small" tone="muted">Total</Text></div>
            </div>
            {habits.map((h) => (
              <div key={h.id} style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                <div style={{ width: 150, flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <div onClick={() => remove(h.id)} style={{ width: 18, alignItems: "center", opacity: 0.5 }}>
                    <span style={{ fontSize: 12 }}>✕</span>
                  </div>
                  <span style={{ fontSize: 14 }}>{h.name}</span>
                </div>
                {DAYS.map((d, i) => (
                  <Cell key={d} on={!!ticks[h.id + "-" + i]} onClick={() => toggle(h.id, i)} />
                ))}
                <div style={{ width: 44, alignItems: "center" }}>
                  <Badge variant={countFor(h.id) === 7 ? "success" : "muted"} appearance="soft">
                    {countFor(h.id)}/7
                  </Badge>
                </div>
              </div>
            ))}
            {habits.length === 0 && <Text tone="muted">No habits yet. Add one below.</Text>}
          </div>
          <Divider />
          <Row gap="sm" align="end">
            <Input placeholder="New habit, e.g. 🥗 Eat veggies" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <Button variant="outline" onClick={add} disabled={!draft.trim()}>Add habit</Button>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}
