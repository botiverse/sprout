import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import { ConfigProvider } from "@pika-lab/react";
import { RaftUiHostChrome } from "@sprout/catalog-raft-ui";
import { compileSprout } from "@sprout/compiler";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import {
  SPROUT_WORKLOAD_LIMITS,
  extractSemanticView,
  formatDiagnosticsForAgent,
  formatSemanticView,
} from "@sprout/core/ax";
import {
  applySharedOp,
  createInitialSnapshot,
  projectSnapshotForViewer,
  renderPlainTextFallback,
} from "@sprout/protocol";
import type {
  ActorIdentity,
  AnonymityMode,
  SharedOpRequest,
  SharedSnapshot,
  SproutOpRejectCode,
  StaticTreeSnapshot,
} from "@sprout/protocol";
import { SproutSecretVaultProvider, createSproutSecretVault } from "@sprout/react/registry";
import { SproutStaticView } from "@sprout/react/static";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, catalogForDesignSystem } from "./pikaCatalog";
import type { DesignSystemId } from "./pikaCatalog";
import { DEMO_SAMPLES } from "./samples";
import { PIKA_THEME_PRESETS, usePikaAppearance } from "./usePikaAppearance";

const DS_OPTIONS: readonly DesignSystemId[] = ["pika", "raft-ui", "open"];
const VIEWPORT_PRESETS: readonly { id: string; label: string; width: string }[] = [
  { id: "narrow", label: "320px", width: "320px" },
  { id: "mobile", label: "390px", width: "390px" },
  { id: "compact", label: "480px", width: "480px" },
  { id: "chat", label: "720px", width: "720px" },
  { id: "full", label: "100%", width: "100%" },
];

type ActorPresetId = "author" | "member" | "guest" | "agent";
type InspectorTabId = "compiled" | "vnode" | "budgets" | "ax" | "chaos";
type ChaosFaultMode =
  | "none"
  | "transport"
  | "conflict"
  | "stage_locked"
  | "not_writer"
  | "rate_limited";

const ACTOR_PRESETS: Readonly<Record<ActorPresetId, { label: string; actor: ActorIdentity }>> = {
  author: {
    label: "Author",
    actor: { actorId: "u_author", isAuthor: true, isChannelMember: true, isAgent: false },
  },
  member: {
    label: "Member",
    actor: { actorId: "u_member", isAuthor: false, isChannelMember: true, isAgent: false },
  },
  guest: {
    label: "Guest (RO)",
    actor: { actorId: "u_guest", isAuthor: false, isChannelMember: false, isAgent: false },
  },
  agent: {
    label: "Agent",
    actor: { actorId: "u_agent", isAuthor: false, isChannelMember: true, isAgent: true },
  },
};

function rewriteCatalogVersionForDs(src: string, nextVersion: string): string {
  const re = /(export\s+const\s+catalogVersion\s*=\s*)(["'])[^"']*\2/;
  if (re.test(src)) {
    return src.replace(re, `$1"${nextVersion}"`);
  }
  return src;
}

function readInitialHandoff(): { sampleId: string; designSystem: DesignSystemId; source: string } {
  try {
    const raw = sessionStorage.getItem("sprout_devlab_handoff");
    if (raw) {
      sessionStorage.removeItem("sprout_devlab_handoff");
      const parsed = JSON.parse(raw) as {
        source?: string;
        designSystem?: DesignSystemId;
        surfaceId?: string;
      };
      if (typeof parsed.source === "string" && parsed.source.trim()) {
        const ds: DesignSystemId =
          parsed.designSystem === "pika" || parsed.designSystem === "open"
            ? parsed.designSystem
            : "raft-ui";
        return {
          sampleId: parsed.surfaceId ? `chat_${parsed.surfaceId}` : "chat_handoff",
          designSystem: ds,
          source: parsed.source,
        };
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return {
    sampleId: DEMO_SAMPLES[0]!.id,
    designSystem: DEMO_SAMPLES[0]!.designSystem,
    source: DEMO_SAMPLES[0]!.source,
  };
}

function measureBudgetPct(used: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((used / max) * 100));
}

export function DevLab({ chatHref }: { chatHref: string }): ReactNode {
  const initial = useMemo(() => readInitialHandoff(), []);
  const vault = useMemo(() => createSproutSecretVault(), []);
  const { themeName, pikaTheme, themeMode: theme, setThemeName, toggleThemeMode } = usePikaAppearance();
  const [designSystem, setDesignSystem] = useState<DesignSystemId>(initial.designSystem);
  const [viewerRole, setViewerRole] = useState<ActorPresetId>("author");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const [reducedMotion, setReducedMotion] = useState(false);
  const [viewportId, setViewportId] = useState("full");
  const [streamPaceMs, setStreamPaceMs] = useState<24 | 80>(24);
  const [sampleId, setSampleId] = useState(initial.sampleId);
  const [source, setSource] = useState(initial.source);
  const [streamLen, setStreamLen] = useState<number | null>(null);
  const [storedSnapshot, setStoredSnapshot] = useState<SharedSnapshot | null>(null);
  const [labFrame, setLabFrame] = useState<V2SurfaceFrame | null>(null);
  const [staticSnap, setStaticSnap] = useState<StaticTreeSnapshot | null>(null);
  const [labDiagnostics, setLabDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [labEvents, setLabEvents] = useState<string[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const [activeTab, setActiveTab] = useState<InspectorTabId>("compiled");

  // Tab 5: Network & Fault Chaos Simulator
  const [chaosLatencyMs, setChaosLatencyMs] = useState<number>(0);
  const [chaosOnline, setChaosOnline] = useState<boolean>(true);
  const [chaosFault, setChaosFault] = useState<ChaosFaultMode>("none");
  const [sealedPreview, setSealedPreview] = useState<string | null>(null);

  const viewRef = useRef<SproutViewHandle | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chaosTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const prevSchemaSigRef = useRef<string>("");

  const pushLabEvent = useCallback((line: string) => {
    setLabEvents((prev) => [`[${new Date().toLocaleTimeString()}] ${line}`, ...prev].slice(0, 40));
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
      pos += streamPaceMs === 80 ? 14 : 24;
      if (pos >= source.length) {
        stopStream();
      } else {
        setStreamLen(pos);
      }
    }, streamPaceMs);
  }, [source, stopStream, streamPaceMs]);

  useEffect(() => {
    const timers = chaosTimersRef.current;
    return () => {
      stopStream();
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, [stopStream]);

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
    setSealedPreview(null);
  };

  const handleHotSwitchDs = (nextDs: DesignSystemId) => {
    const nextCatalog = catalogForDesignSystem(nextDs);
    setDesignSystem(nextDs);
    setSource((prev) => rewriteCatalogVersionForDs(prev, nextCatalog.version));
  };

  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;
  const activeCatalog = catalogForDesignSystem(designSystem);
  const dsLabel = DESIGN_SYSTEM_META[designSystem].label;
  const actor = ACTOR_PRESETS[viewerRole].actor;

  const extracted = useMemo(() => extractSproutDeclaration(liveSource), [liveSource]);
  const declaration = extracted.ok ? extracted.declaration : null;

  // Preserve `storedSnapshot` across non-schema source edits; only reset if `shared` schema itself changed!
  const schemaSig = useMemo(
    () => (declaration ? JSON.stringify(declaration.shared) : ""),
    [declaration],
  );
  useEffect(() => {
    if (prevSchemaSigRef.current && schemaSig && prevSchemaSigRef.current !== schemaSig) {
      setStoredSnapshot(null);
    }
    prevSchemaSigRef.current = schemaSig;
  }, [schemaSig]);

  const compiledInfo = useMemo(() => {
    try {
      return compileSprout(liveSource);
    } catch (err) {
      return {
        ok: false as const,
        code: null,
        imports: [],
        declaration: { shared: {} },
        diagnostics: [],
        error: { code: "COMPILE_ERROR" as const, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }, [liveSource]);

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [declaration, storedSnapshot, actor]);

  const agentSemanticPreview = useMemo(() => {
    const decl = declaration ?? { shared: {} };
    const base = storedSnapshot ?? createInitialSnapshot(decl.shared);
    const agentView = projectSnapshotForViewer(decl.shared, base, {
      viewerId: "agent",
      isAuthor: true,
      isAgent: true,
    });
    const sem = extractSemanticView(decl, agentView, {
      id: `devlab_${sampleId}`,
      ...(labFrame?.semanticValues ? { semanticValues: labFrame.semanticValues } : {}),
    });
    const fallback = renderPlainTextFallback(decl.shared, agentView, {
      template: decl.fallbackTemplate,
    });
    const axDiag =
      labDiagnostics.length > 0
        ? formatDiagnosticsForAgent(
            { diagnostics: labDiagnostics, frame: labFrame },
            { source: liveSource },
          )
        : "(No diagnostics — clean render)";
    return {
      semanticText: formatSemanticView(sem),
      fallbackText: fallback || "(No declarative shared state fallback)",
      axDiag,
    };
  }, [declaration, storedSnapshot, sampleId, labFrame, labDiagnostics, liveSource]);

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      pushLabEvent(`host.invoke("${action}", ${JSON.stringify(params)})`);
      if (action === "seal_secret") {
        const fieldName =
          params && typeof params === "object" && "field" in params && typeof (params as { field: unknown }).field === "string"
            ? (params as { field: string }).field
            : "api_key";
        const meta = vault.getFieldMeta(fieldName);
        if (!meta.filled) {
          pushLabEvent(`vault: field "${fieldName}" is empty — enter a secret first.`);
          return;
        }
        void (async () => {
          try {
            const pair = await globalThis.crypto.subtle.generateKey(
              { name: "ECDH", namedCurve: "P-256" },
              true,
              ["deriveBits"],
            );
            const pubJwk = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);
            const env = await vault.sealSecret(fieldName, pubJwk);
            vault.clearSecret(fieldName);
            setSealedPreview(JSON.stringify(env, null, 2));
            pushLabEvent(`vault: sealed "${fieldName}" with ECDH-ES+A256GCM (plaintext cleared from DOM)`);
          } catch (err) {
            pushLabEvent(`vault error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
      }
    },
    [pushLabEvent, vault],
  );

  const handleSharedOp = useCallback(
    (wireOp: SharedOpRequest) => {
      if (!declaration) return;
      const runApply = () => {
        if (!chaosOnline) {
          viewRef.current?.failSharedOpTransport(wireOp.opId, "Simulated offline");
          pushLabEvent(`chaos: transport failed (offline) on ${wireOp.state}.${wireOp.op.type}`);
          return;
        }
        if (chaosFault === "transport") {
          setChaosFault("none");
          viewRef.current?.failSharedOpTransport(wireOp.opId, "Injected network timeout");
          pushLabEvent(`chaos: injected transport failure on ${wireOp.state}.${wireOp.op.type}`);
          return;
        }
        if (chaosFault === "conflict") {
          setChaosFault("none");
          const curSt = storedSnapshot?.states[wireOp.state];
          const curSeq = curSt && "seq" in curSt && typeof curSt.seq === "number" ? curSt.seq : 0;
          viewRef.current?.rejectSharedOp(wireOp.opId, "conflict", "Simulated concurrent edit", {
            currentSeq: curSeq + 1,
            currentValue: "Bob's concurrent edit",
            updatedBy: "Bob",
          });
          pushLabEvent(`chaos: injected ifSeq conflict as "Bob" on ${wireOp.state}`);
          return;
        }
        if (chaosFault !== "none") {
          const code: SproutOpRejectCode = chaosFault;
          setChaosFault("none");
          viewRef.current?.rejectSharedOp(wireOp.opId, code, `Injected ${code}`);
          pushLabEvent(`chaos: injected rule rejection [${code}] on ${wireOp.state}`);
          return;
        }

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
      };

      if (chaosLatencyMs > 0) {
        const timer = setTimeout(() => {
          chaosTimersRef.current.delete(timer);
          runApply();
        }, chaosLatencyMs);
        chaosTimersRef.current.add(timer);
      } else {
        runApply();
      }
    },
    [actor, chaosFault, chaosLatencyMs, chaosOnline, declaration, pushLabEvent, storedSnapshot],
  );

  const viewportWidth = VIEWPORT_PRESETS.find((v) => v.id === viewportId)?.width ?? "100%";
  const snapBytes = useMemo(
    () => (staticSnap ? new TextEncoder().encode(JSON.stringify(staticSnap)).length : 0),
    [staticSnap],
  );
  const frameTextChars = useMemo(() => {
    if (!labFrame) return 0;
    return JSON.stringify(labFrame.root).length;
  }, [labFrame]);

  const sproutNode = (
    <SproutSecretVaultProvider vault={vault}>
      <SproutView
        ref={viewRef}
        messageId={`devlab_${sampleId}_${designSystem}`}
        source={liveSource}
        streaming={isStreaming}
        online={chaosOnline}
        catalog={activeCatalog}
        actor={actor}
        anonymityMode={anonymityMode}
        snapshot={viewerSnapshot}
        declaration={declaration}
        hydrateMode="eager"
        renderHostChrome={designSystem === "raft-ui" ? (p) => <RaftUiHostChrome {...p} /> : undefined}
        sourceName="Sprout DevLab"
        onSharedOp={handleSharedOp}
        onHostAction={handleHostAction}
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
    </SproutSecretVaultProvider>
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
    <ConfigProvider theme={pikaTheme} themeMode={theme}>
      <RaftThemeProvider defaultMode={theme}>
        <RaftTooltipProvider delay={400}>
          <div className="app" data-theme={theme}>
          <header className="topbar">
            <div className="brand">
              <a href={chatHref} style={{ color: "inherit", textDecoration: "none", fontSize: 13, fontWeight: 600 }}>
                ← Back to chat
              </a>
              <span>🌱 Sprout V2 Developer Inspector</span>
              <span className="pill">JSX → QuickJS → V2 VNode → React</span>
            </div>
            <div className="controls">
              {DS_OPTIONS.map((ds) => (
                <button
                  key={ds}
                  type="button"
                  className={`btn ${designSystem === ds ? "active" : ""}`}
                  onClick={() => handleHotSwitchDs(ds)}
                >
                  {DESIGN_SYSTEM_META[ds].label}
                </button>
              ))}
              <select
                aria-label="Viewer Actor Role"
                className="btn"
                value={viewerRole}
                onChange={(e) => setViewerRole(e.target.value as ActorPresetId)}
              >
                {Object.entries(ACTOR_PRESETS).map(([id, info]) => (
                  <option key={id} value={id}>
                    Actor: {info.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Anonymity Tier"
                className="btn"
                value={anonymityMode}
                onChange={(e) => setAnonymityMode(e.target.value as AnonymityMode)}
              >
                <option value="hmac_persistent">Tier A: HMAC</option>
                <option value="hmac_until_lock">Tier B: Until Lock</option>
                <option value="one_way">Tier C: One-Way</option>
              </select>
              <select
                aria-label="Pika Theme"
                className="btn"
                value={themeName}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "default" || val === "mono" || val === "glow" || val === "raft") setThemeName(val);
                }}
              >
                {PIKA_THEME_PRESETS.map((p) => (
                  <option key={p.name} value={p.name}>
                    Pika: {p.label}
                  </option>
                ))}
              </select>
              <button type="button" className="btn" onClick={toggleThemeMode}>
                Mode: {theme}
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
                {DEMO_SAMPLES.find((s) => s.id === sampleId)?.description ??
                  "Inspecting custom card source from Chat."}
              </div>
              <textarea
                className="editor"
                aria-label="JSX Source"
                value={source}
                onChange={(e) => {
                  stopStream();
                  setSource(e.target.value);
                }}
                spellCheck={false}
              />
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <button type="button" className="btn active" onClick={startStreamReplay}>
                  {isStreaming ? `Streaming (${streamLen}/${source.length})` : "Replay Streaming"}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setStreamPaceMs((p) => (p === 24 ? 80 : 24))}
                >
                  Pace: {streamPaceMs === 80 ? "Slow (80ms)" : "Fast (24ms)"}
                </button>
                <button
                  type="button"
                  className={`btn ${showSnapshot ? "active" : ""}`}
                  onClick={() => setShowSnapshot((v) => !v)}
                >
                  {showSnapshot ? "Hide Static Snapshot" : "Zero-QuickJS Snapshot"}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setStoredSnapshot(null);
                    pushLabEvent("host: reset shared state snapshot");
                  }}
                >
                  Reset Shared State
                </button>
              </div>
            </section>

            <section className="panel">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>Preview Container Width</strong>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {VIEWPORT_PRESETS.map((vp) => (
                    <button
                      key={vp.id}
                      type="button"
                      className={`btn btn-sm ${viewportId === vp.id ? "active" : ""}`}
                      onClick={() => setViewportId(vp.id)}
                    >
                      {vp.label}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ width: viewportWidth, maxWidth: "100%", transition: "width 140ms ease" }}>
                {designSystem === "pika" ? (
                  <PikaSurfaceHost theme={pikaTheme} themeMode={theme}>
                    {sproutNode}
                  </PikaSurfaceHost>
                ) : (
                  sproutNode
                )}
                {snapshotNode ? (
                  <div style={{ marginTop: 10 }}>
                    {designSystem === "pika" ? (
                      <PikaSurfaceHost theme={pikaTheme} themeMode={theme}>
                        {snapshotNode}
                      </PikaSurfaceHost>
                    ) : (
                      snapshotNode
                    )}
                  </div>
                ) : null}
              </div>

              {sealedPreview ? (
                <div>
                  <strong style={{ fontSize: 12.5 }}>Sealed P-256 JWE Envelope (Host Vault Output)</strong>
                  <pre className="inspector-pre">{sealedPreview}</pre>
                </div>
              ) : null}

              <div className="inspector-tabs" role="tablist" aria-label="Developer Inspector Tabs">
                {(
                  [
                    ["compiled", "1. Compiled & Decl"],
                    ["vnode", `2. VNode & Diag (${labDiagnostics.length})`],
                    ["budgets", "3. Budget Meters"],
                    ["ax", "4. Semantic View (AX)"],
                    ["chaos", "5. Chaos Simulator"],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tabId}
                    className={`btn btn-sm ${activeTab === tabId ? "active" : ""}`}
                    onClick={() => setActiveTab(tabId)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {activeTab === "compiled" ? (
                <div className="inspector-pane">
                  <div style={{ fontSize: 12, color: "var(--app-muted)" }}>
                    Status: <strong>{compiledInfo.ok ? "Strict compile OK" : compiledInfo.error?.code ?? "Error"}</strong>
                    {" · "}Imports: <strong>{compiledInfo.imports?.length ?? 0}</strong>
                    {" · "}Shared states: <strong>{Object.keys(declaration?.shared ?? {}).length}</strong>
                  </div>
                  <strong style={{ fontSize: 12 }}>Extracted SproutDeclaration (zero-QuickJS header AST)</strong>
                  <pre className="inspector-pre">{JSON.stringify(declaration ?? { error: extracted.diagnostics }, null, 2)}</pre>
                  <strong style={{ fontSize: 12 }}>Compiled Sandbox JS</strong>
                  <pre className="inspector-pre">
                    {compiledInfo.ok ? compiledInfo.code : compiledInfo.error?.message ?? "Compile failed"}
                  </pre>
                </div>
              ) : null}

              {activeTab === "vnode" ? (
                <div className="inspector-pane">
                  <strong style={{ fontSize: 12 }}>Host Events ({labEvents.length})</strong>
                  <div className="log-box">
                    {labEvents.length === 0
                      ? "Interact with the card to inspect shared ops, wake rules, host.invoke, and draft callbacks."
                      : labEvents.map((l, i) => (
                          // oxlint-disable-next-line react/no-array-index-key -- Append-only local event log.
                          <div key={i}>{l}</div>
                        ))}
                  </div>
                  {labDiagnostics.length > 0 ? (
                    <>
                      <strong style={{ fontSize: 12 }}>Diagnostics ({labDiagnostics.length})</strong>
                      <ul className="diag-list">
                        {labDiagnostics.map((d, i) => (
                          // oxlint-disable-next-line react/no-array-index-key -- Static diagnostic list for current frame.
                          <li key={i}>
                            <code>{d.code}</code>: {d.message}
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                  <strong style={{ fontSize: 12 }}>Sanitized V2SurfaceFrame Root</strong>
                  <pre className="inspector-pre">
                    {labFrame ? JSON.stringify(labFrame.root, null, 2) : "(No rendered frame yet)"}
                  </pre>
                </div>
              ) : null}

              {activeTab === "budgets" ? (
                <div className="inspector-pane">
                  {(
                    [
                      ["VNode Count", labFrame?.stats.nodes ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodes],
                      ["Max Tree Depth", labFrame?.stats.maxDepth ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodeDepth],
                      ["Source Bytes", new TextEncoder().encode(liveSource).length, SPROUT_WORKLOAD_LIMITS.maxSourceBytes],
                      ["Serialized Frame Chars", frameTextChars, SPROUT_WORKLOAD_LIMITS.maxFrameTextChars],
                      ["Static Snapshot Bytes", snapBytes, SPROUT_WORKLOAD_LIMITS.maxSharedPayloadChars],
                    ] as const
                  ).map(([metric, used, max]) => {
                    const pct = measureBudgetPct(used, max);
                    return (
                      <div key={metric} className="budget-row">
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                          <span>{metric}</span>
                          <span>
                            {used.toLocaleString()} / {max.toLocaleString()} ({pct}%)
                          </span>
                        </div>
                        <div className="budget-track">
                          <div
                            className="budget-fill"
                            style={{
                              width: `${pct}%`,
                              background: pct > 80 ? "#dc2626" : pct > 50 ? "#d97706" : "#2563eb",
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div style={{ fontSize: 12, color: "var(--app-muted)" }}>
                    Frame revision: <strong>{labFrame?.revision ?? 0}</strong> · CPU step cap:{" "}
                    <strong>{SPROUT_WORKLOAD_LIMITS.defaultInterruptTicks} ticks</strong> · Heap cap:{" "}
                    <strong>{Math.round(SPROUT_WORKLOAD_LIMITS.defaultMemoryBytes / (1024 * 1024))} MiB</strong>
                  </div>
                </div>
              ) : null}

              {activeTab === "ax" ? (
                <div className="inspector-pane">
                  <strong style={{ fontSize: 12 }}>Same-Source Semantic View (exact LLM context — ZERO raw JSX)</strong>
                  <pre className="inspector-pre">{agentSemanticPreview.semanticText}</pre>
                  <strong style={{ fontSize: 12 }}>Plain-Text Fallback (notifications / search / legacy clients)</strong>
                  <pre className="inspector-pre">{agentSemanticPreview.fallbackText}</pre>
                  <strong style={{ fontSize: 12 }}>Self-Heal AX Diagnostics Prompt</strong>
                  <pre className="inspector-pre">{agentSemanticPreview.axDiag}</pre>
                </div>
              ) : null}

              {activeTab === "chaos" ? (
                <div className="inspector-pane">
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <label style={{ fontSize: 12.5, fontWeight: 600 }}>
                      Op Latency:
                      <select
                        className="btn btn-sm"
                        style={{ marginLeft: 6 }}
                        value={chaosLatencyMs}
                        onChange={(e) => setChaosLatencyMs(Number(e.target.value))}
                      >
                        <option value={0}>0 ms (Instant)</option>
                        <option value={400}>400 ms (Under 1s threshold)</option>
                        <option value={1500}>1500 ms (Triggers 1s Saving strip)</option>
                        <option value={3000}>3000 ms (Slow network)</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className={`btn btn-sm ${!chaosOnline ? "active" : ""}`}
                      onClick={() => setChaosOnline((v) => !v)}
                    >
                      Network: {chaosOnline ? "Online" : "Offline (5s → RO)"}
                    </button>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600 }}>Next-Op Fault:</span>
                    {(
                      [
                        ["none", "None"],
                        ["transport", "Transport Error (Retry)"],
                        ["conflict", "ifSeq Conflict (Bob)"],
                        ["stage_locked", "stage_locked"],
                        ["not_writer", "not_writer"],
                        ["rate_limited", "rate_limited"],
                      ] as const
                    ).map(([mode, lbl]) => (
                      <button
                        key={mode}
                        type="button"
                        className={`btn btn-sm ${chaosFault === mode ? "active" : ""}`}
                        onClick={() => setChaosFault(mode)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--app-muted)" }}>
                    Use Latency = 1500ms to verify host &gt;1s pending indicator, Offline to test the 5s read-only
                    grace window, or inject a one-shot conflict/transport error on your next shared-state click.
                  </div>
                </div>
              ) : null}
            </section>
          </main>
          </div>
        </RaftTooltipProvider>
      </RaftThemeProvider>
    </ConfigProvider>
  );
}
