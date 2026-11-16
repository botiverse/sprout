/**
 * Sources written to break cache cells (stream/emit.ts): each has something a cell must
 * not get wrong. tests/genuiCells.test.ts streams every one of them character by
 * character and compares the tree with cells against the tree without, at every
 * prefix; the lab page offers them too.
 */

export const CELL_SOURCES: Record<string, string> = {
  // The root comes first; what it uses is declared after it, statement by statement.
  exportFirst: `export default function Board() {
  const [open, setOpen] = useState(0);
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Badge variant={TONES[open]}>{LABELS[open]}</Badge>
        <Text>{describe(open)}</Text>
      </Row>
      <Stack gap="xs">
        {LABELS.map((label, i) => (
          <Line key={label} label={label} active={i === open} onPick={() => setOpen(i)} />
        ))}
      </Stack>
    </Stack>
  );
}
const LABELS = ["one", "two", "three"];
const TONES = ["success", "warning", "danger"];
function describe(i) {
  return LABELS[i] + " of " + LABELS.length + SUFFIX;
}
const SUFFIX = "!";
function Line({ label, active, onPick }) {
  return (
    <Row justify="between">
      <Text weight={active ? "bold" : "regular"}>{label}</Text>
      <Button size="sm" onClick={onPick}>{active ? "open" : PICK}</Button>
    </Row>
  );
}
const PICK = "pick";
`,
  // Handlers written in the component body: a function declaration, an arrow, useCallback.
  handlers: `export default function Cart() {
  const [count, setCount] = useState(2);
  const [note, setNote] = useState("");
  const price = 7;
  function add(n) {
    setCount(count + n);
  }
  const clear = () => {
    setCount(0);
    setNote("cleared at " + count);
  };
  const double = useCallback(() => setCount((c) => c * 2), []);
  const total = count * price;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Cart</CardTitle>
        <CardDescription>{count} items, {total} in all</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          <Row gap="sm">
            <Button size="sm" onClick={() => add(1)}>Add one</Button>
            <Button size="sm" onClick={() => add(5)}>Add five</Button>
            <Button size="sm" variant="outline" onClick={double}>Double</Button>
          </Row>
          <Row gap="sm">
            <Button size="sm" variant="ghost" onClick={clear}>Clear</Button>
            <Text tone="muted">{note}</Text>
          </Row>
          <Row gap="sm">
            <Text>Unchanged row</Text>
            <Badge>static</Badge>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}
`,
  // Names that are assigned to, loops that build elements, closures over a loop variable.
  reassigned: `export default function Steps() {
  const [at, setAt] = useState(1);
  let label = "start";
  if (at > 0) label = "step " + at;
  let tone = "muted";
  const rows = [];
  for (let i = 0; i < 3; i++) {
    rows.push(
      <Row key={i} gap="sm">
        <Text tone={i === at ? "default" : tone}>row {i}</Text>
        <Button size="sm" onClick={() => setAt(i)}>go</Button>
      </Row>
    );
    tone = i === 0 ? "muted" : "default";
  }
  let total = 0;
  [1, 2, 3].forEach((n) => {
    total += n * at;
  });
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Text weight="bold">{label}</Text>
        <Badge>{total}</Badge>
      </Row>
      <Stack gap="xs">{rows}</Stack>
      <Row gap="sm">
        <Text>{label} again</Text>
        <Button size="sm" onClick={() => setAt(at + 1)}>next</Button>
      </Row>
    </Stack>
  );
}
`,
  // The same name bound in a callback and outside it, nested maps, destructuring, defaults.
  shadowing: `const GROUPS = [
  { id: "a", items: [{ id: 1, name: "x" }, { id: 2, name: "y" }] },
  { id: "b", items: [{ id: 3, name: "z" }] },
];
export default function Groups({ title = "Groups" }) {
  const [picked, setPicked] = useState(2);
  const item = { id: 0, name: "outer" };
  const id = "outer-id";
  return (
    <Stack gap="sm">
      <Row gap="sm">
        <Text weight="bold">{title}</Text>
        <Text>{item.name} {id}</Text>
      </Row>
      <Stack gap="xs">
        <Text>{item.name}</Text>
        {GROUPS.map(({ id, items }) => (
          <Stack key={id} gap="xs">
            <Row gap="sm">
              <Badge>{id}</Badge>
              <Text>{items.length}</Text>
            </Row>
            {items.map((item, index, all = items) => (
              <Row key={item.id} gap="sm">
                <Text weight={item.id === picked ? "bold" : "regular"}>{item.name} {index + 1}/{all.length}</Text>
                <Button size="sm" onClick={() => setPicked(item.id)}>{id}</Button>
              </Row>
            ))}
          </Stack>
        ))}
        <Text>{item.name} {id}</Text>
      </Stack>
    </Stack>
  );
}
`,
  // A component that renders itself, a helper with its own state inside closed parts,
  // a function declared after the return, an element used twice.
  nesting: `const TREE = { name: "root", kids: [{ name: "a", kids: [{ name: "a1", kids: [] }] }, { name: "b", kids: [] }] };
const Node = ({ node, depth }) => (
  <Stack gap="xs">
    <Row gap="sm">
      <Badge>{depth}</Badge>
      <Text>{node.name}</Text>
    </Row>
    {node.kids.map((kid) => (
      <Node key={kid.name} node={kid} depth={depth + 1} />
    ))}
  </Stack>
);
function Counter({ start }) {
  const [n, setN] = useState(start);
  return (
    <Row gap="sm">
      <Text>{n}</Text>
      <Button size="sm" onClick={() => setN(n + 1)}>more</Button>
    </Row>
  );
}
export default function Nested() {
  const [on, setOn] = useState(true);
  const mark = <Badge variant="success">ok</Badge>;
  return (
    <Stack gap="sm">
      <Row gap="sm">
        {mark}
        <Text>{caption(on)}</Text>
        {mark}
      </Row>
      <Card>
        <CardContent>
          <Stack gap="sm">
            <Counter start={3} />
            <Counter start={10} />
          </Stack>
        </CardContent>
      </Card>
      {on ? (
        <Card>
          <CardContent>
            <Node node={TREE} depth={0} />
          </CardContent>
        </Card>
      ) : (
        <Row gap="sm">
          <Text>hidden</Text>
          <Badge>off</Badge>
        </Row>
      )}
      <Row gap="sm">
        <Button size="sm" onClick={() => setOn(!on)}>toggle</Button>
        <Text tone="muted">end</Text>
      </Row>
    </Stack>
  );
  function caption(flag) {
    return flag ? "shown" : "not shown";
  }
}
`,
  // Hooks around closed parts: an effect that sets state, a memo, a ref, a custom hook,
  // objects made new on every run, a spread.
  hooks: `function useToggle(initial) {
  const [value, setValue] = useState(initial);
  return [value, () => setValue(!value)];
}
export default function Panel() {
  const [ready, setReady] = useState(false);
  const [dense, flip] = useToggle(false);
  const seen = useRef(0);
  const sizes = useMemo(() => ({ gap: dense ? "xs" : "md" }), [dense]);
  const badge = { variant: ready ? "success" : "warning", appearance: "soft" };
  useEffect(() => {
    setReady(true);
  }, []);
  seen.current = seen.current || 1;
  return (
    <Stack gap={sizes.gap}>
      <Row gap="sm">
        <Badge {...badge}>{ready ? "ready" : "loading"}</Badge>
        <Text>{dense ? "dense" : "roomy"}</Text>
      </Row>
      <Row gap="sm">
        <Text>seen {seen.current}</Text>
        <Button size="sm" onClick={flip}>flip</Button>
      </Row>
      <Card>
        <CardContent>
          <Stack gap="xs">
            <Text>{badge.variant}</Text>
            <Text tone="muted">fixed text</Text>
          </Stack>
        </CardContent>
      </Card>
    </Stack>
  );
}
`,
};
