import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import {
  applySharedOp,
  createInitialSnapshot,
  projectSnapshotForViewer,
} from "@sprout/protocol";
import type { ActorIdentity, SharedOpRequest, SharedSnapshot, StaticTreeSnapshot } from "@sprout/protocol";
import { SproutStaticView } from "@sprout/react/static";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, catalogForDesignSystem } from "./pikaCatalog";
import type { DesignSystemId } from "./pikaCatalog";
import { DEMO_SAMPLES } from "./samples";

const DS_OPTIONS: readonly DesignSystemId[] = ["raft-ui", "pika", "open"];

const AUTHOR_ACTOR: ActorIdentity = {
  actorId: "u_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

const MEMBER_ACTOR: ActorIdentity = {
  actorId: "u_member",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

export function DevLab({ chatHref }: { chatHref: string }): ReactNode {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [designSystem, setDesignSystem] = useState<DesignSystemId>(DEMO_SAMPLES[0]!.designSystem);
  const [viewerRole, setViewerRole] = useState<"author" | "member">("author");
  const [reducedMotion, setReducedMotion] = useState(false);
  const [sampleId, setSampleId] = useState(DEMO_SAMPLES[0]!.id);
  const [source, setSource] = useState(DEMO_SAMPLES[0]!.source);
  const [streamLen, setStreamLen] = useState<number | null>(null);
  const [storedSnapshot, setStoredSnapshot] = useState<SharedSnapshot | null>(null);
  const [labFrame, setLabFrame] = useState<V2SurfaceFrame | null>(null);
  const [staticSnap, setStaticSnap] = useState<StaticTreeSnapshot | null>(null);
  const [labDiagnostics, setLabDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [labEvents, setLabEvents] = useState<string[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const viewRef = useRef<SproutViewHandle | null>(null);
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
    setStoredSnapshot(null);
    setStaticSnap(null);
    setLabDiagnostics([]);
    setLabEvents([]);
  };

  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;
  const activeCatalog = catalogForDesignSystem(designSystem);
  const dsLabel = DESIGN_SYSTEM_META[designSystem].label;
  const actor = viewerRole === "author" ? AUTHOR_ACTOR : MEMBER_ACTOR;

  const extracted = useMemo(() => extractSproutDeclaration(liveSource), [liveSource]);
  const declaration = extracted.ok ? extracted.declaration : null;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [declaration, storedSnapshot, actor]);

  const handleSharedOp = useCallback(
    (wireOp: SharedOpRequest) => {
      if (!declaration) return;
      const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
      const res = applySharedOp(declaration.shared, base, wireOp, {
        actorId: actor.actorId,
        isAuthor: actor.isAuthor,
        isChannelMember: actor.isChannelMember,
        isAgent: actor.isAgent,
        timestamp: Date.now(),
        wakeRules: declaration.wake,
      });
      if (!res.ok) {
        viewRef.current?.rejectSharedOp(wireOp.opId, res.code, res.message, res.conflict);
        pushLabEvent(`op rejected [${res.code}]: ${res.message}`);
        return;
      }
      setStoredSnapshot(res.snapshot);
      const nextViewer = projectSnapshotForViewer(declaration.shared, res.snapshot, {
        viewerId: actor.actorId,
        isAuthor: actor.isAuthor,
        isAgent: actor.isAgent,
      });
      viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
      pushLabEvent(
        `sharedOp ${wireOp.state}.${wireOp.op.type} (seq ${res.snapshot.seq})${res.triggeredWakes.length > 0 ? " [wake triggered]" : ""}`,
      );
    },
    [actor, declaration, pushLabEvent, storedSnapshot],
  );

  const sproutNode = (
    <SproutView
      ref={viewRef}
      messageId={`devlab_${sampleId}_${designSystem}`}
      source={liveSource}
      streaming={isStreaming}
      catalog={activeCatalog}
      actor={actor}
      snapshot={viewerSnapshot}
      declaration={declaration}
      hydrateMode="eager"
      onSharedOp={handleSharedOp}
      onDraft={(text) => pushLabEvent(`host.chat.draft("${text}")`)}
      onOpenLink={(url) => pushLabEvent(`host.openLink("${url}")`)}
      reducedMotion={reducedMotion}
      theme={theme}
      label={`Live V2 Surface · ${dsLabel} (${labFrame ? `${labFrame.stats.nodes} nodes, rev ${labFrame.revision}` : "loading"})`}
      onFrame={setLabFrame}
      onStaticSnapshot={setStaticSnap}
      onDiagnostics={setLabDiagnostics}
      onLog={(lvl, msg) => pushLabEvent(`console.${lvl}: ${msg}`)}
    />
  );

  const snapshotNode =
    showSnapshot && (staticSnap || labFrame) ? (
      <SproutStaticView
        snapshot={staticSnap}
        frame={staticSnap ? null : labFrame}
        catalog={activeCatalog}
        readOnly
        theme={theme}
        reducedMotion={reducedMotion}
        label={`Zero-QuickJS Static Snapshot · ${dsLabel} (@sprout/react/static)`}
      />
    ) : null;

  return (
    <div className="app" data-theme={theme}>
      <header className="topbar">
        <div className="brand">
          <a href={chatHref} style={{ color: "inherit", textDecoration: "none", fontSize: 13, fontWeight: 600 }}>
            ← Back to chat
          </a>
          <span>🌱 Sprout V2 Developer Tools</span>
          <span className="pill">JSX → QuickJS → V2 VNode → React</span>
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
          <button
            type="button"
            className="btn"
            onClick={() => setViewerRole((r) => (r === "author" ? "member" : "author"))}
          >
            Viewer: {viewerRole}
          </button>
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
            onChange={(e) => {
              stopStream();
              setSource(e.target.value);
              setStoredSnapshot(null);
            }}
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
          {designSystem === "pika" ? <PikaSurfaceHost themeMode={theme}>{sproutNode}</PikaSurfaceHost> : sproutNode}
          {snapshotNode ? (
            designSystem === "pika" ? <PikaSurfaceHost themeMode={theme}>{snapshotNode}</PikaSurfaceHost> : snapshotNode
          ) : null}

          <div>
            <strong style={{ fontSize: 12.5 }}>Host Events</strong>
            <div className="log-box">
              {labEvents.length === 0
                ? "Interact with the card to see V2 shared ops, wake rules, and host.chat.draft callbacks."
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
