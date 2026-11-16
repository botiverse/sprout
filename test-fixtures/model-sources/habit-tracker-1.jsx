const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const START = [
  { id: "h1", name: "💧 Drink water" },
  { id: "h2", name: "🏃 Exercise" },
  { id: "h3", name: "📖 Read 20 min" },
  { id: "h4", name: "🧘 Meditate" },
];

function Cell({ on, onClick }) {
  return (
    <div
      onClick={onClick}
      ariaLabel={on ? "Done" : "Not done"}
      style={{
        width: 36, height: 36, borderRadius: 8, borderWidth: 2,
        borderColor: on ? "#22a06b" : "#8888884d",
        backgroundColor: on ? "#22a06b" : "transparent",
        alignItems: "center", justifyContent: "center",
        color: "white", fontSize: 18, fontWeight: "bold",
      }}
    >
      {on ? "✓" : ""}
    </div>
  );
}

export default function HabitTracker() {
  const [habits, setHabits] = useSharedState("habits", START);
  const [ticks, setTicks] = useSharedState("ticks", {});
  const [week, setWeek] = useSharedState("week", 1);
  const [history, setHistory] = useSharedState("history", []);
  const [draft, setDraft] = useState("");

  const toggle = (hid, d) => {
    const k = hid + "-" + d;
    const next = { ...ticks };
    if (next[k]) delete next[k]; else next[k] = true;
    setTicks(next);
  };

  const countFor = (hid) => DAYS.filter((_, d) => ticks[hid + "-" + d]).length;
  const total = habits.reduce((s, h) => s + countFor(h.id), 0);
  const possible = habits.length * 7;

  const addHabit = () => {
    const name = draft.trim();
    if (!name) return;
    setHabits([...habits, { id: "h" + Date.now(), name }]);
    setDraft("");
  };

  const removeHabit = (hid) => setHabits(habits.filter((h) => h.id !== hid));

  const newWeek = () => {
    setHistory([...history.slice(-7), { week, done: total, possible }]);
    setTicks({});
    setWeek(week + 1);
  };

  return (
    <Card>
      <CardHeader>
        <Row justify="between" align="center">
          <Stack gap="xs">
            <CardTitle>Week {week}</CardTitle>
            <CardDescription>{total} of {possible} check-ins done</CardDescription>
          </Stack>
          <Button variant="primary" onClick={newWeek}>New week</Button>
        </Row>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          <Progress value={total} max={Math.max(possible, 1)} variant="success" size="sm" />
          <div style={{ gap: 6 }}>
            <div style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
              <div style={{ width: 150 }} />
              {DAYS.map((d) => (
                <div key={d} style={{ width: 36, alignItems: "center", fontSize: 12, opacity: 0.7, fontWeight: "bold" }}>{d}</div>
              ))}
              <div style={{ width: 40, alignItems: "center", fontSize: 12, opacity: 0.7 }}>Total</div>
            </div>
            {habits.map((h) => {
              const c = countFor(h.id);
              return (
                <div key={h.id} style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                  <div style={{ width: 150, flexDirection: "row", gap: 6, alignItems: "center" }}>
                    <div onClick={() => removeHabit(h.id)} ariaLabel={"Remove " + h.name} style={{ opacity: 0.4, fontSize: 14, width: 14 }}>×</div>
                    <div style={{ fontSize: 14, maxWidth: 130 }}>{h.name}</div>
                  </div>
                  {DAYS.map((_, d) => (
                    <Cell key={d} on={!!ticks[h.id + "-" + d]} onClick={() => toggle(h.id, d)} />
                  ))}
                  <div style={{ width: 40, alignItems: "center" }}>
                    <Badge variant={c === 7 ? "success" : c > 0 ? "information" : "muted"} appearance="soft">{c}/7</Badge>
                  </div>
                </div>
              );
            })}
            {habits.length === 0 && <Text tone="muted" size="small">No habits yet. Add one below.</Text>}
          </div>
          <Row gap="sm" align="end">
            <Input placeholder="New habit, e.g. 🥦 Eat veggies" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <Button variant="outline" onClick={addHabit} disabled={!draft.trim()}>Add</Button>
          </Row>
          {history.length > 0 && (
            <Row gap="xs" wrap>
              <Text size="small" tone="muted">Past weeks:</Text>
              {history.map((w) => (
                <Badge key={w.week} variant="muted" appearance="outline">W{w.week}: {w.done}/{w.possible}</Badge>
              ))}
            </Row>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
}
