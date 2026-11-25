/**
 * Raft UI catalog guide helper — delegates the host-agnostic authoring contract
 * to `@sprout/core/ax` (`buildAuthoringContract`) and only supplies optional catalog delta / example.
 */
import { buildAuthoringContract } from "@sprout/core/ax";

export interface GuideOptions {
  /** Component names registered in the host (omit for HTML/CSS/SVG-only guide). */
  componentNames?: readonly string[];
  /** Optional extra host-specific instructions (e.g. fence syntax or tool rules). */
  hostNotes?: string;
}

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
