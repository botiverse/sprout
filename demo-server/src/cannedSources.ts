/**
 * The sources the scripted provider answers with. Deterministic text, written for the
 * raft-ui catalog under portable/1. The page imports TODO_SOURCE as a sample too.
 */
export const TODO_ITEMS = ["Draft the spec", "Extract the compiler", "Write the renderer", "Run it on a phone"];

export const TODO_SOURCE = `const ITEMS = ${JSON.stringify(TODO_ITEMS)};

export default function Todos() {
  const [done, setDone] = useSharedState("done", {});
  const [note, setNote] = useSharedState("note", "");
  const [summary] = useSharedState("summary", "");
  const count = ITEMS.filter((item) => done[item]).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared to-do list</CardTitle>
        <CardDescription>{count} of {ITEMS.length} done. Ticks, the note and the agent's summary are shared state on the server.</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          <Progress value={count} max={ITEMS.length} label="Progress" showValue />
          {ITEMS.map((item) => (
            <Checkbox key={item} label={item} checked={done[item] === true} onCheckedChange={(c) => setDone({ ...done, [item]: c })} />
          ))}
          <Input label="Note" value={note} onChange={(e) => setNote(e.target.value)} />
          <Text>{summary ? "Agent's summary: " + summary : "No summary yet."}</Text>
          <Row gap="sm" wrap>
            <Button variant="primary" onClick={() => raft.reply("summarize")}>Ask the agent to summarize</Button>
            <Button onClick={() => raft.reply("restyle")}>Ask for a new version</Button>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}
`;

/** What the scripted agent sends as "a new source revision" of the to-do surface. */
export const TODO_SOURCE_REVISED = TODO_SOURCE.replace("<CardTitle>Shared to-do list</CardTitle>", "<CardTitle>Shared to-do list (revised by the agent)</CardTitle>");

export const COUNTER_SOURCE = `export default function Counter() {
  const [n, setN] = useSharedState("count", 0);
  return (
    <Row gap="sm" wrap>
      <Button onClick={() => setN(n - 1)}>-</Button>
      <Text>{n}</Text>
      <Button variant="primary" onClick={() => setN(n + 1)}>+</Button>
      <Button onClick={() => raft.reply("summarize")}>Summarize</Button>
    </Row>
  );
}
`;
