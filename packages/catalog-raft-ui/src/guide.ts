/**
 * Raft UI catalog guide helpers — delegates the host-agnostic authoring contract
 * to `@sprout/core/ax` (`buildV2AuthoringContract` for V2, `buildAuthoringContract` for V1).
 */
import { buildAuthoringContract, buildV2AuthoringContract } from "@sprout/core/ax";
import { RAFT_UI_CATALOG_VERSION, RAFT_UI_V1_COMPONENT_NAMES } from "./policy";

export interface GuideOptions {
  /** Component names registered in the host. */
  componentNames?: readonly string[];
  /** Optional extra host-specific instructions (e.g. fence syntax or tool rules). */
  hostNotes?: string;
}

export const EXAMPLE_V2_POLL = `export const catalogVersion = "${RAFT_UI_CATALOG_VERSION}";
export const shared = {
  vote: {
    kind: "perUser",
    value: { enum: ["Option A", "Option B", "Option C"] },
    aggregate: "count",
    write: "channelMembers",
    read: "all",
  },
  phase: {
    kind: "stage",
    stages: ["open", "closed"],
    initial: "open",
    advance: { "open->closed": "author" },
    locks: { closed: ["vote"] },
  },
};

export default function TeamPoll() {
  const vote = useShared("vote");
  const phase = useShared("phase");
  const options = ["Option A", "Option B", "Option C"];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Team Poll</CardTitle>
        <CardDescription>{vote.total} total votes</CardDescription>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          {options.map((opt) => {
            const count = vote.counts?.[opt] ?? 0;
            const pct = vote.total > 0 ? Math.round((count / vote.total) * 100) : 0;
            const chosen = vote.mine === opt;
            return (
              <Stack key={opt} gap="xs">
                <Row justify="between" align="center">
                  {vote.canWrite ? (
                    <Button
                      variant={chosen ? "primary" : "outline"}
                      onClick={() => vote.set(opt)}
                    >
                      {chosen ? "Selected: " : ""}{opt}
                    </Button>
                  ) : (
                    <Row gap="xs" align="center">
                      <Text weight={chosen ? "semibold" : "regular"}>{opt}</Text>
                      {chosen ? <Badge variant="you" appearance="soft">Your choice</Badge> : null}
                    </Row>
                  )}
                  <Badge variant={chosen ? "primary" : "muted"}>{count} ({pct}%)</Badge>
                </Row>
                <Progress value={pct} max={100} size="sm" />
              </Stack>
            );
          })}
        </Stack>
      </CardContent>
      {phase.canAdvanceTo("closed") ? (
        <CardFooter>
          <Button variant="outline" onClick={() => phase.advance("closed")}>Close Poll</Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}
`;

export const EXAMPLE_V2_CHECKLIST = `export const catalogVersion = "${RAFT_UI_CATALOG_VERSION}";
export const shared = {
  items: {
    kind: "list",
    item: { text: "string<=120", done: "boolean" },
    order: true,
    write: "channelMembers",
    itemWrite: "writers",
  },
};

export default function Checklist() {
  const list = useShared("items");
  const [draft, setDraft] = useState("");
  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    list.append({ text, done: false });
    setDraft("");
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared Checklist</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack gap="sm">
          <Row gap="sm" stackBelow="xs">
            <Input
              value={draft}
              placeholder="Add an item..."
              disabled={!list.canWrite}
              onValueChange={(v) => setDraft(v)}
              onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            />
            <Button variant="primary" disabled={!list.canWrite} onClick={submit}>Add</Button>
          </Row>
          {list.value.map((item) => (
            <Row key={item.id} justify="between" align="center">
              <Checkbox
                label={String(item.value.text)}
                checked={Boolean(item.value.done)}
                disabled={!list.canWrite}
                onCheckedChange={(checked) => list.update(item.id, { text: item.value.text, done: checked })}
              />
              <Button variant="ghost" size="xs" disabled={!list.canWrite} onClick={() => list.remove(item.id)}>
                Remove
              </Button>
            </Row>
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}
`;

const V2_OVERLAY_NOTES = `## HTML/CSS/SVG & Native Overlays (${RAFT_UI_CATALOG_VERSION})
- Standard HTML (\`div\`, \`table\`, \`form\`, \`input\`, \`button\`, etc.), scoped \`<style>\`, inline \`style={{ ... }}\`, and SVG are supported alongside \`raft-ui@1\` components (optional \`className\`/\`style\` allowed on catalog components too). All card content renders inside a clipped paint boundary (\`contain: layout style paint\`); host status/transparency rows remain strictly outside.
- \`<Tooltip trigger={...} content="..." />\`: plain-text hover hint only (clamped to 2 lines; never put controls in a tooltip or rely on it on mobile).
- \`<Popover trigger={<Button>Details</Button>} title="..." content={<Stack>...</Stack>} />\`: anchored item popover (max 400px wide, 50vh tall, host-attributed). Cards cannot open modal dialogs (\`<dialog>\`), \`popover\`, or \`<input type="password">\`.`;

export function buildV2AgentGuide(options: GuideOptions = {}): string {
  const notes = options.hostNotes
    ? `${V2_OVERLAY_NOTES}\n\n${options.hostNotes}`
    : V2_OVERLAY_NOTES;
  return buildV2AuthoringContract({
    componentNames: options.componentNames ?? RAFT_UI_V1_COMPONENT_NAMES,
    hostNotes: notes,
  });
}

// Legacy V1 guide exports retained temporarily for `evals/ax` until Phase 1D completes.
export const EXAMPLE_COUNTER = `export default function Counter() {
  const [count, setCount] = useSharedState("count", 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared Counter</CardTitle>
        <CardDescription>Synced across all viewers.</CardDescription>
      </CardHeader>
      <CardContent>
        <Row gap="sm" align="center">
          <Button variant="outline" onClick={() => setCount((n) => n - 1)}>-1</Button>
          <Badge variant="primary">{count}</Badge>
          <Button variant="primary" onClick={() => setCount((n) => n + 1)}>+1</Button>
          <Button variant="ghost" onClick={() => host.chat.send({ action: "summarize", data: { count } })}>
            Notify Agent
          </Button>
        </Row>
      </CardContent>
    </Card>
  );
}
`;

export function buildAgentGuide(options: GuideOptions = {}): string {
  return buildAuthoringContract({
    componentNames: options.componentNames,
    hostNotes: options.hostNotes,
  });
}
