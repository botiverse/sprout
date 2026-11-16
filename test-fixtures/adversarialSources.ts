/**
 * Sources that are hard for a tolerant, streaming compile, each checked at every prefix
 * (tests/genuiStreamCompiler.test.ts) and offered by the lab page: regular expressions next to divisions, template
 * literals with nested holes, `<` as an operator next to JSX, arrow functions returning
 * JSX, comments everywhere, JSX text with braces and entities, unicode, TypeScript
 * syntax, and top-level statements that are not declarations.
 */

export const ADVERSARIAL_SOURCES: Record<string, string> = {
  regexVsDivision: `export default function A() {
  const [n, setN] = useState(12);
  const half = n / 2 / 3;
  const ok = /^[a-z]+\\/\\d{2}$/i.test("ab/12") ? "yes" : "no";
  const parts = "a/b/c".split(/\\//g).length;
  const ratio = (n + 1) / (n - 1) / /2/.source.length;
  return (
    <Stack gap="sm">
      <Text>{half} / {ok} / {parts}</Text>
      <Text>{n / 4 > 2 ? "big" : "small"} {ratio.toFixed(2)}</Text>
      <Button onClick={() => setN(n / 2)}>halve</Button>
    </Stack>
  );
}
`,
  templates: `export default function T() {
  const [name, setName] = useState("Ada");
  const items = ["a", "b"];
  const greeting = \`Hello \${name}, you have \${items.length} item\${items.length === 1 ? "" : "s"}\`;
  const nested = \`outer \${\`inner \${name.toUpperCase()} \${items.map((x) => \`<\${x}>\`).join(", ")}\`} end\`;
  const braces = \`{not jsx} \${"}"} \\\${escaped} \\\` tick\`;
  return (
    <Stack>
      <Text>{greeting}</Text>
      <Text>{nested}</Text>
      <Text>{\`\${braces} and \${name}\`}</Text>
      <Input value={name} onChange={(e) => setName(e.target.value)} />
    </Stack>
  );
}
`,
  lessThan: `export default function L() {
  const [a, setA] = useState(3);
  const b = 5;
  const small = a < b;
  const between = 1 < a && a < 10 ? <Badge>in</Badge> : <Badge>out</Badge>;
  const shifted = a << 2 < 100;
  const list = [1, 2, 3].filter((x) => x < a).map((x) => <Text key={x}>{x < 2 ? "one" : "more"}</Text>);
  return (
    <Stack>
      {small && <Text>a {"<"} b</Text>}
      {between}
      {shifted ? <Text>shifted</Text> : null}
      {list}
      <Button onClick={() => setA(a < 9 ? a + 1 : 0)}>inc</Button>
    </Stack>
  );
}
`,
  arrows: `const Item = ({ label, done }) => <Row gap="sm"><Text tone={done ? "muted" : "default"}>{label}</Text></Row>;
const Empty = () => (
  <Text tone="muted">nothing</Text>
);
const wrap = (node) => <Card><CardContent>{node}</CardContent></Card>;
export default function Arrows() {
  const [items, setItems] = useState([{ id: 1, label: "one", done: false }, { id: 2, label: "two", done: true }]);
  const toggle = (id) => setItems((prev) => prev.map((it) => (it.id === id ? { ...it, done: !it.done } : it)));
  const render = (it) => (
    <Stack key={it.id}>
      <Item label={it.label} done={it.done} />
      <Button size="sm" onClick={() => toggle(it.id)}>{it.done ? "undo" : "do"}</Button>
    </Stack>
  );
  return wrap(items.length ? <Stack>{items.map(render)}</Stack> : <Empty />);
}
`,
  comments: `// leading comment with <Tag> and "quotes" and \`ticks\`
/* block comment
   with </closing> and { braces } */
export default function C() {
  const [on, setOn] = useState(false); // trailing: don't break 'this'
  /** doc: returns <b>ui</b> */
  const label = on ? "on" /* inline */ : "off"; // "
  return (
    <Stack>
      {/* a JSX comment with <Tag attr="x"> and {braces} */}
      <Text>{label /* inside expression */}</Text>
      {
        // line comment inside an expression container
        on && <Badge>active</Badge>
      }
      <Switch
        // comment between attributes
        checked={on} /* another */
        onCheckedChange={(v) => setOn(v)}
      />
      <Text>// not a comment in text /* neither */</Text>
    </Stack>
  );
}
`,
  jsxText: `export default function J() {
  const n = 2;
  return (
    <Stack>
      <Text>Curly {"{"}braces{"}"} and {'"quotes"'} and it's fine</Text>
      <Text>Entities: &amp; &lt;tag&gt; &quot;q&quot; &#65;&#x42; &nbsp;done &unknown; & alone</Text>
      <Text>
        multi
        line   text   with    spaces
        {n} items
      </Text>
      <Text>a > b and c = d; if (x) return; function() {} /regex/ \`tick\`</Text>
      <Text>{n}{" "}{n}  trailing  </Text>
    </Stack>
  );
}
`,
  unicode: `const 名前 = "日本語のテキスト";
const emoji = "👩‍🚀 astronaut 🚀";
export default function Ünï() {
  const [größe, setGröße] = useState(3);
  const π = 3.14159;
  return (
    <Stack>
      <Text>{名前} — {emoji}</Text>
      <Text>Größe: {größe} × π ≈ {(größe * π).toFixed(2)} “quotes” … ellipsis</Text>
      <Text>中文文本，带标点。العربية עברית</Text>
      <Button onClick={() => setGröße(größe + 1)}>➕ 增加</Button>
      <Text>{"\\u00e9\\u{1F600}"} {'\\n'.length}</Text>
    </Stack>
  );
}
`,
  typescript: `interface Row { id: number; label: string; done?: boolean }
type Tone = "muted" | "default";
const ROWS: Row[] = [{ id: 1, label: "one" }, { id: 2, label: "two", done: true }];
function tone(r: Row): Tone { return r.done ? "muted" : "default"; }
export default function Typed(): JSX.Element {
  const [rows, setRows] = useState<Row[]>(ROWS);
  const [q, setQ] = useState<string>("");
  const shown = rows.filter((r: Row): boolean => r.label.includes(q)) as Row[];
  const first = shown[0]!;
  return (
    <Stack>
      <Input value={q} onChange={(e: any) => setQ(e.target.value as string)} />
      {shown.map((r) => <Text key={r.id} tone={tone(r)}>{r.label}</Text>)}
      <Text>{first ? first.label : "none"} {shown.length < rows.length ? "filtered" : "all"}</Text>
    </Stack>
  );
}
`,
  statements: `const LEVELS = { low: 1, "mid-level": 2, [\`hi\${1}\`]: 3 };
let counter = 0;
function bump(by = 1) { counter += by; return counter; }
for (let i = 0; i < 3; i++) { bump(i); }
let k = 0;
while (k < 2) { k++; }
do { k--; } while (k > 0);
try { bump(); } catch (e) { counter = -1; } finally { counter += 0; }
switch (counter) { case 1: counter = 10; break; default: counter += 100; }
if (counter > 5) counter--; else counter++;
const { low, ...rest } = LEVELS;
const [x = 1, , y = 2] = [undefined, 0];
export default function S() {
  const label = counter > 50 ? \`big \${counter}\` : "small";
  const opt = rest?.["mid-level"] ?? 0;
  return <Stack><Text>{label} {low} {x + y} {opt} {Object.keys(rest).join(",")}</Text></Stack>;
}
`,
};
