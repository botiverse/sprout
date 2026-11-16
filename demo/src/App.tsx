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
import { createSourceStream } from "@genui/renderer-react";
import type { SproutHostAdapters } from "@genui/renderer-react";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import type { SurfaceIdentity } from "@sprout-ui/state-action";
import { parseFences } from "../../demo-server/src/fence";
import type { ServerEvent, TurnEntry } from "../../demo-server/src/wire";
import { DASHBOARD_SOURCE } from "../../test-fixtures/genuiExamples";
import { Block } from "./Block";
import type { BlockOptions } from "./Block";
import { offlineAdapters } from "./hostAdapter";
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

type Phase = { kind: "idle" } | { kind: "streaming" } | { kind: "cancelled" } | { kind: "failed"; message: string };

/** How a source reaches a block: whole (the `source` prop), or through a stream handle. */
function useSourceInput(initial: string) {
  const [stream] = useState(() => createSourceStream());
  const [whole, setWhole] = useState<string | null>(initial);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [prose, setProse] = useState("");
  const cancel = useRef<(() => void) | null>(null);
  const stop = useCallback(() => {
    if (!cancel.current) return;
    cancel.current();
    cancel.current = null;
    // Cancelled is not finished: what is drawn stays an unfinished preview.
    setPhase({ kind: "cancelled" });
  }, []);
  const sendWhole = useCallback((source: string) => {
    cancel.current?.();
    cancel.current = null;
    setPhase({ kind: "idle" });
    setProse("");
    setWhole(source);
  }, []);
  const streamIt = useCallback((model: ModelStream, request: ModelStreamRequest) => {
    cancel.current?.();
    // Another source: a new revision of the same handle; the blocks switch to it.
    stream.reset();
    const revision = stream.revision;
    let offset = 0;
    setWhole(null);
    setProse("");
    setPhase({ kind: "streaming" });
    // A run speaks only for the revision it started: a late event of an older run is dropped.
    const mine = () => stream.revision === revision;
    const run = model.start(request, {
      onChunk: (text) => {
        if (!mine()) return;
        stream.appendSource(text, offset);
        offset += text.length;
      },
      onProse: (text) => mine() && setProse((p) => p + text),
      onDone: (check) => {
        if (!mine()) return;
        // The only way a streamed source is finished: the transport's explicit completion.
        stream.finishSource(check);
        cancel.current = null;
        setPhase({ kind: "idle" });
      },
      onError: (error) => {
        if (!mine()) return;
        cancel.current = null;
        setPhase({ kind: "failed", message: error.message });
      },
    });
    cancel.current = run.cancel;
  }, [stream]);
  useEffect(() => () => cancel.current?.(), []);
  return { stream: whole === null ? stream : undefined, source: whole ?? undefined, phase, prose, sendWhole, streamIt, stop };
}

function PhaseNote({ phase }: { phase: Phase }) {
  if (phase.kind === "streaming") return <div className="banner">Generating: the block is a preview. It is not finished and does not save or send anything yet.</div>;
  if (phase.kind === "cancelled") return <div className="banner">Cancelled. What is drawn is an unfinished preview, not the final interface: it will not be finished. Stream or send a source again.</div>;
  if (phase.kind === "failed") return <div className="banner">The stream failed: {phase.message}. What is drawn is an unfinished preview, not the final interface.</div>;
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

  const options = useMemo<BlockOptions>(() => ({ profile, cells, coalesce }), [profile, cells, coalesce]);
  const main = useSourceInput(SAMPLES[0]!.source);
  const hostile = HOSTILE_SAMPLES.find((s) => s.id === hostileId)!;
  const hostileInput = useSourceInput(hostile.source);

  // ---- demo-server ------------------------------------------------------------------------
  const [connection] = useState(() => new ServerConnection());
  const [link, setLink] = useState<{ status: ConnectionStatus; detail?: string }>({ status: connection.token ? "connecting" : "no-token" });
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
    // The host shows the real target; nothing has navigated.
    openLink: (url, info) => setPendingLink({ url, surfaceId: info.surfaceId, from: info.from }),
  }), []);
  // Without a server nothing external exists: a write or an action is refused, not faked.
  const offline = useMemo<SproutHostAdapters>(() => ({ ...base, ...offlineAdapters(logState) }), [base, logState]);
  const paneServer = useCallback((name: string) => (connection.token ? { connection, identity: EDITOR_SURFACE, viewerId: `${name}-${TAB}`, latency: () => latencyRef.current, log: logState } : undefined), [connection, logState]);
  const serverA = useMemo(() => paneServer("pane-a"), [paneServer]);
  const serverB = useMemo(() => paneServer("pane-b"), [paneServer]);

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

  if (error) return <div className="demo"><div className="panel">The engine could not start: {error}</div></div>;
  if (!engine) return <div className="demo"><div className="panel">Starting the engine (QuickJS, WebAssembly)...</div></div>;

  const serverLine =
    link.status === "no-token"
      ? "No server: this page was opened without the #token=... the demo server prints at start. Shared state, actions and the model stream are unavailable; nothing is saved."
      : link.status === "live"
        ? `Connected to the demo server${health ? ` (provider ${health.provider}${health.model ? `, model ${health.model}` : ""})` : ""}.`
        : link.status === "connecting"
          ? "Connecting to the demo server..."
          : `The demo server is not reachable: ${link.detail ?? ""}. Writes that are out stay unconfirmed and are repeated; nothing new is saved.`;

  return (
    <div className="demo">
      <div className="panel editor">
        <h1>Sprout demo</h1>
        <div className="muted">
          Engine: {engine.engine}, one QuickJS runtime per surface: {String(engine.isolated)}, prepare {engine.prepareMs} ms.
        </div>
        <div className="banner">{serverLine}</div>

        <h2>1. Source</h2>
        <div className="controls">
          <label>
            sample
            <select value={sampleId} onChange={(e) => pick(e.target.value)}>
              {SAMPLES.map((s) => (
                <option key={s.id} value={s.id}>{s.title}</option>
              ))}
            </select>
          </label>
        </div>
        {sample?.note ? <div className="muted">{sample.note}</div> : null}
        {sample?.needs && sample.needs !== profile ? <div className="banner">This sample needs profile {sample.needs}; the page is on {profile}.</div> : null}
        <textarea value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} aria-label="source" />
        <div className="controls">
          <label style={{ flex: 1 }}>
            ask the agent
            <input style={{ flex: 1, minWidth: 0, font: "inherit" }} value={prompt} maxLength={4000} onChange={(e) => setPrompt(e.target.value)} aria-label="prompt" />
          </label>
        </div>
        <div className="controls">
          <button type="button" className="primary" disabled={link.status !== "live"} title="POST /api/generate: the agent's answer, streamed; the block's source is cut out of it as it arrives. The source above is sent along as context (the scripted provider replays it unless the prompt names a to-do list or a counter)." onClick={() => main.streamIt(fromServer, { prompt, surface: { identity: EDITOR_SURFACE, currentSource: text } })}>Stream it (server)</button>
          <button type="button" onClick={() => main.sendWhole(text)}>Send whole</button>
          <button type="button" disabled={main.phase.kind !== "streaming"} onClick={main.stop}>Stop (cancels; leaves it unfinished)</button>
          <span className="muted">{main.phase.kind === "streaming" ? "streaming..." : `${text.length} characters`}</span>
        </div>
        <div className="controls">
          <button type="button" title="No server, no model: the text above cut into chunks on a timer in this page." onClick={() => main.streamIt(replay(text), { prompt: "(replay)" })}>Replay locally (offline)</button>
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
        </div>

        <h2>5. Toggles (a change makes new surfaces)</h2>
        <div className="controls">
          <label>
            profile
            <select value={profile} onChange={(e) => setProfile(e.target.value as Profile)}>
              <option value="portable/1">portable/1</option>
              <option value="web-open/1">web-open/1</option>
            </select>
          </label>
          <label><input type="checkbox" checked={cells} onChange={(e) => setCells(e.target.checked)} /> cells</label>
          <label><input type="checkbox" checked={coalesce} onChange={(e) => setCoalesce(e.target.checked)} /> coalescePerFrame</label>
          <label title="In this build the session turns tree references on together with cells, and only while a source streams."><input type="checkbox" checked={cells} disabled readOnly /> references (off by default; they follow "cells")</label>
        </div>
        <div className="controls">
          <label><input type="checkbox" checked={viewer} onChange={(e) => setViewer(e.target.checked)} /> second viewer pane</label>
          <label>
            delay before a write is sent
            <select value={latency} onChange={(e) => setLatency(Number(e.target.value))}>
              <option value={0}>0 ms</option>
              <option value={400}>400 ms (click in both panes to see a conflict)</option>
              <option value={1500}>1500 ms</option>
            </select>
          </label>
        </div>

        <h2>4. Shared state and actions (demo server)</h2>
        <div className="log">
          {stateLog.length === 0 ? <span className="muted">no writes yet</span> : null}
          {stateLog.map((entry, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
            <div key={index}>{entry.client}: {entry.what}</div>
          ))}
        </div>
        <h2>The agent's turns</h2>
        <div className="log" style={{ maxHeight: 260 }}>
          {turns.length === 0 ? <span className="muted">none yet. An action from the block (a button that calls raft.reply) wakes the agent.</span> : null}
          {turns.map((turn) => (
            <div key={turn.turnId} style={{ marginBottom: 6 }}>
              <div>
                <b>{turn.turnId}</b> · {turn.cause.kind === "action" ? `woken by action "${turn.cause.action}" from ${turn.cause.surfaceId} (${turn.cause.actorId})` : "generate"} · {turn.status}{turn.error ? `: ${turn.error}` : ""}
              </div>
              {turn.tools.map((line, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- An append-only list.
                <div key={index} className="muted">tool: {line}</div>
              ))}
              {/* The agent's words are text, never markup. */}
              <div style={{ whiteSpace: "pre-wrap" }}>{parseFences(turn.text).prose.trim()}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="message">
        <p>
          This column is a message: ordinary paragraphs with generated blocks between them. Each block is drawn by the host inside a frame the host draws; the label on top of each frame is the host's, and nothing inside can cover or restyle it.
        </p>
        {main.prose.trim() ? <p style={{ whiteSpace: "pre-wrap" }}>{main.prose.trim()}</p> : null}
        <p>
          <b>Block 1</b> is the source on the left. Pane A and the viewer pane are two surfaces with the same surface id reading the same source; each has its own QuickJS runtime and its own local state. Their shared state is on the demo server: each pane is a separate viewer of it, a write is accepted only on the revision it was made on, and a reload or a server restart keeps it.
        </p>
        {connection.token ? null : <div className="banner">No server connection: shared state and actions are unavailable in this page. Nothing is saved, and nothing pretends to be.</div>}
        <PhaseNote phase={main.phase} />
        <div className="panes">
          <div>
            <div className="pane-title">Pane A</div>
            <Block key={`a:${paneKey}`} engine={engine} surfaceId={EDITOR_SURFACE.surfaceId} label="Generated by: the editor (pane A)" source={main.source} stream={main.stream} options={options} host={serverA ? base : offline} server={serverA} />
          </div>
          {viewer ? (
            <div>
              <div className="pane-title">Pane B: a second viewer of the same surface id</div>
              <Block key={`b:${paneKey}`} engine={engine} surfaceId={EDITOR_SURFACE.surfaceId} label="Generated by: the editor (pane B, viewer)" source={main.source} stream={main.stream} options={options} host={serverB ? base : offline} server={serverB} />
            </div>
          ) : null}
        </div>

        <p>
          A paragraph between two blocks. Selecting text, scrolling and typing here are not affected by what the blocks do: every session call is synchronous and bounded (50 ms per guest call at most; the readouts under each block show what the calls actually took on this machine).
        </p>
        <p>
          <b>Block 2</b> is a fixture sent whole (the dashboard of the prototype's corpus), always present, so that a failing neighbour can be seen not to affect it. It has no server connection: a shared write or an action from it is refused.
        </p>
        <Block engine={engine} surfaceId="dashboard" label="Generated by: fixture (dashboard), sent whole" source={DASHBOARD_SOURCE} options={options} host={offline} />

        <p>
          <b>Block 3</b> runs a hostile sample. Pick one; what should happen is written next to it, and the diagnostics the surface reported are listed under the block.
        </p>
        <div className="panel">
          <div className="hostile-list">
            {HOSTILE_SAMPLES.map((s) => (
              <button key={s.id} type="button" className="plain-button" aria-pressed={s.id === hostileId} onClick={() => {
                setHostileId(s.id);
                hostileInput.sendWhole(s.source);
              }}>
                {s.title}{s.needs ? ` (meant for ${s.needs})` : ""}
              </button>
            ))}
          </div>
          <div className="controls">
            <button type="button" onClick={() => hostileInput.sendWhole(hostile.source)}>Send whole</button>
            <button type="button" onClick={() => hostileInput.streamIt(replay(hostile.source), { prompt: "(replay)" })}>Replay locally</button>
            <button type="button" onClick={() => setText(hostile.source)}>Copy to the editor</button>
          </div>
          <div className="controls">
            <label title="The page's resolveResource adapter: off, every remote resource is blocked; on, an image whose URL is on this page's own origin is let through unchanged.">
              <input type="checkbox" checked={ownImages} onChange={(e) => setOwnImages(e.target.checked)} /> allow images from the demo's own origin
            </label>
          </div>
          <div className="banner"><b>Expected:</b> {hostile.expect}</div>
          {hostile.needs && hostile.needs !== profile ? <div className="banner">This sample is meant for {hostile.needs}; under {profile} its tags are simply refused.</div> : null}
          <PhaseNote phase={hostileInput.phase} />
          <Block key={`${hostileId}:${ownImages}`} engine={engine} surfaceId={`hostile-${hostileId}`} label={`Generated by: hostile sample "${hostile.title}" (untrusted)`} source={hostileInput.source} stream={hostileInput.stream} options={options} host={offline} openDiagnostics />
        </div>
        <p>
          The last paragraph of the message. If you can read it, select it and the buttons on the left still answer, the hostile block above did not take the page with it.
        </p>
        <div style={{ height: pendingLink ? 80 : 0 }} />
      </div>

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
