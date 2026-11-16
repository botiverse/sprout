/**
 * The playable page. It uses only the extracted packages: @genui/session (prepare),
 * @genui/renderer-react (SproutSurface, the stream handle), @genui/catalog-raft-ui (the
 * catalog and its implementations) and this repository's fixtures. Nothing of the
 * prototype's web app is imported.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import wasmUrl from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import type { Profile } from "@genui/protocol";
import { createSourceStream } from "@genui/renderer-react";
import type { SproutHostAdapters } from "@genui/renderer-react";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { DASHBOARD_SOURCE } from "../../test-fixtures/genuiExamples";
import { Block } from "./Block";
import type { BlockOptions } from "./Block";
import { createMemoryStateServer } from "./memoryState";
import type { StateLogEntry } from "./memoryState";
import { ReplayModelStream } from "./modelStream";
import type { ModelStream } from "./modelStream";
import { HOSTILE_SAMPLES, SAMPLES } from "./samples";

const CHUNK_SIZES = [16, 64, 256] as const;
const SPEEDS = [
  { label: "fast (5 ms / chunk)", ms: 5 },
  { label: "medium (30 ms / chunk)", ms: 30 },
  { label: "slow (150 ms / chunk)", ms: 150 },
  { label: "very slow (600 ms / chunk)", ms: 600 },
] as const;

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

/** How a source reaches a block: whole (the `source` prop), or through a stream handle. */
function useSourceInput(initial: string) {
  const [stream] = useState(() => createSourceStream());
  const [whole, setWhole] = useState<string | null>(initial);
  const [running, setRunning] = useState(false);
  const cancel = useRef<(() => void) | null>(null);
  const stop = useCallback(() => {
    cancel.current?.();
    cancel.current = null;
    setRunning(false);
  }, []);
  const sendWhole = useCallback((source: string) => {
    stop();
    setWhole(source);
  }, [stop]);
  const streamIt = useCallback((model: ModelStream) => {
    stop();
    // Another source: a new revision of the same handle; the blocks switch to it.
    stream.reset();
    setWhole(null);
    setRunning(true);
    const run = model.start({ prompt: "(replay)" }, {
      onChunk: (text) => stream.appendSource(text),
      onDone: () => {
        stream.finishSource();
        cancel.current = null;
        setRunning(false);
      },
      onError: () => setRunning(false),
    });
    cancel.current = run.cancel;
  }, [stop, stream]);
  useEffect(() => stop, [stop]);
  return { stream: whole === null ? stream : undefined, source: whole ?? undefined, running, sendWhole, streamIt, stop };
}

export function App() {
  const { engine, error } = useEngine();
  const [sampleId, setSampleId] = useState(SAMPLES[0]!.id);
  const [text, setText] = useState(SAMPLES[0]!.source);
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
  const [actions, setActions] = useState<string[]>([]);
  const [stateLog, setStateLog] = useState<StateLogEntry[]>([]);

  const options = useMemo<BlockOptions>(() => ({ profile, cells, coalesce }), [profile, cells, coalesce]);
  const main = useSourceInput(SAMPLES[0]!.source);
  const hostile = HOSTILE_SAMPLES.find((s) => s.id === hostileId)!;
  const hostileInput = useSourceInput(hostile.source);

  // The in-memory state "server" (memoryState.ts) and each pane's adapters.
  const latencyRef = useRef(latency);
  latencyRef.current = latency;
  const [server] = useState(() => createMemoryStateServer(() => latencyRef.current));
  useEffect(() => server.onLog((entry) => setStateLog((log) => [...log.slice(-40), entry])), [server]);
  const adaptersFor = useCallback((client: string, withState: boolean): SproutHostAdapters => ({
    ...(withState ? server.adapters(client) : {}),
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
    // No agent here: the action is logged and answered at once.
    emitAction: (effect, reply) => {
      setActions((list) => [...list.slice(-20), `${effect.surfaceId} · ${effect.action} · state revision ${effect.expectedStateRevision} · ${JSON.stringify(effect.payload)} · request ${effect.requestId}`]);
      reply({ requestId: effect.requestId, status: "delivered (demo: logged only)" });
    },
  }), [server]);
  const hostA = useMemo(() => adaptersFor("pane A", true), [adaptersFor]);
  const hostB = useMemo(() => adaptersFor("pane B (viewer)", true), [adaptersFor]);
  const hostLocal = useMemo(() => adaptersFor("local", false), [adaptersFor]);

  const pick = (id: string) => {
    const sample = SAMPLES.find((s) => s.id === id)!;
    setSampleId(id);
    setText(sample.source);
  };
  const sample = SAMPLES.find((s) => s.id === sampleId);
  const replay = (source: string): ModelStream => new ReplayModelStream(source, { chunkSize, intervalMs: speed });

  if (error) return <div className="demo"><div className="panel">The engine could not start: {error}</div></div>;
  if (!engine) return <div className="demo"><div className="panel">Starting the engine (QuickJS, WebAssembly)...</div></div>;

  return (
    <div className="demo">
      <div className="panel editor">
        <h1>Sprout demo</h1>
        <div className="muted">
          Built on the extracted packages only. Engine: {engine.engine}, one QuickJS runtime per surface: {String(engine.isolated)}, prepare {engine.prepareMs} ms. No model API is called: "stream it" replays the text below in chunks.
        </div>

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
        <div className="controls">
          <button type="button" className="primary" onClick={() => main.streamIt(replay(text))}>Stream it</button>
          <button type="button" onClick={() => main.sendWhole(text)}>Send whole</button>
          <button type="button" disabled={!main.running} onClick={main.stop}>Stop (leaves it unfinished)</button>
          <span className="muted">{main.running ? "streaming..." : `${text.length} characters`}</span>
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
            state latency
            <select value={latency} onChange={(e) => setLatency(Number(e.target.value))}>
              <option value={0}>0 ms</option>
              <option value={400}>400 ms (click in both panes to see a conflict)</option>
              <option value={1500}>1500 ms</option>
            </select>
          </label>
        </div>

        <h2>4. Shared state: in-memory demo, not a real server</h2>
        <div className="controls">
          <button type="button" onClick={() => server.patch("editor-block", "note", `patched by a simulated agent at ${new Date().toLocaleTimeString()}`)}>Patch "note" as an agent would</button>
          <button type="button" onClick={() => server.reset("editor-block")}>Delete the record</button>
        </div>
        <div className="log">
          {stateLog.length === 0 ? <span className="muted">no writes yet</span> : null}
          {stateLog.map((entry, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
            <div key={index}>{entry.client}: {entry.what}</div>
          ))}
        </div>
        <h2>Actions the blocks emitted (no agent is woken here)</h2>
        <div className="log">
          {actions.length === 0 ? <span className="muted">none</span> : null}
          {actions.map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
            <div key={index}>{line}</div>
          ))}
        </div>
      </div>

      <div className="message">
        <p>
          This column is a message: ordinary paragraphs with generated blocks between them. Each block is drawn by the host inside a frame the host draws; the label on top of each frame is the host's, and nothing inside can cover or restyle it.
        </p>
        <p>
          <b>Block 1</b> is the source on the left. Pane A and the viewer pane are two surfaces with the same surface id reading the same source; each has its own QuickJS runtime and its own local state, and they share the shared state through the in-memory store.
        </p>
        <div className="banner">In-memory demo, not a real server: the shared state lives in this page and is gone on reload. No identity, no permissions, no persistence.</div>
        <div className="panes">
          <div>
            <div className="pane-title">Pane A</div>
            <Block engine={engine} surfaceId="editor-block" label="Generated by: the editor (pane A)" source={main.source} stream={main.stream} options={options} host={hostA} />
          </div>
          {viewer ? (
            <div>
              <div className="pane-title">Pane B: a second viewer of the same surface id</div>
              <Block engine={engine} surfaceId="editor-block" label="Generated by: the editor (pane B, viewer)" source={main.source} stream={main.stream} options={options} host={hostB} />
            </div>
          ) : null}
        </div>

        <p>
          A paragraph between two blocks. Selecting text, scrolling and typing here are not affected by what the blocks do: every session call is synchronous and bounded (50 ms per guest call at most; the readouts under each block show what the calls actually took on this machine).
        </p>
        <p>
          <b>Block 2</b> is a fixture sent whole (the dashboard of the prototype's corpus), always present, so that a failing neighbour can be seen not to affect it.
        </p>
        <Block engine={engine} surfaceId="dashboard" label="Generated by: fixture (dashboard), sent whole" source={DASHBOARD_SOURCE} options={options} host={hostLocal} />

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
            <button type="button" onClick={() => hostileInput.streamIt(replay(hostile.source))}>Stream it</button>
            <button type="button" onClick={() => setText(hostile.source)}>Copy to the editor</button>
          </div>
          <div className="controls">
            <label title="The page's resolveResource adapter: off, every remote resource is blocked; on, an image whose URL is on this page's own origin is let through unchanged.">
              <input type="checkbox" checked={ownImages} onChange={(e) => setOwnImages(e.target.checked)} /> allow images from the demo's own origin
            </label>
          </div>
          <div className="banner"><b>Expected:</b> {hostile.expect}</div>
          {hostile.needs && hostile.needs !== profile ? <div className="banner">This sample is meant for {hostile.needs}; under {profile} its tags are simply refused.</div> : null}
          <Block key={`${hostileId}:${ownImages}`} engine={engine} surfaceId={`hostile-${hostileId}`} label={`Generated by: hostile sample "${hostile.title}" (untrusted)`} source={hostileInput.source} stream={hostileInput.stream} options={options} host={hostLocal} openDiagnostics />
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
