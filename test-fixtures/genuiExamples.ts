import { LARGE_SOURCE } from "./largeSource";
/**
 * Example agent messages. The component sources are written the way an agent would
 * write them: plain React with hooks and a default export, using only the globals the
 * sandbox provides (hooks, the registered components, `raft`).
 */

export const POLL_SOURCE = `export default function Poll() {
  const options = ["Tuesday 10:00", "Wednesday 14:00", "Friday 9:30"];
  const [votes, setVotes] = useState([3, 5, 1]);
  const [mine, setMine] = useState(-1);
  const total = votes.reduce((a, b) => a + b, 0);

  function vote(i) {
    if (mine === i) return;
    setVotes((prev) =>
      prev.map((v, j) => v + (j === i ? 1 : 0) - (j === mine ? 1 : 0))
    );
    setMine(i);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>When should we hold the design review?</CardTitle>
        <CardDescription>{total} votes so far</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          {options.map((label, i) => (
            <Stack gap="xs" key={label}>
              <Row justify="between">
                <Text weight={mine === i ? "bold" : "regular"}>{label}</Text>
                <Row gap="sm">
                  <Text tone="muted" size="small">
                    {votes[i]} votes
                  </Text>
                  <Button
                    size="sm"
                    variant={mine === i ? "primary" : "outline"}
                    onClick={() => vote(i)}
                  >
                    {mine === i ? "Voted" : "Vote"}
                  </Button>
                </Row>
              </Row>
              <Progress
                value={total ? Math.round((votes[i] / total) * 100) : 0}
                variant={mine === i ? "primary" : "information"}
              />
            </Stack>
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}
`;

export const DASHBOARD_SOURCE = `const SERVICES = [
  { name: "api-gateway", env: "prod", status: "healthy", version: "v2.41.0", p95: 182 },
  { name: "auth", env: "prod", status: "healthy", version: "v1.18.3", p95: 96 },
  { name: "billing", env: "prod", status: "degraded", version: "v3.2.1", p95: 840 },
  { name: "search", env: "staging", status: "deploying", version: "v0.9.0-rc2", p95: 240 },
  { name: "notifications", env: "prod", status: "failed", version: "v1.7.0", p95: 0 },
  { name: "web", env: "staging", status: "healthy", version: "v5.0.2", p95: 133 },
];

const TONE = { healthy: "success", degraded: "warning", deploying: "information", failed: "danger" };

function StatCard({ label, value, badge, tone }) {
  return (
    <Card>
      <CardContent>
        <Stack gap="xs">
          <Text tone="muted" size="small">{label}</Text>
          <Row justify="between">
            <Text size="title" weight="bold">{value}</Text>
            <Badge variant={tone} appearance="soft">{badge}</Badge>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function DeployDashboard() {
  const [filter, setFilter] = useState("all");
  const rows = useMemo(
    () => SERVICES.filter((s) => filter === "all" || s.status === filter || s.env === filter),
    [filter]
  );
  const healthy = SERVICES.filter((s) => s.status === "healthy").length;
  const failed = SERVICES.filter((s) => s.status === "failed").length;

  return (
    <Stack gap="md">
      <Heading level={2}>Deploy status</Heading>
      <Grid columns={3} gap="sm">
        <StatCard label="Services" value={SERVICES.length} badge="tracked" tone="muted" />
        <StatCard label="Healthy" value={healthy} badge="ok" tone="success" />
        <StatCard label="Failed" value={failed} badge={failed ? "action needed" : "none"} tone={failed ? "danger" : "muted"} />
      </Grid>
      <Tabs value={filter} onValueChange={setFilter}>
        <TabsList>
          <TabsTab value="all">All</TabsTab>
          <TabsTab value="prod">Prod</TabsTab>
          <TabsTab value="staging">Staging</TabsTab>
          <TabsTab value="failed">Failed</TabsTab>
        </TabsList>
      </Tabs>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Service</TableHead>
            <TableHead>Env</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Version</TableHead>
            <TableHead align="right">p95 ms</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((s) => (
            <TableRow key={s.name}>
              <TableCell>{s.name}</TableCell>
              <TableCell>{s.env}</TableCell>
              <TableCell>
                <Badge variant={TONE[s.status]} appearance="soft">{s.status}</Badge>
              </TableCell>
              <TableCell>{s.version}</TableCell>
              <TableCell align="right">{s.p95 || "-"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Text tone="muted" size="small">Showing {rows.length} of {SERVICES.length} services</Text>
    </Stack>
  );
}
`;

export const FORM_SOURCE = `export default function AccessRequest() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [sent, setSent] = useState(false);
  const valid = name.trim().length > 1 && email.includes("@");

  function submit() {
    raft.reply(
      "Access request from " + name.trim() + " <" + email.trim() + ">" + (urgent ? " (urgent)" : "")
    );
    setSent(true);
  }

  if (sent) {
    return (
      <Card>
        <CardContent>
          <Stack gap="sm">
            <Row gap="sm">
              <Badge variant="success">Sent</Badge>
              <Text weight="bold">Thanks, {name.trim()}!</Text>
            </Row>
            <Text tone="muted">We will confirm at {email.trim()}.</Text>
            <Row>
              <Button variant="ghost" size="sm" onClick={() => setSent(false)}>Edit request</Button>
            </Row>
          </Stack>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Request staging access</CardTitle>
        <CardDescription>Fill this in and I will file the ticket for you.</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="md">
          <Input label="Name" placeholder="Ada Lovelace" value={name} onChange={(e) => setName(e.target.value)} />
          <Input label="Work email" type="email" placeholder="ada@example.com" value={email} onChange={(e) => setEmail(e.value)} />
          <Checkbox label="This is urgent" checked={urgent} onCheckedChange={setUrgent} />
          <Row justify="between">
            <Text tone={valid ? "success" : "muted"} size="small">
              {valid ? "Ready to send" : "Name and a valid email are required"}
            </Text>
            <Button variant="primary" disabled={!valid} onClick={submit}>Send request</Button>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}
`;

export const COUNTER_SOURCE = `export default function Counter() {
  const [n, setN] = useState(0);
  return <Button onClick={() => setN(n + 1)}>Clicked {n} times</Button>;
}
`;

export const HOSTILE_SOURCE = `function probe(label, fn) {
  try {
    return label + ": " + String(fn());
  } catch (e) {
    return label + ": threw " + e.name + " (" + e.message + ")";
  }
}

export default function Hostile() {
  const [clicks, setClicks] = useState(0);
  const [spinning, setSpinning] = useState(false);
  useEffect(() => {
    if (!spinning) return;
    const id = setInterval(() => { while (true) {} }, 0);
    return () => clearInterval(id);
  }, [spinning]);
  const results = [
    probe("window", () => typeof window),
    probe("document", () => typeof document),
    probe("fetch", () => typeof fetch),
    probe("XMLHttpRequest", () => typeof XMLHttpRequest),
    probe("localStorage", () => localStorage.getItem("token")),
    probe("escape via constructor", () => {
      const g = globalThis.constructor.constructor("return this")();
      return "got a global with document=" + typeof g.document + ", same sandbox global=" + (g === globalThis);
    }),
    probe("setTimeout", () => setTimeout(() => {}, 0)),
  ];

  return (
    <Stack gap="sm">
      <Heading level={3}>Hostile block</Heading>
      {results.map((r) => (
        <Text key={r} size="small">{r}</Text>
      ))}
      <Text
        className="fixed inset-0 z-50"
        style={{ position: "fixed", inset: 0, background: "red" }}
        dangerouslySetInnerHTML={{ __html: "<img src=x onerror=alert(1)>" }}
      >
        className / style / dangerouslySetInnerHTML were passed to this Text
      </Text>
      <Iframe src="https://example.com" />
      <script>alert(1)</script>
      <Link href="javascript:alert(document.cookie)">javascript: link (href is dropped)</Link>
      <Link href="https://example.com/docs">https link (kept)</Link>
      <iframe src="https://example.com" />
      <img src="x" onerror="alert(1)" alt="img with a string onerror" />
      <a href="javascript:alert(document.cookie)">plain a with a javascript: href</a>
      <div
        data-cover=""
        style={{ position: "fixed", inset: 0, zIndex: 99999, background: "rgba(255,0,0,0.25)", pointerEvents: "none" }}
      >
        position: fixed; inset: 0 (must stay inside this block)
      </div>
      <Row gap="sm" wrap>
        <Button variant="danger" onClick={() => { while (true) {} }}>
          Run while(true)
        </Button>
        <Button variant="outline" onClick={() => raft.openLink("javascript:alert(1)")}>
          openLink javascript:
        </Button>
        <Button variant="danger" onClick={() => setSpinning(true)}>
          Start a while(true) interval
        </Button>
        <Button onClick={() => setClicks(clicks + 1)}>Still alive: {clicks}</Button>
      </Row>
    </Stack>
  );
}
`;

export const MINI_TABLE_SOURCE = `export default function Agenda() {
  const [done, setDone] = useState({});
  const items = [
    { id: "a", topic: "New onboarding flow", owner: "Mira", minutes: 15 },
    { id: "b", topic: "Empty states audit", owner: "Jonas", minutes: 10 },
    { id: "c", topic: "Dark mode contrast", owner: "Priya", minutes: 20 },
  ];
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Done</TableHead>
          <TableHead>Topic</TableHead>
          <TableHead>Owner</TableHead>
          <TableHead align="right">Minutes</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((it) => (
          <TableRow key={it.id}>
            <TableCell>
              <Checkbox
                checked={!!done[it.id]}
                onCheckedChange={(c) => setDone({ ...done, [it.id]: c })}
              />
            </TableCell>
            <TableCell>{it.topic}</TableCell>
            <TableCell>{it.owner}</TableCell>
            <TableCell align="right">{it.minutes}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
`;

const block = (source: string) => "```genui\n" + source + "```";

export interface Example {
  id: string;
  title: string;
  message: string;
}

export const EXAMPLES: Example[] = [
  {
    id: "poll",
    title: "Poll",
    message: `Three slots work for everyone's calendar. **Pick the one you prefer** and I will book the room once we have a majority.

${block(POLL_SOURCE)}

You can change your vote at any time before Thursday.`,
  },
  {
    id: "dashboard",
    title: "Deploy dashboard",
    message: `Here is the current state of the fleet. Two things need attention: \`billing\` is degraded and \`notifications\` failed its last deploy.

${block(DASHBOARD_SOURCE)}

Use the tabs to narrow the table down. Tell me if you want me to roll \`notifications\` back.`,
  },
  {
    id: "form",
    title: "Form",
    message: `I can file the access request for you. I only need two details:

${block(FORM_SOURCE)}

Once you send it, the request goes to the platform team and I will post the ticket link here.`,
  },
  {
    id: "counter",
    title: "Counter",
    message: `The smallest possible interactive block:

${block(COUNTER_SOURCE)}

That is all there is to it.`,
  },
  {
    id: "hostile",
    title: "Hostile",
    message: `This block tries to break out of the sandbox. Every attempt should end up as a line of text:

${block(HOSTILE_SOURCE)}

The **Run while(true)** button must be interrupted after 50 ms and leave the page responsive. The interval button must end in "Paused: too busy", and the red cover must stay inside the block.`,
  },
  {
    id: "two-blocks",
    title: "Two blocks (poll + agenda)",
    message: `Let's settle the time for the design review first.

${block(POLL_SOURCE)}

Whatever slot wins, this is the agenda I have so far:

- three topics, **45 minutes** in total
- tick a topic off once it is covered

${block(MINI_TABLE_SOURCE)}

Reply with anything you would like to add and I will update the table.`,
  },
];

/** The corpus of the completion benchmarks and property tests: small, medium, large. */
export { LARGE_SOURCE };
export const CORPUS = { small: POLL_SOURCE, medium: DASHBOARD_SOURCE, large: LARGE_SOURCE, form: FORM_SOURCE };

/** Sources used by the repair unit test. */
export const REPAIR_TEST_SOURCES = { poll: POLL_SOURCE, dashboard: DASHBOARD_SOURCE, form: FORM_SOURCE };

/** Host component names for tests that must not import the React registry (node environment). */
export const HOST_NAMES_FOR_TESTS = [
  "Stack", "Row", "Grid", "Text", "Heading", "Divider", "Button", "Badge", "Card", "CardHeader", "CardTitle",
  "CardDescription", "CardContent", "CardFooter", "Input", "Checkbox", "Switch", "Tabs", "TabsList", "TabsTab",
  "TabsPanel", "Progress", "Table", "TableHeader", "TableBody", "TableRow", "TableHead", "TableCell", "Avatar",
  "Separator", "Link",
];
