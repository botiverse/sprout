import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RAFT_UI_COMPONENTS } from "@sprout/catalog-raft-ui";
import { Sprout, SproutTree } from "@sprout/react";
import type { Diagnostic, JsonValue, SurfaceFrame } from "@sprout/react";
import { DESIGN_SYSTEM_META, PIKA_COMPONENTS, PikaSurfaceHost } from "./pikaCatalog";
import type { DesignSystemId } from "./pikaCatalog";
import { DEMO_SAMPLES } from "./samples";

const DS_OPTIONS: readonly DesignSystemId[] = ["raft-ui", "pika", "open"];

export function DevLab({ chatHref }: { chatHref: string }): ReactNode {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [designSystem, setDesignSystem] = useState<DesignSystemId>(DEMO_SAMPLES[0]!.designSystem);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [sampleId, setSampleId] = useState(DEMO_SAMPLES[0]!.id);
  const [source, setSource] = useState(DEMO_SAMPLES[0]!.source);
  const [streamLen, setStreamLen] = useState<number | null>(null);
  const [labSharedState, setLabSharedState] = useState<Record<string, JsonValue>>({});
  const [labFrame, setLabFrame] = useState<SurfaceFrame | null>(null);
  const [labDiagnostics, setLabDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [labEvents, setLabEvents] = useState<string[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const streamTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const pushLabEvent = useCallback((line: string) => {
    setLabEvents((prev) => [`[${new Date().toLocaleTimeString()}] ${line}`, ...prev].slice(0, 20));
  }, []);

  const stopStream = useCallback(() => {
    if (streamTimerRef.current !== null) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    setStreamLen(null);
  }, []);

  const startStreamReplay = useCallback(() => {
    stopStream();
    let pos = 12;
    setStreamLen(pos);
    streamTimerRef.current = setInterval(() => {
      pos += 20;
      if (pos >= source.length) {
        stopStream();
      } else {
        setStreamLen(pos);
      }
    }, 24);
  }, [source, stopStream]);

  useEffect(() => stopStream, [stopStream]);

  const selectSample = (id: string) => {
    stopStream();
    const found = DEMO_SAMPLES.find((s) => s.id === id);
    if (!found) return;
    setSampleId(id);
    setDesignSystem(found.designSystem);
    setSource(found.source);
    setLabSharedState({});
    setLabDiagnostics([]);
    setLabEvents([]);
  };

  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;
  const activeComponents = designSystem === "pika" ? PIKA_COMPONENTS : designSystem === "open" ? undefined : RAFT_UI_COMPONENTS;
  const dsLabel = DESIGN_SYSTEM_META[designSystem].label;

  const sproutNode = (
    <Sprout
      source={liveSource}
      streaming={isStreaming}
      components={activeComponents}
      sharedState={labSharedState}
      onSharedStateChange={(next) => {
        setLabSharedState(next);
        pushLabEvent(`sharedState -> ${JSON.stringify(next)}`);
      }}
      onDraft={(text) => pushLabEvent(`host.chat.draft("${text}")`)}
      onSend={(payload) => pushLabEvent(`host.chat.send(${JSON.stringify(payload)})`)}
      onOpenLink={(url) => pushLabEvent(`host.openLink("${url}")`)}
      reducedMotion={reducedMotion}
      theme={theme}
      label={`Live Surface · ${dsLabel} (${labFrame ? `${labFrame.stats.nodes} nodes, rev ${labFrame.revision}` : "loading"})`}
      onFrame={setLabFrame}
      onDiagnostics={setLabDiagnostics}
      onLog={(lvl, msg) => pushLabEvent(`console.${lvl}: ${msg}`)}
    />
  );

  const snapshotNode = showSnapshot && labFrame ? (
    <SproutTree
      frame={labFrame}
      components={activeComponents}
      readOnly
      theme={theme}
      reducedMotion={reducedMotion}
      label={`Zero-QuickJS Static Snapshot · ${dsLabel} (@sprout/react/tree)`}
    />
  ) : null;

  return (
    <div className="app" data-theme={theme}>
      <header className="topbar">
        <div className="brand">
          <a href={chatHref} style={{ color: "inherit", textDecoration: "none", fontSize: 13, fontWeight: 600 }}>
            ← Back to chat
          </a>
          <span>🌱 Sprout Developer Tools</span>
          <span className="pill">JSX → QuickJS → JSON → React</span>
        </div>
        <div className="controls">
          {DS_OPTIONS.map((ds) => (
            <button
              key={ds}
              type="button"
              className={`btn ${designSystem === ds ? "active" : ""}`}
              onClick={() => setDesignSystem(ds)}
            >
              {DESIGN_SYSTEM_META[ds].label}
            </button>
          ))}
          <button type="button" className="btn" onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}>
            Theme: {theme}
          </button>
          <button type="button" className={`btn ${reducedMotion ? "active" : ""}`} onClick={() => setReducedMotion((v) => !v)}>
            {reducedMotion ? "Reduced Motion: ON" : "Reduced Motion: OFF"}
          </button>
        </div>
      </header>

      <main className="lab-grid">
        <section className="panel">
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {DEMO_SAMPLES.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`btn ${sampleId === s.id ? "active" : ""}`}
                onClick={() => selectSample(s.id)}
              >
                {s.title}
              </button>
            ))}
          </div>
          <div style={{ fontSize: 13, color: "var(--app-muted)" }}>
            {DEMO_SAMPLES.find((s) => s.id === sampleId)?.description}
          </div>
          <textarea
            className="editor"
            aria-label="JSX Source"
            value={source}
            onChange={(e) => { stopStream(); setSource(e.target.value); }}
            spellCheck={false}
          />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn active" onClick={startStreamReplay}>
              {isStreaming ? `Streaming (${streamLen}/${source.length})` : "Replay Streaming"}
            </button>
            <button type="button" className={`btn ${showSnapshot ? "active" : ""}`} onClick={() => setShowSnapshot((v) => !v)}>
              {showSnapshot ? "Hide Zero-QuickJS Snapshot" : "Show Zero-QuickJS Snapshot"}
            </button>
          </div>
        </section>

        <section className="panel">
          {designSystem === "pika" ? <PikaSurfaceHost>{sproutNode}</PikaSurfaceHost> : sproutNode}
          {snapshotNode ? (designSystem === "pika" ? <PikaSurfaceHost>{snapshotNode}</PikaSurfaceHost> : snapshotNode) : null}

          <div>
            <strong style={{ fontSize: 12.5 }}>Host Events</strong>
            <div className="log-box">
              {labEvents.length === 0
                ? "Interact with the card to see host.chat / sharedState callbacks."
                : labEvents.map((l, i) => (
                    // oxlint-disable-next-line react/no-array-index-key -- Append-only local event log.
                    <div key={i}>{l}</div>
                  ))}
            </div>
          </div>

          {labDiagnostics.length > 0 ? (
            <div>
              <strong style={{ fontSize: 12.5 }}>Diagnostics ({labDiagnostics.length})</strong>
              <ul className="diag-list">
                {labDiagnostics.map((d, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- Static diagnostic list for current frame.
                  <li key={i}><code>{d.code}</code>: {d.message}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
