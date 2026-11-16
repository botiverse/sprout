/** A large block: about 400 nodes from about 9 KB of source (helpers, data, one long component). */
export const LARGE_SOURCE = `const TEAMS = [
  { id: "web", name: "Web", lead: "Mira", health: "healthy", velocity: 42, open: 18, blocked: 2 },
  { id: "desktop", name: "Desktop", lead: "Jonas", health: "degraded", velocity: 31, open: 27, blocked: 5 },
  { id: "server", name: "Server", lead: "Priya", health: "healthy", velocity: 55, open: 12, blocked: 0 },
  { id: "daemon", name: "Daemon", lead: "Chen", health: "failed", velocity: 19, open: 33, blocked: 9 },
  { id: "design", name: "Design", lead: "Ada", health: "healthy", velocity: 24, open: 9, blocked: 1 },
  { id: "infra", name: "Infra", lead: "Noor", health: "deploying", velocity: 37, open: 15, blocked: 3 },
];
const TONE = { healthy: "success", degraded: "warning", deploying: "information", failed: "danger" };
const RELEASES = [
  { version: "1.21.54", channel: "stable", date: "Nov 12", commits: 48, status: "healthy", owner: "Mira" },
  { version: "1.22.0-rc.3", channel: "beta", date: "Nov 13", commits: 112, status: "deploying", owner: "Jonas" },
  { version: "1.22.0-rc.2", channel: "beta", date: "Nov 11", commits: 97, status: "failed", owner: "Jonas" },
  { version: "1.21.53", channel: "stable", date: "Nov 9", commits: 31, status: "healthy", owner: "Priya" },
  { version: "1.21.52", channel: "stable", date: "Nov 6", commits: 22, status: "healthy", owner: "Chen" },
  { version: "1.21.51", channel: "stable", date: "Nov 4", commits: 40, status: "degraded", owner: "Noor" },
  { version: "1.21.50", channel: "stable", date: "Nov 1", commits: 18, status: "healthy", owner: "Ada" },
  { version: "1.21.49", channel: "stable", date: "Oct 29", commits: 27, status: "healthy", owner: "Mira" },
];
const INCIDENTS = [
  { id: "INC-204", title: "Daemon reconnect storm after deploy", sev: "S1", team: "daemon", age: "2h" },
  { id: "INC-203", title: "Desktop auto-update loop on 1.22 rc", sev: "S2", team: "desktop", age: "5h" },
  { id: "INC-201", title: "Search latency above budget", sev: "S3", team: "server", age: "1d" },
  { id: "INC-198", title: "Attachment previews blank on Safari", sev: "S3", team: "web", age: "2d" },
  { id: "INC-195", title: "Staging certificate expires Friday", sev: "S2", team: "infra", age: "3d" },
];
const CHECKLIST = [
  "Freeze the release branch", "Run the migration dry run", "Verify the rollback plan",
  "Confirm on-call coverage", "Update the status page", "Announce in #release",
];

function Kpi({ label, value, hint, tone }) {
  return (
    <Card>
      <CardContent>
        <Stack gap="xs">
          <Text size="small" tone="muted">{label}</Text>
          <Row justify="between">
            <Text size="title" weight="bold">{value}</Text>
            <Badge variant={tone} appearance="soft">{hint}</Badge>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}

function TeamRow({ team, onPick, picked }) {
  const load = Math.min(100, Math.round((team.open / 40) * 100));
  return (
    <TableRow>
      <TableCell>
        <Row gap="sm">
          <Avatar name={team.lead} size="sm" />
          <Stack gap="none">
            <Text weight="bold">{team.name}</Text>
            <Text size="small" tone="muted">{team.lead}</Text>
          </Stack>
        </Row>
      </TableCell>
      <TableCell><Badge variant={TONE[team.health]} appearance="soft">{team.health}</Badge></TableCell>
      <TableCell align="right">{team.velocity}</TableCell>
      <TableCell><Progress value={load} variant={load > 70 ? "warning" : "primary"} size="sm" /></TableCell>
      <TableCell align="right">
        <Text tone={team.blocked > 4 ? "danger" : "default"} weight={team.blocked > 4 ? "bold" : "regular"}>{team.blocked}</Text>
      </TableCell>
      <TableCell align="right">
        <Button size="sm" variant={picked ? "primary" : "outline"} onClick={() => onPick(team.id)}>{picked ? "Watching" : "Watch"}</Button>
      </TableCell>
    </TableRow>
  );
}

function IncidentCard({ incident, acked, onAck }) {
  return (
    <Card>
      <CardContent>
        <Stack gap="sm">
          <Row justify="between">
            <Badge variant={incident.sev === "S1" ? "danger" : incident.sev === "S2" ? "warning" : "muted"}>{incident.sev}</Badge>
            <Text size="small" tone="muted">{incident.id} · {incident.age}</Text>
          </Row>
          <Text weight="bold">{incident.title}</Text>
          <Row justify="between">
            <Badge variant="muted" appearance="outline">{incident.team}</Badge>
            <Button size="sm" variant={acked ? "ghost" : "outline"} disabled={acked} onClick={() => onAck(incident.id)}>{acked ? "Acknowledged" : "Acknowledge"}</Button>
          </Row>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function OpsBoard() {
  const [tab, setTab] = useState("teams");
  const [watching, setWatching] = useState({ web: true });
  const [acked, setAcked] = useState({});
  const [done, setDone] = useState({});
  const [channel, setChannel] = useState("all");
  const [query, setQuery] = useState("");
  const blocked = TEAMS.reduce((n, t) => n + t.blocked, 0);
  const open = TEAMS.reduce((n, t) => n + t.open, 0);
  const releases = RELEASES.filter((r) => (channel === "all" || r.channel === channel) && r.version.includes(query.trim()));
  const doneCount = CHECKLIST.filter((item) => done[item]).length;
  const toggleWatch = (id) => setWatching({ ...watching, [id]: !watching[id] });

  return (
    <Stack gap="lg">
      <Row justify="between">
        <Heading level={2}>Engineering operations</Heading>
        <Row gap="sm">
          <Badge variant="success" appearance="soft">live</Badge>
          <Button size="sm" variant="outline" onClick={() => raft.reply("Ops summary: " + open + " open, " + blocked + " blocked, " + Object.keys(acked).length + " incidents acknowledged")}>Share summary</Button>
        </Row>
      </Row>
      <Grid columns={4} gap="md">
        <Kpi label="Open work" value={open} hint="across 6 teams" tone="information" />
        <Kpi label="Blocked" value={blocked} hint={blocked > 15 ? "high" : "ok"} tone={blocked > 15 ? "danger" : "success"} />
        <Kpi label="Incidents" value={INCIDENTS.length - Object.keys(acked).length} hint="unacknowledged" tone="warning" />
        <Kpi label="Release checklist" value={doneCount + "/" + CHECKLIST.length} hint={doneCount === CHECKLIST.length ? "ready" : "in progress"} tone={doneCount === CHECKLIST.length ? "success" : "muted"} />
      </Grid>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTab value="teams">Teams</TabsTab>
          <TabsTab value="releases">Releases</TabsTab>
          <TabsTab value="incidents">Incidents</TabsTab>
          <TabsTab value="checklist">Checklist</TabsTab>
        </TabsList>
      </Tabs>
      <Card>
        <CardHeader>
          <CardTitle>Teams</CardTitle>
          <CardDescription>{Object.values(watching).filter(Boolean).length} watched</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Team</TableHead>
                <TableHead>Health</TableHead>
                <TableHead align="right">Velocity</TableHead>
                <TableHead>Load</TableHead>
                <TableHead align="right">Blocked</TableHead>
                <TableHead align="right">Watch</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {TEAMS.map((team) => (
                <TeamRow key={team.id} team={team} picked={!!watching[team.id]} onPick={toggleWatch} />
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Releases</CardTitle>
          <CardDescription>{releases.length} of {RELEASES.length} shown</CardDescription>
        </CardHeader>
        <CardContent>
          <Stack gap="md">
            <Row gap="sm" wrap>
              {["all", "stable", "beta"].map((c) => (
                <Button key={c} size="sm" variant={channel === c ? "primary" : "outline"} onClick={() => setChannel(c)}>{c}</Button>
              ))}
              <Input placeholder="Filter by version" value={query} onChange={(e) => setQuery(e.target.value)} />
            </Row>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Version</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead align="right">Commits</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Owner</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {releases.map((r) => (
                  <TableRow key={r.version}>
                    <TableCell><Text weight="bold">{r.version}</Text></TableCell>
                    <TableCell><Badge variant={r.channel === "beta" ? "accent" : "muted"} appearance="outline">{r.channel}</Badge></TableCell>
                    <TableCell>{r.date}</TableCell>
                    <TableCell align="right">{r.commits}</TableCell>
                    <TableCell><Badge variant={TONE[r.status]} appearance="soft">{r.status}</Badge></TableCell>
                    <TableCell><Row gap="xs"><Avatar name={r.owner} size="xs" /><Text size="small">{r.owner}</Text></Row></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Stack>
        </CardContent>
      </Card>
      <Stack gap="sm">
        <Heading level={3}>Incidents</Heading>
        <Grid columns={3} gap="md">
          {INCIDENTS.map((incident) => (
            <IncidentCard key={incident.id} incident={incident} acked={!!acked[incident.id]} onAck={(id) => setAcked({ ...acked, [id]: true })} />
          ))}
        </Grid>
      </Stack>
      <Card>
        <CardHeader>
          <CardTitle>Release checklist</CardTitle>
          <CardDescription>{doneCount} of {CHECKLIST.length} done</CardDescription>
        </CardHeader>
        <CardContent>
          <Stack gap="sm">
            <Progress value={doneCount} max={CHECKLIST.length} variant={doneCount === CHECKLIST.length ? "success" : "primary"} />
            {CHECKLIST.map((item) => (
              <Checkbox key={item} label={item} checked={!!done[item]} onCheckedChange={(c) => setDone({ ...done, [item]: c })} />
            ))}
            <Row justify="end">
              <Button variant="primary" disabled={doneCount < CHECKLIST.length} onClick={() => raft.reply("Release checklist complete: ready to ship")}>Ship it</Button>
            </Row>
          </Stack>
        </CardContent>
      </Card>
    </Stack>
  );
}
`;
