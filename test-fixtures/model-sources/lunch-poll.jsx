const DEFAULT_OPTIONS = [
  { id: "pizza", label: "🍕 Pizza" },
  { id: "sushi", label: "🍣 Sushi" },
  { id: "tacos", label: "🌮 Tacos" },
  { id: "salad", label: "🥗 Salad bar" },
  { id: "burgers", label: "🍔 Burgers" },
];

export default function LunchPoll() {
  const [options, setOptions] = useSharedState("options", DEFAULT_OPTIONS);
  const [votes, setVotes] = useSharedState("votes", {});
  const [myVote, setMyVote] = useState(null);
  const [newPlace, setNewPlace] = useState("");

  const total = options.reduce((s, o) => s + (votes[o.id] || 0), 0);
  const top = Math.max(0, ...options.map((o) => votes[o.id] || 0));

  const vote = (id) => {
    const next = { ...votes };
    if (myVote) next[myVote] = Math.max(0, (next[myVote] || 0) - 1);
    if (myVote === id) {
      setMyVote(null);
    } else {
      next[id] = (next[id] || 0) + 1;
      setMyVote(id);
    }
    setVotes(next);
  };

  const addPlace = () => {
    const label = newPlace.trim();
    if (!label) return;
    if (options.some((o) => o.label.toLowerCase() === label.toLowerCase())) return;
    const id = "opt-" + Date.now();
    setOptions([...options, { id, label }]);
    setNewPlace("");
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Where should we get lunch?</CardTitle>
        <CardDescription>
          {total === 0 ? "No votes yet. Be the first!" : `${total} vote${total === 1 ? "" : "s"} so far`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          {options.map((o) => {
            const n = votes[o.id] || 0;
            const mine = myVote === o.id;
            const leading = n > 0 && n === top;
            return (
              <div
                key={o.id}
                onClick={() => vote(o.id)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: 10,
                  borderWidth: 2,
                  borderRadius: 10,
                  borderColor: mine ? "#3b82f6" : "#88888840",
                  backgroundColor: mine ? "#3b82f61a" : "transparent",
                }}
              >
                <Row justify="between" align="center">
                  <Row gap="xs" align="center">
                    <Text weight={mine ? "bold" : "regular"}>{o.label}</Text>
                    {leading && <Badge variant="success" appearance="soft">Leading</Badge>}
                    {mine && <Badge variant="information" appearance="soft">Your vote</Badge>}
                  </Row>
                  <Text size="small" tone="muted">
                    {n} · {total ? Math.round((n / total) * 100) : 0}%
                  </Text>
                </Row>
                <Progress value={n} max={Math.max(total, 1)} size="sm" variant={leading ? "success" : "primary"} />
              </div>
            );
          })}
        </Stack>
      </CardContent>
      <CardFooter>
        <Stack gap="sm">
          <Row gap="sm" align="end">
            <Input
              placeholder="Add another place…"
              value={newPlace}
              onChange={(e) => setNewPlace(e.target.value)}
            />
            <Button variant="outline" onClick={addPlace} disabled={!newPlace.trim()}>
              Add
            </Button>
          </Row>
          <Text size="small" tone="muted">Click an option to vote. Click it again to take your vote back.</Text>
        </Stack>
      </CardFooter>
    </Card>
  );
}
