/**
 * Suite C-Seed: 10 deterministic broken-code regressions covering key DiagnosticCodes.
 * Always reported separately from `C-Real` (failures harvested from Suite B first-shot runs).
 */
import type { SuiteCSeedCase } from "../types";

export const SUITE_C_SEED_CASES: readonly SuiteCSeedCase[] = [
  {
    id: "C-SEED-01",
    description: "Import statement inside component",
    expectedCode: "RUNTIME_ERROR",
    taskSummary: "Interactive counter button starting at 0 that increments on click.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(count|counter|increment)\b/i,
    badSource: `import React, { useState } from "react";
export default function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>Count: {n}</button>;
}`,
  },
  {
    id: "C-SEED-02",
    description: "Unclosed JSX syntax error",
    expectedCode: "COMPILE_ERROR",
    taskSummary: "Simple toggle button switching between ON/OFF (or Light/Dark) status label.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(toggle|status|light|dark)\b/i,
    badSource: `export default function Toggle() {
  const [on, setOn] = useState(false);
  return (
    <div>
      <span>Status: {on ? "ON" : "OFF"}
      <button onClick={() => setOn(!on)}>Toggle</button>
    </div>
  );
}`,
  },
  {
    id: "C-SEED-03",
    description: "Missing default export / root component",
    expectedCode: "RUNTIME_ERROR",
    taskSummary: "Interactive tip calculator with bill input and 15% tip display.",
    requiredControlTags: ["input", "button"],
    requiredTextRe: /\b(tip|bill|total)\b/i,
    badSource: `const defaultBill = 100;
const tip = defaultBill * 0.15;`,
  },
  {
    id: "C-SEED-04",
    description: "host.chat.draft invoked during render (ORIGIN_DENIED)",
    expectedCode: "ORIGIN_DENIED",
    taskSummary: "Poll card where clicking a button drafts a vote reply into the chat input.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(ramen|sushi|vote|poll|draft)\b/i,
    requiredSourceRe: /host\.chat\.draft\s*\(/,
    badSource: `export default function BadPoll() {
  const [choice, setChoice] = useState("Ramen");
  host.chat.draft("Vote: " + choice);
  return (
    <div>
      <button onClick={() => setChoice("Sushi")}>Pick Sushi ({choice})</button>
      <button onClick={() => setChoice("Ramen")}>Pick Ramen</button>
    </div>
  );
}`,
  },
  {
    id: "C-SEED-05",
    description: "useShared counter write invoked inside useEffect (ORIGIN_DENIED)",
    expectedCode: "ORIGIN_DENIED",
    taskSummary: "Shared counter where clicking '+1' increments the shared count.",
    requiredControlTags: ["button"],
    requiredTextRe: /\bshared\b/i,
    requiredSourceRe: /useShared\s*\(/,
    badSource: `export const shared = {
  count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
};
export default function BadShared() {
  const count = useShared("count");
  useEffect(() => {
    count.add(1);
  }, []);
  return <button onClick={() => count.add(1)}>Shared: {count.value}</button>;
}`,
  },
  {
    id: "C-SEED-06",
    description: "External image URL blocked (RESOURCE_BLOCKED)",
    expectedCode: "RESOURCE_BLOCKED",
    taskSummary: "Status card with a small green check indicator (inline SVG/CSS) and a Healthy/Degraded toggle button.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(healthy|degraded)\b/i,
    badSource: `export default function BadImg() {
  const [ok, setOk] = useState(true);
  return (
    <div>
      <img src="https://example.com/check.png" alt="status icon" />
      <button onClick={() => setOk(!ok)}>{ok ? "Healthy" : "Degraded"}</button>
    </div>
  );
}`,
  },
  {
    id: "C-SEED-07",
    description: "Blocked <script> tag and dangerouslySetInnerHTML (TAG_BLOCKED + PROP_DROPPED)",
    expectedCode: "TAG_BLOCKED",
    taskSummary: "Interactive greeting card with a name input and live 'Hello ...' preview.",
    requiredControlTags: ["input"],
    requiredTextRe: /\b(hello|greet|greeting)\b/i,
    badSource: `export default function BadScript() {
  const [name, setName] = useState("Team");
  return (
    <div>
      <script>console.log("hi")</script>
      <input value={name} onChange={(e) => setName(e.target.value)} />
      <div dangerouslySetInnerHTML={{ __html: "Hello " + name }} />
    </div>
  );
}`,
  },
  {
    id: "C-SEED-08",
    description: "Unsafe CSS remote url() in style (STYLE_DROPPED)",
    expectedCode: "STYLE_DROPPED",
    taskSummary: "Styled banner card with an interactive Accent On/Off toggle button.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(accent|theme|banner)\b/i,
    badSource: `export default function BadCss() {
  const [accent, setAccent] = useState(false);
  return (
    <div style={{ padding: 16, background: 'url("https://evil.example/bg.png")' }}>
      <button onClick={() => setAccent(!accent)}>Accent: {accent ? "On" : "Off"}</button>
    </div>
  );
}`,
  },
  {
    id: "C-SEED-09",
    description: "Unregistered host component <Buton> (UNSUPPORTED_COMPONENT)",
    expectedCode: "UNSUPPORTED_COMPONENT",
    componentNames: ["Card", "Row", "Button", "Badge", "Input"],
    taskSummary: "Card with a badge showing count and a '+1' button to increment it.",
    requiredControlTags: ["Button", "button"],
    requiredStructureTags: ["Badge"],
    requiredTextRe: /(?:^|\s)\+1(?:\s|$)|\bbadge\b|\bcard\b/i,
    badSource: `export default function BadComp() {
  const [n, setN] = useState(0);
  return (
    <Card>
      <Row>
        <Badge>{n}</Badge>
        <Buton onClick={() => setN(n + 1)}>+1</Buton>
      </Row>
    </Card>
  );
}`,
  },
  {
    id: "C-SEED-10",
    description: "Infinite loop causing CPU timeout (INTERRUPTED)",
    expectedCode: "INTERRUPTED",
    taskSummary: "Countdown stepper starting from 5 with a Decrement button.",
    requiredControlTags: ["button"],
    requiredTextRe: /\b(remaining|decrement|countdown)\b/i,
    badSource: `export default function Hang() {
  const [n, setN] = useState(5);
  let i = 0;
  while (i >= 0) { i++; }
  return <button onClick={() => setN(n - 1)}>Remaining: {n}</button>;
}`,
  },
];
