// The canonical guest runtime as ONE asset: the script every host evaluates inside its
// QuickJS context before it loads a program (the hooks, the element function, the
// renderer that returns a genui.tree/1 frame). The web host evaluates the string
// SANDBOX_RUNTIME of src/sandboxRuntime.ts; this script writes exactly that string:
//
//   dist/guest-runtime.js              the script (UTF-8, no imports, no host / DOM / Node)
//   dist/guest-runtime.manifest.json   { guestRuntimeVersion, sha256, bytes, file }
//
// and keeps src/guestRuntimeInfo.ts and GUEST-ABI.md (generated, committed) equal to the
// manifest: the web host can say which guest runtime it runs, and another host (Kotlin)
// has the ABI it must provide: the bindings the script needs, the entry points it offers. Deterministic: the output depends on
// the source string and the package version only (no time, no path, no machine).
//
//   node scripts/build-guest.mjs           write the three files
//   node scripts/build-guest.mjs --check   exit 1 when src/guestRuntimeInfo.ts is not current
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The string the web host evaluates, taken from the source module itself. */
async function guestSource() {
  const result = await build({ entryPoints: [join(root, "src/sandboxRuntime.ts")], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "warning" });
  const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
  if (typeof module.SANDBOX_RUNTIME !== "string") throw new Error("src/sandboxRuntime.ts does not export SANDBOX_RUNTIME");
  return module.SANDBOX_RUNTIME;
}

/** The host ABI's version. Raise it when an entry point, a required binding or a calling
 *  rule changes incompatibly (the lists below are read off the script, this number is not). */
export const ABI_VERSION = 2;
/** Bindings the script refuses to start without, and entry points a host may leave uncalled. */
export const REQUIRED_BINDINGS = ["__enter", "__log", "__now"];
const OPTIONAL_ENTRIES = ["__cellStats", "__delta", "__motion", "__reports"];
/**
 * Extensions of this ABI version: entry points added AFTER its first asset. A script of
 * the same abiVersion may not have them (an older asset), so they are never part of what
 * a host verifies: a host that wants one PROBES for it (is it a function on the global
 * after evaluating?) and calls it only then; without it the host says the feature is not
 * available, it does not refuse the script. Everything not listed here is the ABI's
 * fixed set: removing or changing one of those is a new abiVersion.
 */
export const EXTENSION_ENTRIES = ["__reports"];

/** What each entry point is for, takes and returns. The NAMES and PARAMETERS come from the
 *  script; an entry without a line here, or a line without an entry, fails the build. */
const ENTRY_NOTES = {
  __defineHosts: ["once, right after the script is evaluated", "json: JSON array of the catalog's component names (capitalised names become globals that JSX resolves to host components)", "nothing"],
  __epoch: ["once, after __defineHosts, when the host numbers its guest instances", "n: the runtime epoch (integer) every frame of this instance carries", "nothing"],
  __sharedLoad: ["before the first load when a confirmed shared state exists, and whenever a newer confirmed state arrives", "json: JSON object, the whole confirmed shared state", "JSON text of a frame when the tree changed, else \"\""],
  __load: ["a whole compiled program (CommonJS-style: `exports.default = Component`)", "code: string; requireDefault: 1 to fail while the code has no default export yet (a streaming prefix), else 0", "nothing; throws on a program error"],
  __loadParts: ["a program that arrives in statements (streaming): the appended finished statements and the unfinished tail", "reset: 1 to drop what was loaded; appendedJson, tailJson: JSON arrays of { c: code, n: names }; requireDefault: 0 | 1; stale: 0 | 1 (cells are stale); cellsJson: JSON array of { i, p, c } or \"\"", "nothing; throws (a message starting \"finished statement: \" asks the host to load the program whole)"],
  __render: ["after a load, and whenever the host wants the current tree", "full: 1 for a complete tree without references, else 0", "JSON text of a genui.tree/1 guest frame { protocol, runtimeEpoch, frameRevision, references?, diagnostics?, root }"],
  __dispatch: ["one user event of the committed frame", "id: the integer handler id from the frame's binding; argsJson: JSON array of the handler's arguments, an event-like one as { $event: fields }", "JSON text of a frame when the handler changed state, else \"\""],
  __tick: ["when a timer or a frame callback is due (the host owns the clock)", "nowMs: the host's clock, the same __now answers with", "JSON { t: frame or null, r: a frame callback is pending, n: next timer deadline in ms or null, c: pending callbacks }"],
  __schedule: ["to learn what to arm without running anything", "none", "JSON { r, n, c } as in __tick"],
  __sharedDefaults: ["after a render of a finished program, to propose a create-if-absent initial state", "none", "JSON object: for each useSharedState key the last render read, the initial value the code gives it"],
  __motion: ["when the host's motion policy is known to differ from the default (no reduction), and whenever it changes", "reduce: 1 = reduce motion (frame callbacks are paused, useReducedMotion() is true), 0 = no reduction", "JSON text of a frame when the policy changed and a program is loaded, else \"\""],
  __delta: ["to switch tree references on or off (optional feature)", "on: 1 | 0", "nothing"],
  __reports: ["to read the reports that repeat (optional): a timer callback that throws and the timer cap go to __log the FIRST time only; later ones are counted here. For the life of the instance", "none", "JSON { e: [{ l: level, m: text, n: times it was made }] in first-made order, s: reports that were not stored and not logged }. At most 32 entries, 300 UTF-16 units of text each, 8192 UTF-8 bytes of text in all"],
  __cellStats: ["diagnostics of the cells / references caches (optional)", "none", "JSON { hits, misses, refs, cellEpoch, refEpoch }"],
};
const BINDING_NOTES = {
  __log: "function (level: string, message: string): console.* of the program and the runtime's own warnings. REQUIRED. Synchronous; the return value is ignored; must not throw.",
  __now: "function (): number, the host's monotonic clock in ms. REQUIRED. Synchronous. performance.now() and timer deadlines follow it.",
  __enter: "function (name: string): 1 | 0. REQUIRED (the script throws while it is evaluated without it). Called by every entry point before it runs, with the entry point's own name: the host answers 1 exactly once per host call into the guest, and only for the entry point it is calling, and 0 otherwise, so program code cannot call an entry point from inside a call. A host must also check, after evaluating the script, that the binding is gone from the global and that an entry point it did not arm throws.",
  __denied: "function (what: string, origin: string, detail: string): the program tried a shared write, raft.reply or raft.openLink outside an event handler (origin names where: the render, a timer, the module body ...); the attempt was dropped. Optional: without it a warning goes to __log.",
  __sharedWrite: "function (json: string): a useSharedState setter ran in an event handler; json is the WHOLE shared object as JSON text (at most 64 KB). Synchronous. Optional: without it setters change the guest's copy only.",
  raft: "object { reply(text: string), openLink(url: string) }: the program's two requests to the host, called only from an event handler (the guest enforces it). Synchronous, return value ignored. Optional: missing functions are no-ops.",
};
/** React-like names a program might reach for: which of them this script really has. */
const CAPABILITY_PROBES = ["useState", "useReducer", "useMemo", "useCallback", "useRef", "useEffect", "useSharedState", "useAction", "useLayoutEffect", "useContext", "createContext", "useId", "useTransition", "useReducedMotion", "forwardRef", "memo"];

/** Evaluates the script against a bare global and reads the ABI off it. */
export function readAbi(source) {
  // The required bindings are given (the script throws without them); it takes them off the global.
  const given = Object.fromEntries(REQUIRED_BINDINGS.map((name) => [name, () => 1]));
  const store = { ...given };
  const wanted = new Set();
  const bare = new Proxy(store, { get: (target, key) => (typeof key === "string" && (!(key in target) || target[key] === given[key]) && wanted.add(key), target[key]) });
  new Function("globalThis", source)(bare);
  for (const name of REQUIRED_BINDINGS) if (name in store) throw new Error(`the script leaves the required binding ${name} on the global`);
  let unguarded = true;
  try {
    const probe = { ...given, __enter: () => 0 };
    new Function("globalThis", source)(probe);
    probe.__schedule();
  } catch (error) {
    unguarded = !/is the host's to call/.test(String(error && error.message));
  }
  if (unguarded) throw new Error("an entry point runs although __enter answered 0");
  let startsWithout = true;
  try {
    new Function("globalThis", source)({ __log: () => 1, __now: () => 1 });
  } catch {
    startsWithout = false;
  }
  if (startsWithout) throw new Error("the script starts without __enter");
  const params = new Map([...source.matchAll(/entry\("(__\w+)", function \(([^)]*)\)/g)].map((m) => [m[1], m[2].split(",").map((p) => p.trim()).filter(Boolean)]));
  const own = Object.getOwnPropertyNames(store);
  // An entry point: a non-enumerable, non-writable function the script defined under a __ name.
  const entryNames = own.filter((name) => name.startsWith("__") && typeof store[name] === "function" && Object.getOwnPropertyDescriptor(store, name).enumerable === false);
  for (const name of entryNames) if (!ENTRY_NOTES[name] || !params.has(name)) throw new Error(`entry point ${name} has no description in scripts/build-guest.mjs`);
  for (const name of Object.keys(ENTRY_NOTES)) if (!entryNames.includes(name) && !EXTENSION_ENTRIES.includes(name)) throw new Error(`scripts/build-guest.mjs describes ${name}, which the script does not define`);
  const bindings = [...wanted].sort();
  for (const name of bindings) if (!BINDING_NOTES[name]) throw new Error(`the script reads the host binding ${name}, which scripts/build-guest.mjs does not describe`);
  for (const name of Object.keys(BINDING_NOTES)) if (!bindings.includes(name)) throw new Error(`scripts/build-guest.mjs describes the binding ${name}, which the script does not read`);
  const capability = (name) => {
    const value = store[name] ?? (store.React && store.React[name]);
    if (typeof value !== "function") return "absent";
    if (name === "useAction") {
      try {
        value();
      } catch (error) {
        if (/UNSUPPORTED_CAPABILITY/.test(String(error && error.message))) return "stub (throws UNSUPPORTED_CAPABILITY)";
      }
    }
    return "implemented";
  };
  return {
    abiVersion: ABI_VERSION,
    entryPoints: entryNames.sort().map((name) => ({ name, params: params.get(name), required: !OPTIONAL_ENTRIES.includes(name), extension: EXTENSION_ENTRIES.includes(name) })),
    hostBindings: bindings,
    requiredBindings: [...REQUIRED_BINDINGS],
    hooks: own.filter((name) => /^use[A-Z]/.test(name) && capability(name) === "implemented").sort(),
    reactNamespace: Object.keys(store.React).sort(),
    programGlobals: own.filter((name) => !name.startsWith("__") && !/^use[A-Z]/.test(name)).sort(),
    compilerGlobals: own.filter((name) => name.startsWith("__") && !entryNames.includes(name)).sort(),
    capabilities: Object.fromEntries(CAPABILITY_PROBES.map((name) => [name, capability(name)])),
  };
}

function abiDoc(manifest) {
  const abi = manifest.abi;
  const list = (items) => items.map((item) => `\`${item}\``).join(", ");
  return `# The guest runtime's host ABI (abiVersion ${abi.abiVersion})

GENERATED by \`scripts/build-guest.mjs\` (a test compares). The names, parameters and lists
are read off the script itself (it is evaluated against a bare global and enumerated);
the sentences are kept in the build script and the build fails when they and the script
disagree. The same data is in \`dist/guest-runtime.manifest.json\` under \`abi\`.

Asset: \`dist/guest-runtime.js\`, ${manifest.bytes} bytes, sha256 \`${manifest.sha256}\`,
\`guestRuntimeVersion\` \`${manifest.guestRuntimeVersion}\`. One plain script (ES2020, no
imports, no DOM, no Node): evaluate it once in a fresh context, as a script, before any
program. Everything is synchronous: the guest never awaits the host and the host never
runs promise jobs for it.

## 1. What the host must put on the global BEFORE evaluating the script

The script reads these once while it is evaluated, keeps them in closures and deletes
the \`__\` ones from the global (program code cannot reach them). A binding that is
called must return at once; one that throws fails the guest call that reached it.

${abi.hostBindings.map((name) => `- \`${name}\`: ${BINDING_NOTES[name]}`).join("\n")}

The host also owns: the memory and stack limits of the context, an interrupt for a call
that runs past its budget, and the clock. The script arms no real timer: it only records
callbacks, and the host calls \`__tick\` when one is due.

## 2. Entry points the host calls

Each is a non-writable function on the global. Arguments and results are strings and
numbers only (JSON text for anything structured); a failure is a thrown Error whose
message the host reports. An entry point runs only when the host has just armed it
(\`__enter\`: one entry per host call, by name). "yes" and "optional" entries are the
fixed set of this abiVersion: every script of it has them (a host may verify all of them
and refuse a script without one); an "optional" one may be left uncalled. An "extension"
was added after this abiVersion's first asset: an older script of the SAME abiVersion
does not have it. A host never requires an extension: it probes (a function on the global
after evaluating?) and calls it only then; without it the host reports that feature as
not available and runs the script as before.

| Entry | Required | Parameters | When the host calls it | Returns |
|---|---|---|---|---|
${abi.entryPoints.map((e) => `| \`${e.name}\` | ${e.extension ? "extension (probe)" : e.required ? "yes" : "optional"} | ${e.params.length ? list(e.params) : "none"}: ${ENTRY_NOTES[e.name][1]} | ${ENTRY_NOTES[e.name][0]} | ${ENTRY_NOTES[e.name][2]} |`).join("\n")}

### What a host verifies before it makes a surface

1. The file's sha256 is the manifest's (the digest says which file it is, not that it fits).
2. \`abiVersion\` is the one the host implements.
3. After evaluating: every entry point of the fixed set (not the extensions) is a function on the global; the
   required bindings (${list(abi.requiredBindings)}) are no longer on the global (the script took
   them; evaluation throws when one is missing).
4. An entry point the host did not arm throws "... is the host's to call".

The script calls its entry points' inner functions directly and keeps the built-ins its
own logic needs (\`Reflect.apply\`, \`Object.defineProperty\`, \`JSON.parse\` / \`stringify\`,
the \`Map\` methods, \`Function\`, \`Error\` ...) from before any program ran, so a program
that replaces \`Function.prototype.apply\` / \`call\` or those built-ins is not handed an
unguarded function. This is source hardening, not a proof: the host still checks every
frame (a frame is a claim) and, independently, the kind of call a shared write or an
action arrived in.

## 3. Order of calls

1. Create the context; put the bindings of section 1 on its global; evaluate the script;
   verify it (section 2).
2. \`__defineHosts(json)\`, then \`__epoch(n)\`.
3. \`__sharedLoad(json)\` when the host already holds a confirmed shared state.
4. Load: \`__load(code, requireDefault)\` for a whole program, or \`__loadParts(...)\` per
   streamed update. Then \`__render(full)\`: the first frame. Validate it on the host
   (the guest's \`g\` kinds and props are claims) before anything is drawn.
5. Any number of, in any order, each from the host's own event loop, one at a time:
   \`__dispatch(id, argsJson)\` for a user event of the COMMITTED frame (the host checks
   epoch, frame revision, node and handler first); \`__tick(nowMs)\` when \`__schedule()\`
   or the last \`__tick\` said something is due and the surface is visible;
   \`__sharedLoad(json)\` for a newer confirmed state ("applyState"); \`__motion(reduce)\`
   when the trusted motion policy changes (a host that never calls it runs without
   reduction; a new context starts without reduction and is told again); a further load.
   A non-empty result is the next frame.
6. After a finished program's render: \`__sharedDefaults()\` once, to propose the initial state.
7. Dispose: there is no entry point. The host stops calling and frees the context (and
   its runtime); pending timers die with it. A new source revision or a finish that
   needs a clean instance is a NEW context with the next epoch.

A shared write, \`raft.reply\` and \`raft.openLink\` leave the guest only through the
bindings, only during \`__dispatch\`. What the host does with them (queue, confirm,
refuse) is the host's; the guest shows its own copy until \`__sharedLoad\` replaces it.

## 4. What a program may use (implemented in this script)

- Hooks (globals, and on \`React\`): ${list(abi.hooks)}.
- \`React\`: ${list(abi.reactNamespace)}.
- Other globals for programs: ${list(abi.programGlobals)}.
- Globals for COMPILED code only (the compiler emits them; not an API for authors): ${list(abi.compilerGlobals)}.

| Name | In this script |
|---|---|
${Object.entries(abi.capabilities).map(([name, state]) => `| \`${name}\` | ${state} |`).join("\n")}

Motion: \`requestAnimationFrame\` is the program's animation queue. Under \`__motion(1)\`
frame callbacks are kept and not run, \`__schedule\` / \`__tick\` report no pending frame
for them, and nothing is replayed when motion returns (each waiting callback then runs
once). \`setTimeout\` / \`setInterval\` are not affected. \`useReducedMotion()\` returns the
policy. What CSS and SVG do under reduction is the host renderer's.

\`require\` is not a global: the host passes a function to the loaded program's wrapper,
and this script's own rejects every module (\`import\` is not supported yet).
`;
}

export async function guestRuntime() {
  const source = await guestSource();
  const bytes = Buffer.from(source, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const manifest = { guestRuntimeVersion: `${version}+${sha256.slice(0, 12)}`, sha256, bytes: bytes.length, file: "guest-runtime.js", abi: readAbi(source) };
  const info = `// GENERATED by scripts/build-guest.mjs from src/sandboxRuntime.ts. Do not edit: run
// \`node scripts/build-guest.mjs\` after the guest runtime changed (a test compares).
/** Which guest runtime this package evaluates: the identity of dist/guest-runtime.js. */
export const GUEST_RUNTIME_INFO = ${JSON.stringify({ guestRuntimeVersion: manifest.guestRuntimeVersion, sha256, bytes: manifest.bytes, file: manifest.file, abiVersion: manifest.abi.abiVersion, entryPoints: manifest.abi.entryPoints.filter((e) => !e.extension).map((e) => e.name), extensionEntryPoints: manifest.abi.entryPoints.filter((e) => e.extension).map((e) => e.name), requiredBindings: manifest.abi.requiredBindings }, null, 2)} as const;
`;
  return { source, manifest, info, doc: abiDoc(manifest) };
}

export async function writeGuestRuntime() {
  const { source, manifest, info, doc } = await guestRuntime();
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "dist/guest-runtime.js"), source);
  writeFileSync(join(root, "dist/guest-runtime.manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, "src/guestRuntimeInfo.ts"), info);
  writeFileSync(join(root, "GUEST-ABI.md"), doc);
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const { info, manifest } = await guestRuntime();
    let current = "";
    try {
      current = readFileSync(join(root, "src/guestRuntimeInfo.ts"), "utf8");
    } catch {
      // missing: not current
    }
    if (current !== info) {
      console.error(`src/guestRuntimeInfo.ts is not current (the guest runtime is ${manifest.guestRuntimeVersion}); run node scripts/build-guest.mjs`);
      process.exit(1);
    }
    console.log(`guest runtime ${manifest.guestRuntimeVersion}: current`);
  } else {
    const manifest = await writeGuestRuntime();
    console.log(`dist/guest-runtime.js: ${manifest.bytes} bytes, sha256 ${manifest.sha256}, version ${manifest.guestRuntimeVersion}`);
  }
}
