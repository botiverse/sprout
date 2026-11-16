const DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
const today0 = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); };
const LETTERS = ["S", "M", "T", "W", "T", "F", "S"];

function lastDays(n) {
  const t = today0();
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(t.getFullYear(), t.getMonth(), t.getDate() - i));
  return out;
}
function currentStreak(list) {
  const set = new Set(list);
  const d = today0();
  if (!set.has(keyOf(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (set.has(keyOf(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
function bestStreak(list) {
  const s = [...new Set(list)].sort();
  let best = 0, run = 0, prev = null;
  for (const k of s) {
    const d = parse(k);
    run = prev && Math.round((d - prev) / DAY) === 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = d;
  }
  return best;
}

export default function HabitTracker() {
  const [habits, setHabits] = useSharedState("habits", [
    { id: "h1", name: "Drink water", emoji: "💧" },
    { id: "h2", name: "Read 20 min", emoji: "📚" },
    { id: "h3", name: "Exercise", emoji: "🏃" },
  ]);
  const [done, setDone] = useSharedState("done", {});
  const [draft, setDraft] = useState("");
  const days = lastDays(7);
  const todayKey = keyOf(today0());

  const toggle = (hid, k) => {
    const list = done[hid] || [];
    const next = list.includes(k) ? list.filter((x) => x !== k) : [...list, k];
    setDone({ ...done, [hid]: next });
  };
  const add = () => {
    const name = draft.trim();
    if (!name) return;
    setHabits([...habits, { id: "h" + Date.now(), name, emoji: "⭐" }]);
    setDraft("");
  };
  const remove = (hid) => {
    setHabits(habits.filter((h) => h.id !== hid));
    const { [hid]: _, ...rest } = done;
    setDone(rest);
  };
  const doneToday = habits.filter((h) => (done[h.id] || []).includes(todayKey)).length;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Habit tracker</CardTitle>
        <CardDescription>Tap a circle to mark a day done.</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          <Progress value={doneToday} max={Math.max(habits.length, 1)} label={`Today: ${doneToday} of ${habits.length}`} variant="success" size="sm" />
          <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 6 }}>
            <div style={{ width: 160 }} />
            {days.map((d) => (
              <div key={keyOf(d)} style={{ width: 32, alignItems: "center", fontSize: 11, opacity: 0.7, fontWeight: keyOf(d) === todayKey ? "bold" : "normal" }}>
                {`${LETTERS[d.getDay()]} ${d.getDate()}`}
              </div>
            ))}
            <div style={{ width: 90, alignItems: "center", fontSize: 11, opacity: 0.7 }}>Streak · Best</div>
          </div>
          {habits.map((h) => {
            const list = done[h.id] || [];
            const cur = currentStreak(list);
            const best = bestStreak(list);
            return (
              <div key={h.id} style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 6 }}>
                <div style={{ width: 160, flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <span ariaLabel={`Remove ${h.name}`} onClick={() => remove(h.id)} style={{ fontSize: 12, color: "#999999" }}>✕</span>
                  <span style={{ fontSize: 14 }}>{`${h.emoji} ${h.name}`}</span>
                </div>
                {days.map((d) => {
                  const k = keyOf(d);
                  const on = list.includes(k);
                  return (
                    <div key={k} onClick={() => toggle(h.id, k)} ariaLabel={`${h.name} ${k} ${on ? "done" : "not done"}`}
                      style={{ width: 32, height: 32, borderRadius: 16, borderWidth: 2, alignItems: "center", justifyContent: "center",
                        borderColor: on ? "#16a34a" : k === todayKey ? "#16a34a88" : "#88888866",
                        backgroundColor: on ? "#22c55e" : "transparent", color: "white", fontSize: 14, fontWeight: "bold" }}>
                      {on ? "✓" : ""}
                    </div>
                  );
                })}
                <div style={{ width: 90, flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 4 }}>
                  <Badge variant={cur > 0 ? "warning" : "muted"} appearance="soft">{`🔥 ${cur}`}</Badge>
                  <span style={{ fontSize: 12 }}>{`· ${best}`}</span>
                </div>
              </div>
            );
          })}
          {habits.length === 0 && <Text tone="muted">No habits yet. Add one below.</Text>}
          <Divider />
          <Row gap="sm" align="end">
            <Input placeholder="New habit, e.g. Meditate" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <Button variant="primary" onClick={add} disabled={!draft.trim()}>Add habit</Button>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}
