/** Sources of the lab page: the large example and the adversarial ones of the tests, and
 *  a long one for the stress run. (window.__genuiLab.run also takes a source text.) */
import { ADVERSARIAL_SOURCES } from "./adversarialSources";
import { CELL_SOURCES } from "./cellSources";
import { LARGE_SOURCE } from "./largeSource";

/** A block far longer than any agent writes: data, two helpers and `sections` cards. */
export function longSource(sections: number): string {
  const rows = Array.from({ length: sections * 6 }, (_, i) => `  { id: ${i}, name: "Service ${i}", owner: "Owner ${i % 7}", status: "${["healthy", "degraded", "failed"][i % 3]}", load: ${(i * 37) % 100} },`).join("\n");
  const cards = Array.from({ length: sections }, (_, s) => `      <Card>
        <CardHeader>
          <CardTitle>Section ${s + 1}</CardTitle>
          <CardDescription>{ROWS.slice(${s * 6}, ${s * 6 + 6}).filter((r) => r.status !== "healthy").length} need attention</CardDescription>
        </CardHeader>
        <CardContent>
          <Stack gap="sm">
            {ROWS.slice(${s * 6}, ${s * 6 + 6}).map((row) => (
              <ServiceRow key={row.id} row={row} picked={picked === row.id} onPick={setPicked} />
            ))}
            <Row justify="between">
              <Text size="small" tone="muted">Section ${s + 1} of ${sections}</Text>
              <Button size="sm" variant="outline" onClick={() => setPicked(${s * 6})}>Pick first</Button>
            </Row>
          </Stack>
        </CardContent>
      </Card>`).join("\n");
  return `const ROWS = [
${rows}
];
const TONE = { healthy: "success", degraded: "warning", failed: "danger" };

function ServiceRow({ row, picked, onPick }) {
  return (
    <Row justify="between">
      <Row gap="sm">
        <Avatar name={row.owner} size="sm" />
        <Stack gap="none">
          <Text weight={picked ? "bold" : "regular"}>{row.name}</Text>
          <Text size="small" tone="muted">{row.owner}</Text>
        </Stack>
      </Row>
      <Row gap="sm">
        <Badge variant={TONE[row.status]} appearance="soft">{row.status}</Badge>
        <Progress value={row.load} size="sm" />
        <Button size="sm" variant={picked ? "primary" : "ghost"} onClick={() => onPick(row.id)}>{picked ? "Picked" : "Pick"}</Button>
      </Row>
    </Row>
  );
}

export default function Stress() {
  const [picked, setPicked] = useState(-1);
  return (
    <Stack gap="md">
      <Heading level={2}>Stress: ${sections} sections, {ROWS.length} rows</Heading>
${cards}
    </Stack>
  );
}
`;
}

export const LAB_SOURCES: Record<string, string> = {
  large: LARGE_SOURCE,
  ...ADVERSARIAL_SOURCES,
  ...CELL_SOURCES,
  long: longSource(16),
};
