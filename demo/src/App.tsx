/**
 * The playable page. It uses the extracted packages (@genui/session prepare,
 * @genui/renderer-react SproutSurface and the stream handle, @genui/catalog-raft-ui),
 * @sprout-ui/state-action's client coordinator (hostAdapter.ts), this repository's
 * fixtures, and demo-server for everything that is not this page's own: shared state,
 * actions, the agent, the model stream. Nothing of that is simulated in the page.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import wasmUrl from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import type { Profile } from "@genui/protocol";
import { createEphemeralState, createSourceStream } from "@genui/renderer-react";
import type { SproutHostAdapters } from "@genui/renderer-react";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import type { SurfaceIdentity } from "@sprout-ui/state-action";
import { parseFences } from "../../demo-server/src/fence";
import type { ServerEvent, TurnEntry } from "../../demo-server/src/wire";
import { DASHBOARD_SOURCE } from "../../test-fixtures/genuiExamples";
import { Block } from "./Block";
import type { BlockOptions } from "./Block";
import type { StateLogEntry } from "./hostAdapter";
import { ReplayModelStream, ServerModelStream } from "./modelStream";
import type { ModelStream, ModelStreamRequest } from "./modelStream";
import { HOSTILE_SAMPLES, SAMPLES } from "./samples";
import { ServerConnection } from "./serverClient";
import type { ConnectionStatus } from "./serverClient";

const CHUNK_SIZES = [16, 64, 256] as const;
const SPEEDS = [
  { label: "fast (5 ms / chunk)", ms: 5 },
  { label: "medium (30 ms / chunk)", ms: 30 },
  { label: "slow (150 ms / chunk)", ms: 150 },
  { label: "very slow (600 ms / chunk)", ms: 600 },
] as const;

/** The demo's one message and its one shared surface. The generation is fixed: this page
 *  has no "remove and reuse the id" (that would be the server's to count). */
const SCOPE_ID = "demo-message-1";
const EDITOR_SURFACE: SurfaceIdentity = { scopeId: SCOPE_ID, surfaceId: "editor-block", surfaceGeneration: 1, stateSchemaVersion: 1 };
/** This tab's viewers. A claim, not an account: the demo has none. */
const TAB = Math.random().toString(36).slice(2, 8);

interface PendingLink {
  url: string;
  surfaceId: string;
  from: "link" | "guest";
}

function useEngine(): { engine: Prepared | null; error: string | null } {
  const [state, setState] = useState<{ engine: Prepared | null; error: string | null }>({ engine: null, error: null });
  useEffect(() => {
    let alive = true;
    prepare({ engine: { wasmUrl } }).then(
      (engine) => alive && setState({ engine, error: null }),
      (e: unknown) => alive && setState({ engine: null, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      alive = false;
    };
  }, []);
  return state;
}

/** Prose around a block: the gap the block left (several blank lines) is one blank line. */
const tidy = (prose: string): string => prose.trim().replace(/\n{3,}/g, "\n\n");

/** Only what the page's own controls need. That a run was cancelled or failed is the
 *  stream handle's state now (cancel() / fail()): the surface shows it on the block. */
type Phase = { kind: "idle" } | { kind: "streaming" };

/** How a source reaches a block: whole (the `source` prop), or through a stream handle. */
function useSourceInput(initial: string) {
  const [stream] = useState(() => createSourceStream());
  const [whole, setWhole] = useState<string | null>(initial);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [prose, setProse] = useState("");
  /** The source on show was written by the server's agent (a generate turn), not by this page. */
  const [generated, setGenerated] = useState(false);
  const cancel = useRef<(() => void) | null>(null);
  const stop = useCallback(() => {
    if (!cancel.current) return;
    // Cancelled is not finished: the handle's revision ends as "cancelled" (read-only
    // on every surface that shows it), and the transport is told to stop.
    cancel.current();
    cancel.current = null;
    setPhase({ kind: "idle" });
  }, []);
  const sendWhole = useCallback((source: string) => {
    cancel.current?.();
    cancel.current = null;
    setPhase({ kind: "idle" });
    setProse("");
    setGenerated(false);
    setWhole(source);
  }, []);
  /**
   * `own`: the run carries this page's own text (a local replay): its revisions are the
   * surface's ("local"). Without it the run is a generated answer of the server's: the
   * server publishes that source under a revision of ITS, which this page is not told (no
   * event of the generate stream and no route carries it), so the run has no revision:
   * the surface shows it as a preview and sends nothing for it.
   */
  const streamIt = useCallback((model: ModelStream, request: ModelStreamRequest, own = false) => {
    cancel.current?.();
    setGenerated(!own);
    // Another source: a new revision of the same handle; the blocks switch to it. The
    // writer is bound to that revision (the library's rule): whatever an older run still
    // delivers is dropped by its own writer, and nothing but finishSource finishes.
    const writer = stream.start(own ? { sourceRevision: "local" } : undefined);
    let offset = 0;
    setWhole(null);
    setProse("");
    setPhase({ kind: "streaming" });
    const ended = () => {
      if (stream.revision !== writer.revision) return;
      cancel.current = null;
      setPhase({ kind: "idle" });
    };
    const run = model.start(request, {
      onChunk: (text) => {
        if (writer.appendSource(text, offset)) offset += text.length;
      },
      onProse: (text) => writer.live && setProse((p) => p + text),
      onDone: (check) => {
        // The only way a streamed source is finished: the transport's explicit completion.
        writer.finishSource(check);
        ended();
      },
      onCancelled: (reason) => {
        writer.cancel(reason);
        ended();
      },
      onError: (error) => {
        writer.fail(error.message);
        ended();
      },
    });
    cancel.current = () => {
      run.cancel();
      writer.cancel("stopped here");
    };
  }, [stream]);
  useEffect(() => () => cancel.current?.(), []);
  return { stream: whole === null ? stream : undefined, source: whole ?? undefined, generated, phase, prose, sendWhole, streamIt, stop };
}

function PhaseNote({ phase }: { phase: Phase }) {
  if (phase.kind === "streaming") return <div className="banner">Generating: the block is a preview. It is not finished and does not save or send anything yet.</div>;
  return null;
}

export function App() {
  const { engine, error } = useEngine();
  const [sampleId, setSampleId] = useState(SAMPLES[0]!.id);
  const [text, setText] = useState(SAMPLES[0]!.source);
  const [prompt, setPrompt] = useState("a todo list with a summarize button");
  const [chunkSize, setChunkSize] = useState<number>(64);
  const [speed, setSpeed] = useState<number>(30);
  const [profile, setProfile] = useState<Profile>("portable/1");
  const [cells, setCells] = useState(false);
  const [coalesce, setCoalesce] = useState(false);
  const [viewer, setViewer] = useState(true);
  const [latency, setLatency] = useState(0);
  // The first sample that needs no particular profile.
  const [hostileId, setHostileId] = useState(HOSTILE_SAMPLES.find((s) => !s.needs)!.id);
  // The page's resource policy: nothing remote by default; optionally its own origin.
  const [ownImages, setOwnImages] = useState(false);
  const ownImagesRef = useRef(ownImages);
  ownImagesRef.current = ownImages;
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const [stateLog, setStateLog] = useState<StateLogEntry[]>([]);
  const [more, setMore] = useState(false);

  const options = useMemo<BlockOptions>(() => ({ profile, cells, coalesce }), [profile, cells, coalesce]);
  const main = useSourceInput(SAMPLES[0]!.source);
  const hostile = HOSTILE_SAMPLES.find((s) => s.id === hostileId)!;
  const hostileInput = useSourceInput(hostile.source);

  // ---- demo-server ------------------------------------------------------------------------
  const [connection] = useState(() => new ServerConnection());
  const [link, setLink] = useState<{ status: ConnectionStatus; detail?: string }>({ status: connection.token ? "connecting" : "no-token" });
  const [transport, setTransport] = useState(connection.transport);
  useEffect(() => connection.onTransport(setTransport), [connection]);
  const [health, setHealth] = useState<{ provider: string; model: string | null } | null>(null);
  const [turns, setTurns] = useState<TurnEntry[]>([]);
  const turnsRef = useRef<TurnEntry[]>([]);
  const logState = useCallback((entry: StateLogEntry) => setStateLog((log) => [...log.slice(-60), entry]), []);
  const latencyRef = useRef(latency);
  latencyRef.current = latency;
  const sendWholeRef = useRef(main.sendWhole);
  sendWholeRef.current = main.sendWhole;

  useEffect(() => {
    if (!connection.token) return;
    const put = (next: TurnEntry[]) => {
      turnsRef.current = next.slice(-30);
      setTurns(turnsRef.current);
    };
    const change = (turnId: string, edit: (turn: TurnEntry) => TurnEntry) => put(turnsRef.current.map((t) => (t.turnId === turnId ? edit(t) : t)));
    const onEvent = (event: ServerEvent) => {
      if (event.type === "turn-start") put([...turnsRef.current.filter((t) => t.turnId !== event.turnId), { turnId: event.turnId, cause: event.cause, status: "running", text: "", tools: [] }]);
      else if (event.type === "turn-text") change(event.turnId, (t) => ({ ...t, text: t.text + event.text }));
      else if (event.type === "turn-tool") change(event.turnId, (t) => ({ ...t, tools: [...t.tools, event.line] }));
      else if (event.type === "turn-end") {
        change(event.turnId, (t) => ({ ...t, status: event.status, ...(event.error ? { error: event.error } : {}) }));
        // The agent answered an action with a new source for this surface: a new source
        // revision for every pane (taken whole, when the turn has ended and the block is closed).
        const turn = turnsRef.current.find((t) => t.turnId === event.turnId);
        if (event.status === "done" && turn?.cause.kind === "action") {
          const block = parseFences(turn.text).blocks.find((b) => b.complete && b.id === EDITOR_SURFACE.surfaceId);
          if (block) {
            setText(block.source);
            sendWholeRef.current(block.source);
          }
        }
      }
    };
    connection.request<{ provider: string; model: string | null }>("GET", "/api/health").then(setHealth, () => undefined);
    connection.request<{ turns: TurnEntry[] }>("GET", `/api/conversation?scopeId=${encodeURIComponent(SCOPE_ID)}`).then(({ turns: stored }) => put([...stored, ...turnsRef.current.filter((t) => !stored.some((s) => s.turnId === t.turnId))]), () => undefined);
    return connection.connect(SCOPE_ID, `page-${TAB}`, onEvent, (status, detail) => setLink({ status, ...(detail ? { detail } : {}) }));
  }, [connection]);

  const base = useMemo<SproutHostAdapters>(() => ({
    // Remote resources: denied unless this returns a URL. Here: images of this page's
    // own origin, when the toggle is on, as they are (a real host would return its proxy's URL).
    resolveResource: (url, kind) => {
      try {
        return ownImagesRef.current && kind === "image" && new URL(url).origin === window.location.origin ? url : null;
      } catch {
        return null;
      }
    },
    // What the resolver may answer with: https, or this page's own origin when the page
    // itself is on plain http (a demo on loopback). Without this the own-origin toggle
    // answered with an http: URL and the library refused it (RESOURCE_BLOCKED): seen in Chromium.
    ...(typeof window !== "undefined" && window.location.protocol === "http:" ? { resourcePolicy: { httpOrigins: [window.location.origin] } } : {}),
    // The host shows the real target; nothing has navigated.
    openLink: (url, info) => setPendingLink({ url, surfaceId: info.surfaceId, from: info.from }),
  }), []);
  // Without a server nothing external exists. The page passes NO state / action adapter
  // then and the library refuses (UNSUPPORTED_CAPABILITY in the block's status line and
  // diagnostics): the page no longer has refusing adapters of its own.
  const offline = base;
  const paneServer = useCallback((name: string) => (connection.token ? { connection, identity: EDITOR_SURFACE, viewerId: `${name}-${TAB}`, latency: () => latencyRef.current, log: logState } : undefined), [connection, logState]);
  const _serverA = useMemo(() => paneServer("pane-a"), [paneServer]);
  const _serverB = useMemo(() => paneServer("pane-b"), [paneServer]);

  const pick = (id: string) => {
    const sample = SAMPLES.find((s) => s.id === id)!;
    setSampleId(id);
    setText(sample.source);
  };
  const sample = SAMPLES.find((s) => s.id === sampleId);
  const replay = (source: string): ModelStream => new ReplayModelStream(source, { chunkSize, intervalMs: speed });
  const fromServer = useMemo(() => new ServerModelStream(connection, `page-${TAB}`), [connection]);
  // A new surface (and with it a new coordinator) whenever the surface would be remade.
  const paneKey = `${profile}:${cells}:${coalesce}`;
  // Whose source the block has. A sample, the editor's text or a local replay of it is THIS
  // PAGE's: the server never published it, so it is no authority for it and saves nothing
  // for it (it refuses such a write, and has no route that would take a page's source). The
  // surface numbers such a source itself ("local") and its shared state is kept in this
  // window only, by the library's explicit adapter, which labels the block so.
  // An answer the server generated is the server's source, published under ITS revision,
  // which this page is not told: the block is a preview of it and sends nothing (see
  // useSourceInput). So nothing on this page is saved on the server; the chat page is
  // where a generated interface's state is saved and shared.
  const ownSource = !main.generated;
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- A new store whenever the block is mounted again (its key below).
  const windowA = useMemo(() => ({ ...base, ...createEphemeralState() }), [base, paneKey, ownSource]);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- As above.
  const windowB = useMemo(() => ({ ...base, ...createEphemeralState() }), [base, paneKey, ownSource]);
  const stateKey = `${paneKey}:${ownSource ? "window" : "server"}`;

  if (error) return <div className="page"><div className="panel">The engine could not start: {error}</div></div>;
  if (!engine) return <div className="page"><div className="panel">Starting the engine (QuickJS, WebAssembly)...</div></div>;

  const serverLine =
    link.status === "no-token"
      ? "No server: open this page with the #token=... the demo server prints at start. Nothing is saved."
      : link.status === "live"
        ? `Connected${health ? ` · ${health.provider}${health.model ? ` · ${health.model}` : ""}` : ""}`
        : link.status === "connecting"
          ? "Connecting..."
          : `Server not reachable: ${link.detail ?? ""}. Nothing new is saved.`;

  const canAsk = link.status === "live" && main.phase.kind !== "streaming";
  return (
    <div className="page">
      <header className="top">
        <div>
          <h1>Sprout</h1>
          <div className="muted">An agent answers with a working interface, drawn natively inside the message. Its state is shared, and its buttons can call the agent back.</div>
        </div>
        <div className={`status status-${link.status}`} data-testid="server-status" data-transport={transport}>{serverLine}{transport === "poll" && connection.token ? <span className="muted" data-testid="transport-note" title="Streamed responses did not arrive (or #transport=poll was asked for): the page asks the server in long polls instead."> · polling</span> : null}</div>
      </header>

      <section className="ask panel">
        <label htmlFor="prompt"><b>Ask the agent for an interface</b></label>
        <div className="ask-row">
          <input id="prompt" data-testid="prompt-input" value={prompt} maxLength={4000} placeholder="a small to-do list with a button that asks you to summarize it" onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => {
            if (e.key === "Enter" && canAsk) main.streamIt(fromServer, { prompt, surface: { identity: EDITOR_SURFACE, currentSource: text } });
          }} />
          <button type="button" className="primary" data-testid="generate-button" disabled={!canAsk} title="POST /api/generate: the agent's answer is streamed and the block's source is cut out of it as it arrives." onClick={() => main.streamIt(fromServer, { prompt, surface: { identity: EDITOR_SURFACE, currentSource: text } })}>Generate</button>
          <button type="button" data-testid="stop-button" disabled={main.phase.kind !== "streaming"} onClick={main.stop}>Stop</button>
        </div>
        <div className="muted">
          {health?.provider === "scripted"
            ? "This server runs the scripted provider (no model): a prompt that names a to-do list or a counter gets that canned source; any other prompt replays the source in the developer tools below."
            : health
              ? `Answered by ${health.provider}${health.model ? ` (${health.model})` : ""}. One request at a time; a request may take a minute.`
              : "The answer streams into the block below."}
        </div>
      </section>

      <main className="message" data-testid="message">
        <div className="author">Agent's message</div>
        {main.prose.trim() ? <p style={{ whiteSpace: "pre-wrap" }} data-testid="prose">{tidy(main.prose)}</p> : <p className="muted">The block below is a generated interface, shown to two readers side by side.</p>}
        {ownSource
          ? <div className="banner" data-testid="window-state-note">This source is a sample or the editor's own text: the server did not publish it, so it saves nothing for it. What you change in the block is kept only in this window, separately for each reader, and is gone on a reload.</div>
          : <div className="banner" data-testid="preview-state-note">This answer is shown as a preview: this page is not told which revision of the source the server published, so nothing you do in the block is saved or sent to the agent. The chat page saves and shares what is done in a generated interface.</div>}
        {connection.token ? null : <div className="banner" data-testid="no-server">No server connection: shared state and actions are unavailable in this page. Nothing is saved, and nothing pretends to be.</div>}
        <div data-testid="phase-note" data-phase={main.phase.kind}><PhaseNote phase={main.phase} /></div>
        <div className="panes">
          <div data-testid="pane-a">
            <div className="pane-title">Reader A</div>
            <Block key={`a:${stateKey}`} engine={engine} surfaceId={EDITOR_SURFACE.surfaceId} label="Generated interface · reader A" source={main.source} stream={main.stream} options={options} host={ownSource ? windowA : offline} />
          </div>
          {viewer ? (
            <div data-testid="pane-b">
              <div className="pane-title">Reader B (a second viewer of the same block)</div>
              <Block key={`b:${stateKey}`} engine={engine} surfaceId={EDITOR_SURFACE.surfaceId} label="Generated interface · reader B" source={main.source} stream={main.stream} options={options} host={ownSource ? windowB : offline} />
            </div>
          ) : null}
        </div>

        <div className="turns" data-testid="agent-turns">
          {turns.filter((turn) => turn.cause.kind === "action").map((turn) => (
            <div key={turn.turnId} className="turn" data-testid="agent-turn" data-status={turn.status}>
              <div className="author">Agent's reply <span className="muted">· after "{turn.cause.kind === "action" ? turn.cause.action : ""}" from the block · {turn.status === "running" ? "working..." : turn.status}{turn.error ? `: ${turn.error}` : ""}</span></div>
              {/* The agent's words are text, never markup. */}
              <div style={{ whiteSpace: "pre-wrap" }} data-testid="agent-reply">{tidy(parseFences(turn.text).prose)}</div>
              {turn.tools.length ? <div className="muted">{turn.tools.join(" · ")}</div> : null}
            </div>
          ))}
        </div>
      </main>

      <details className="panel dev" data-testid="dev-tools">
        <summary><b>Developer tools</b> <span className="muted">source, samples, toggles, logs, more blocks</span></summary>
        <div className="muted">Engine: {engine.engine}, one QuickJS runtime per surface: {String(engine.isolated)}, prepare {engine.prepareMs} ms.</div>
        <h2>Source of the block</h2>
        <div className="controls">
          <label>
            sample
            <select data-testid="sample-select" value={sampleId} onChange={(e) => pick(e.target.value)}>
              {SAMPLES.map((s) => (
                <option key={s.id} value={s.id}>{s.title}</option>
              ))}
            </select>
          </label>
        </div>
        {sample?.note ? <div className="muted">{sample.note}</div> : null}
        {sample?.needs && sample.needs !== profile ? <div className="banner">This sample needs profile {sample.needs}; the page is on {profile}.</div> : null}
        <textarea value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} aria-label="source" data-testid="source-editor" />
        <div className="controls">
          <button type="button" data-testid="send-whole" onClick={() => main.sendWhole(text)}>Send whole</button>
          <button type="button" title="No server, no model: the text above cut into chunks on a timer in this page." onClick={() => main.streamIt(replay(text), { prompt: "(replay)" }, true)}>Replay locally (offline)</button>
          <label>
            chunk
            <select value={chunkSize} onChange={(e) => setChunkSize(Number(e.target.value))}>
              {CHUNK_SIZES.map((size) => (
                <option key={size} value={size}>{size} characters</option>
              ))}
            </select>
          </label>
          <label>
            speed
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {SPEEDS.map((s) => (
                <option key={s.ms} value={s.ms}>{s.label}</option>
              ))}
            </select>
          </label>
          <span className="muted">{text.length} characters</span>
        </div>

        <h2>Toggles (a change makes new surfaces)</h2>
        <div className="controls">
          <label>
            profile
            <select data-testid="profile-select" value={profile} onChange={(e) => setProfile(e.target.value as Profile)}>
              <option value="portable/1">portable/1</option>
              <option value="web-open/1">web-open/1</option>
            </select>
          </label>
          <label><input type="checkbox" checked={cells} onChange={(e) => setCells(e.target.checked)} /> cells</label>
          <label><input type="checkbox" checked={coalesce} onChange={(e) => setCoalesce(e.target.checked)} /> coalescePerFrame</label>
          <label><input type="checkbox" checked={viewer} onChange={(e) => setViewer(e.target.checked)} /> second reader</label>
          <label>
            delay before a write is sent
            <select value={latency} onChange={(e) => setLatency(Number(e.target.value))}>
              <option value={0}>0 ms</option>
              <option value={400}>400 ms (click in both panes to see a conflict)</option>
              <option value={1500}>1500 ms</option>
            </select>
          </label>
        </div>

        <h2>Shared state and actions (log)</h2>
        <div className="log" data-testid="state-log">
          {stateLog.length === 0 ? <span className="muted">no writes yet</span> : null}
          {stateLog.map((entry, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
            <div key={index}>{entry.client}: {entry.what}</div>
          ))}
        </div>
        <h2>All agent turns</h2>
        <div className="log">
          {turns.length === 0 ? <span className="muted">none yet</span> : null}
          {turns.map((turn) => (
            <div key={turn.turnId}><b>{turn.turnId}</b> · {turn.cause.kind === "action" ? `action "${turn.cause.action}" from ${turn.cause.surfaceId} (${turn.cause.actorId})` : "generate"} · {turn.status}{turn.error ? `: ${turn.error}` : ""}{turn.tools.length ? ` · ${turn.tools.join(" · ")}` : ""}</div>
          ))}
        </div>

        <h2>More blocks</h2>
        <label><input type="checkbox" checked={more} data-testid="more-blocks" onChange={(e) => setMore(e.target.checked)} /> show a fixture block and the hostile samples (untrusted code that misbehaves)</label>
        {more ? (
          <div>
            <p className="muted">A fixture sent whole (no server connection: a shared write or an action from it is refused), so that a failing neighbour can be seen not to affect it.</p>
            <div data-testid="fixture-pane">
              <Block engine={engine} surfaceId="dashboard" label="Fixture (dashboard), sent whole" source={DASHBOARD_SOURCE} options={options} host={offline} />
            </div>
            {/* The host page's own class "danger" (styles.css). A block that writes className="danger" must not get this outline: see the sample "A class name the host page also uses". */}
            <p className="danger host-danger" data-testid="host-danger">The host page's own element with the class <code>danger</code>: the dashed outline is the page's rule, and no block may pick it up.</p>
            <p className="muted">A hostile sample. What should happen is written next to it; the diagnostics the surface reported are under the block.</p>
            <div className="hostile-list">
              {HOSTILE_SAMPLES.map((s) => (
                <button key={s.id} type="button" className="plain-button" data-testid={`hostile-${s.id}`} aria-pressed={s.id === hostileId} onClick={() => {
                  setHostileId(s.id);
                  hostileInput.sendWhole(s.source);
                }}>
                  {s.title}{s.needs ? ` (meant for ${s.needs})` : ""}
                </button>
              ))}
            </div>
            <div className="controls">
              <button type="button" onClick={() => hostileInput.sendWhole(hostile.source)}>Send whole</button>
              <button type="button" onClick={() => hostileInput.streamIt(replay(hostile.source), { prompt: "(replay)" }, true)}>Replay locally</button>
              <button type="button" data-testid="hostile-to-editor" onClick={() => setText(hostile.source)}>Copy to the editor</button>
              <label title="The page's resolveResource adapter: off, every remote resource is blocked; on, an image whose URL is on this page's own origin is let through unchanged.">
                <input type="checkbox" checked={ownImages} onChange={(e) => setOwnImages(e.target.checked)} /> allow images from the demo's own origin
              </label>
            </div>
            <div className="banner"><b>Expected:</b> {hostile.expect}</div>
            {hostile.needs && hostile.needs !== profile ? <div className="banner">This sample is meant for {hostile.needs}; under {profile} its tags are simply refused.</div> : null}
            <PhaseNote phase={hostileInput.phase} />
            <div data-testid="hostile-pane">
              <Block key={`${hostileId}:${ownImages}`} engine={engine} surfaceId={`hostile-${hostileId}`} label={`Hostile sample "${hostile.title}" (untrusted)`} source={hostileInput.source} stream={hostileInput.stream} options={options} host={offline} openDiagnostics />
            </div>
          </div>
        ) : null}
      </details>
      <div style={{ height: pendingLink ? 80 : 0 }} />

      {pendingLink ? (
        <div className="hostbar" role="dialog" aria-label="Open link">
          <span>
            The block <b>{pendingLink.surfaceId}</b> asks to open ({pendingLink.from === "link" ? "a link was clicked" : "its code called raft.openLink in a click handler"}): <code>{pendingLink.url}</code>
          </span>
          <button type="button" className="plain-button primary" onClick={() => {
            window.open(pendingLink.url, "_blank", "noopener,noreferrer");
            setPendingLink(null);
          }}>Open in a new tab</button>
          <button type="button" className="plain-button" onClick={() => setPendingLink(null)}>Do not open</button>
        </div>
      ) : null}
    </div>
  );
}
