/**
 * The text an agent is given about the format, generated from a catalog: the component
 * reference is written from the catalog's data (it cannot drift from what the host
 * accepts), and the rules around it follow the surface's profile. Ported from the
 * prototype's AGENT_GUIDE.md and agentGuideReference.ts. No React, no raft-ui here.
 *
 * What is NOT generated and is the host's to say: how a block is written into a message
 * (the prototype: a fenced code block with the info string `genui`), what happens to
 * shared state on the host, and what `raft.reply` does there. `options` carries those
 * sentences; the defaults are the prototype's (Raft's).
 */
import { PRIMITIVES_VERSION, portablePrimitives } from "@genui/protocol";
import type { Catalog, ComponentSpec, PrimitivesVersion, Profile, PropSchema } from "@genui/protocol";

function propText(name: string, schema: PropSchema): string {
  switch (schema.kind) {
    case "enum":
      return `${name}: ${schema.values.map((v) => `"${v}"`).join(" | ")}`;
    case "string":
      return `${name}: string`;
    case "number":
      return `${name}: number ${schema.min}..${schema.max}`;
    case "boolean":
      return `${name}: boolean`;
    case "url":
      return `${name}: http(s) URL`;
    case "resource":
      return `${name}: ${schema.resource} URL (shown only if the reader's app allows it; give a text alternative)`;
    case "length":
      return `${name}: number or length`;
    case "paint":
      return `${name}: colour`;
    case "pattern":
      return `${name}: text`;
    case "transform":
      return `${name}: "translate(x y) rotate(deg) scale(n)"`;
    case "id":
      return `${name}: id`;
    case "idRef":
      return `${name}: "url(#id)"`;
    case "color":
      return `${name}: "#rgb" / "#rrggbb" / "#rrggbbaa" | "currentColor" | "black" | "white" | "transparent"`;
    case "svgPaint":
      return `${name}: hex colour | "currentColor" | "none" | "url(#gradientId)"`;
    case "viewBox":
      return `${name}: "x y width height"`;
    case "pathData":
      return `${name}: SVG path data`;
    case "fontWeight":
      return `${name}: "normal" | "bold" | 100..900`;
    case "fraction":
      return `${name}: number 0..1 or "0%".."100%"`;
    case "coordinate":
      return `${name}: number or "n%"`;
    case "svgTransform":
      return `${name}: "translate(x y) scale(n) rotate(deg)" (plain numbers)`;
    case "style":
      return `${name}: { ${Object.entries(schema.properties).map(([property, inner]) => propText(property, inner)).join("; ")} }`;
  }
}

/** "click" -> "onClick". */
const eventProp = (name: string): string => `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;

function entryLine(name: string, entry: ComponentSpec): string {
  const props = Object.entries(entry.props).map(([prop, schema]) => propText(prop, schema));
  for (const event of entry.events ?? []) props.push(`${eventProp(event)}: function`);
  const children = entry.children === false ? "no children" : "children";
  return `- \`${name}\` (${children})${props.length ? `: ${props.join("; ")}` : ""}`;
}

/**
 * One line per capitalised component of the catalog, in the catalog's order:
 *   - `Name` (children | no children): prop: what it takes; ...; onEvent: function
 */
export function componentReference(catalog: Catalog): string {
  return Object.entries(catalog.components)
    .filter(([name]) => /^[A-Z]/.test(name))
    .map(([name, entry]) => entryLine(name, entry))
    .join("\n");
}

/** The same for what a lower-case tag may be under "portable/1": the protocol's
 *  primitives, then the catalog's own lower-case entries (more SVG elements). */
export function elementReference(catalog: Catalog, primitivesVersion: string = PRIMITIVES_VERSION): string {
  const primitives = portablePrimitives(primitivesVersion);
  // A guide must not describe elements of a version nobody here can say anything about.
  if (primitives === null) throw new Error(`the primitives version "${primitivesVersion.slice(0, 60)}" is not known here`);
  const extras = Object.entries(catalog.components).filter(([name]) => /^[a-z]/.test(name) && !Object.hasOwn(primitives, name));
  return [...Object.entries(primitives), ...extras].map(([name, entry]) => entryLine(name, entry)).join("\n");
}

export const REFERENCE_START = "<!-- reference:start (generated from the catalog) -->";
export const REFERENCE_END = "<!-- reference:end -->";
export const ELEMENTS_START = "<!-- elements:start (generated from the portable primitives and the catalog) -->";
export const ELEMENTS_END = "<!-- elements:end -->";

export interface AgentGuideOptions {
  /** Default "portable/1". */
  profile?: Profile;
  /** "portable/1" only: the primitives version of the surfaces the answer is drawn in
   *  (the SAME value the host gives its surfaces). Default "portable-primitives/1"; the
   *  guide lists a span's `opacity` only under "portable-primitives/2". */
  primitivesVersion?: PrimitivesVersion;
  /** How a block is written into an answer. Default: the prototype's fenced `genui` block. */
  blockSyntax?: string;
  /** What the host does with useSharedState values, in a sentence. */
  sharedStateNote?: string;
  /** What `raft.reply(text)` does on this host, in a sentence. */
  replyNote?: string;
  /** The name the components are called by in the text. Default "Raft". */
  catalogName?: string;
}

const EXAMPLE = `export default function Bounce() {
  const [t, setT] = useState(0);
  const [running, setRunning] = useState(true);
  useEffect(() => {
    if (!running) return;
    let id;
    let last = performance.now();
    const frame = (now) => {
      setT((v) => v + (now - last) / 1000);
      last = now;
      id = requestAnimationFrame(frame);
    };
    id = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(id);
  }, [running]);
  const x = 30 + ((t * 80) % 240);
  const y = 110 - Math.abs(Math.sin(t * 4)) * 80;
  return (
    <Stack gap="sm">
      <svg viewBox="0 0 300 140" width={300} ariaLabel="Bouncing ball">
        <rect x={0} y={0} width={300} height={140} rx={12} fill="#dff1ff" />
        <rect x={x - 12} y={126} width={24} height={4} rx={2} fill="#00000033" />
        <circle cx={x} cy={y} r={14} fill="#ff6347" stroke="#7a1f10" strokeWidth={2} />
      </svg>
      <Row gap="sm">
        <Button variant="outline" onClick={() => setRunning(!running)}>{running ? "Pause" : "Play"}</Button>
        <Text tone="muted" size="small">{t.toFixed(1)} s</Text>
      </Row>
    </Stack>
  );
}
`;

/** The guide's example program (it renders under both profiles with nothing dropped). */
export const AGENT_GUIDE_EXAMPLE = EXAMPLE;

/** The whole guide, as Markdown. */
export function agentGuide(catalog: Catalog, options: AgentGuideOptions = {}): string {
  const profile = options.profile ?? "portable/1";
  const open = profile === "web-open/1";
  const name = options.catalogName ?? "Raft";
  const blockSyntax = options.blockSyntax ?? "one fenced code block whose info string is exactly\n`genui` containing a React component";
  const sharedStateNote = options.sharedStateNote ?? "saved with the message: every reader sees the same value, it survives a reload, and\n  you see it when you read the message";
  const replyNote = options.replyNote ?? "puts `text` into the reader's message box for them to send (use it\n  for a form's submit or a \"confirm\" button)";
  const elements = open
    ? `- **Any HTML and SVG element**, lower case as usual: \`div\`, \`span\`, \`p\`, \`h1\`..\`h6\`,
  \`ul\`/\`li\`, \`table\`, \`button\`, \`input\`, \`textarea\`, \`select\`, \`label\`, \`img\`, \`details\`,
  \`svg\`, \`g\`, \`path\`, \`circle\`, \`rect\`, \`text\`, \`defs\`, \`linearGradient\`, \`animate\` ...
- **\`style={{ ... }}\`** (an object) with any CSS: gradients, shadows, \`transform\`,
  \`transition\`, \`position\`. \`className\` names classes of YOUR OWN \`<style>\` element
  only: the app's own classes cannot be reached from a block, so do not use theirs.
- A \`<style>\` element for \`@keyframes\` and rules (it only applies inside your block).`
    : `- **A fixed set of plain elements** (listed under "Elements" below): \`div\` and \`span\`
  with a \`style\` object of the listed properties, and SVG drawing elements with the
  listed attributes. Any other tag, attribute or style property is not drawn (the reader
  sees a notice in its place, or the property is ignored). No \`className\`, no \`<style>\`.
- **Numbers, not strings**: every size, coordinate and length is a JSX number
  (\`width={120}\`, \`cx={5}\`, \`style={{ gap: 8, fontSize: 14 }}\`). \`"120"\`, \`"12px"\`,
  \`"50%"\`, \`"1em"\` and \`"auto"\` are ignored. Colours are hex (\`"#e11"\`, \`"#11223380"\`),
  \`"currentColor"\`, \`"black"\`, \`"white"\` or \`"transparent"\`; no other names, no \`rgb()\`.
  A value outside its range is ignored, not adjusted.`;
  const events = open
    ? `- Events: any \`onClick\`, \`onChange\`, \`onInput\`, \`onKeyDown\`, \`onMouseMove\` ... with a
  function. The handler gets a plain object: \`e.target.value\`, \`e.target.checked\`,
  \`e.key\`, \`e.clientX\`, \`e.clientY\`, \`e.offsetX\`, \`e.offsetY\`, \`e.deltaY\`, \`e.type\`.`
    : `- Events: only the ones listed for each component or element (\`onClick\`, \`onChange\`,
  \`onCheckedChange\`, \`onValueChange\`). A handler of a plain element or a Button gets no
  argument; \`Input\` \`onChange\` gets \`e.target.value\`.`;
  const motion = open
    ? "that sets state; start it in `useEffect` and return the cleanup. CSS animations and\n  SVG `<animate>` / `<animateTransform>` also run by themselves."
    : "that sets state; start it in `useEffect` and return the cleanup. There are no CSS\n  animations or transitions: move things by rendering new values.";
  const missing = open
    ? "- No `script`, `iframe`, `object`, `embed`, `link`, `meta`: they are not drawn."
    : "- No `script`, `iframe`, `img`, `a`, form elements or any tag that is not listed: they are\n  not drawn. Use the components for controls, links and tables.";
  const images = open
    ? "- Remote images, video and CSS `url()` are **not loaded** unless the reader's app allows\n  that address (most do not): an `<img>` is then replaced by its `alt` text, so always\n  write one. Draw pictures with inline SVG, emoji or a small inline `data:image/png|jpeg|webp;base64,...` URL (under 8000 characters, not SVG, not animated).\n  Links are `https:` URLs; the app shows where one goes before opening it."
    : "- No remote images. Draw with SVG or use emoji. A `Link` takes an `http(s)` URL; the\n  reader's app shows where it goes before opening it.";
  const elementSection = open
    ? ""
    : `
## Elements

Lower-case tags and everything each may have; \`style\` is an object of the listed
properties. SVG elements exist only inside \`<svg>\`.

- A \`div\` is a box that lays its children out in a **column** (\`flexDirection: "row"\` for
  a row), stretched across it, with no gap, padding or border unless you give them.
  There is no margin, no wrapping and nothing grows or shrinks: use \`gap\`, \`padding\`
  and explicit \`width\` / \`height\`. Lengths are in px; \`lineHeight\` is a height in px
  too (not a multiplier) and must not be smaller than \`fontSize\`; \`minWidth\` must not
  exceed \`maxWidth\`; padding must fit inside a given width / height. A \`style\` that
  breaks one of these is ignored as a whole.
- Text directly in a \`div\` is one line of text; put differently styled words in
  \`<span>\`s next to each other, or in one \`<span>\` that holds text and \`<span>\`s. A
  \`span\` holds only text and \`span\`s and takes only the text styles${options.primitivesVersion === "portable-primitives/2" ? " and \`opacity\` (0..1: it fades the\n  span as a whole, it does not hide it and does not change the layout)" : ""}.
- \`svg\` holds \`g\`, shapes, \`text\` and \`linearGradient\` (directly: no \`defs\` needed);
  \`linearGradient\` holds \`stop\`s with offsets that do not decrease; \`fill="url(#id)"\`
  must name a gradient of the same \`svg\`. Without \`width\` / \`height\` an \`svg\` is
  300 x 150; with one of them and a \`viewBox\` the other follows the ratio. Shapes are
  filled with the text colour unless you say otherwise. Name a drawing with \`ariaLabel\`.

${ELEMENTS_START}
${elementReference(catalog, options.primitivesVersion)}
${ELEMENTS_END}
`;
  return `# Answering with a generated interface (\`genui\`)

When someone asks for something that is better shown than told (a poll, a form, a
table, a dashboard, a checklist, a picker, a drawing, an animation, a small game),
answer with: one short sentence, then ${blockSyntax}, then optionally one closing sentence. The block is
drawn as real, interactive UI inside your message. Do it; do not explain what cannot be
done. For a plain question, answer in plain text: no block.

## What you can use

- React: \`export default function Name() { ... }\`, no \`import\`. Globals: \`useState\`,
  \`useReducer\`, \`useMemo\`, \`useCallback\`, \`useRef\`, \`useEffect\`, \`useSharedState\`,
  \`useReducedMotion()\` (true: draw the final / still pose; frame callbacks are paused then). Helper
  components and constants above the default export are fine. Plain JavaScript and JSX.
- **\`const [todos, setTodos] = useSharedState("todos", initial)\`**: like \`useState\`, but
  ${sharedStateNote}.
  Use it for anything the reader changes that you may need to know later (ticks, votes,
  choices, form answers); \`useState\` for the rest (hover, open tabs). JSON values only.
${elements}
- **Timers and frames**: \`setTimeout\`, \`setInterval\`, \`requestAnimationFrame\` and their
  \`clear\`/\`cancel\`, \`performance.now()\`, \`Date\`. An animation is a timer or a frame loop
  ${motion}
- **Anything that moves or counts starts by itself** when the block appears (initial
  state "running"): an animation, a countdown, a clock, a progress run. Add pause /
  restart buttons if useful, but never make the reader press Start to see it work.
${events}
- **The ${name} components listed below** (capitalised). Prefer them for controls, cards,
  tables and layout so the result looks native to the app; use plain elements${open ? ", `style`" : ""}
  and SVG for everything they do not cover (drawings, motion, custom looks).
- \`raft.reply(text)\` ${replyNote}. \`raft.openLink(url)\` asks the app to open an http(s) page.

## What does not exist

${missing}
- No \`fetch\`, \`window\`, \`document\`, storage, \`ref\`s to DOM nodes, canvas drawing calls,
  \`dangerouslySetInnerHTML\`. All data is written in the code; \`useState\` lives only in
  the reader's open page (\`useSharedState\` is saved, up to 64 KB per block). Draw with SVG or styled elements, not canvas.
${images}
- Colours: the page may be light or dark. Use \`currentColor\` or leave text colour alone
  outside surfaces you paint yourself; on your own painted background set both.
- Keep each handler, timer callback and render fast (well under 50 ms; a block that is
  too busy is paused), under about 150 lines, list items with a \`key\`, at most a few
  timers. Your block is clipped to its own box.
- One component per block; finish the block (an unfinished one is shown as a preview that does not respond).

## ${name} components

Name (whether it takes children): props and allowed values; every prop is optional and
anything else on these is ignored (no \`style\` / \`className\` on them: wrap in a \`div\`).
\`Input\` \`onChange={(e) => setX(e.target.value)}\`; \`Checkbox\` / \`Switch\`
\`onCheckedChange={(checked) => ...}\`; \`Tabs\` \`onValueChange={(value) => ...}\`.
\`Tabs\` holds a \`TabsList\` of \`TabsTab\`s and one \`TabsPanel\` per value; \`Table\` holds
\`TableHeader\` / \`TableBody\` with \`TableRow\`s of \`TableHead\` / \`TableCell\`.

${REFERENCE_START}
${componentReference(catalog)}
${REFERENCE_END}
${elementSection}
## Example

A ball that bounces by itself, with a ${name} button to pause it.

\`\`\`genui
${EXAMPLE}\`\`\`
`;
}
