import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import {
  Banner,
  Button,
  Code,
  LinearProgress,
  ScrollArea,
  ScrollAreaTextarea,
  SegmentedControl,
  Select,
  Split,
  SplitHandle,
  SplitPanel,
  Switch,
  Tab,
  TabPanel,
  Tabs,
  TabsList,
  Tag,
  Tooltip,
  toast,
} from "@pika-lab/react";
import type {
  PikaTheme,
  SegmentedControlOption,
  SelectMixedOption,
  SelectOption,
  ThemeMode,
} from "@pika-lab/react";
import { StreamCompiler, compileSprout } from "@sprout/compiler";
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
import {
  CollapseIcon,
  ExpandIcon,
  EyeIcon,
  InspectorIcon,
  PlayIcon,
  ResetIcon,
  StopIcon,
  WifiIcon,
  WifiOffIcon,
} from "../chat/icons";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../../shared/hostConfig";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, registryForDesignSystem } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import { DEMO_SAMPLES } from "../samples";
import "./debug.css";

export interface InspectedChatCard {
  readonly key: string;
  readonly surfaceId: string;
  readonly label: string;
  readonly designSystem: DesignSystemId;
  readonly source: string;
  readonly streaming?: boolean;
  readonly modelLabel?: string | null;
  readonly snapshot?: SharedSnapshot;
}

type ActorPresetId = "author" | "member" | "guest" | "agent";
type InspectorTabId = "source" | "compiled" | "vnode" | "budgets" | "ax" | "chaos";
type ChaosFaultMode =
  | "none"
  | "transport"
  | "conflict"
  | "stage_locked"
  | "not_writer"
  | "rate_limited";

const DS_SEGMENT_OPTIONS: readonly SegmentedControlOption<DesignSystemId>[] = [
  { label: "Pika", value: "pika" },
  { label: "Raft", value: "raft-ui" },
  { label: "HTML", value: "open" },
];

const VIEWPORT_OPTIONS: readonly SegmentedControlOption<string>[] = [
  { label: "320", value: "320px" },
  { label: "390", value: "390px" },
  { label: "480", value: "480px" },
  { label: "720", value: "720px" },
  { label: "100%", value: "100%" },
];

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

const ACTOR_SELECT_OPTIONS: readonly SelectOption<ActorPresetId>[] = [
  { label: "Actor: Author", value: "author" },
  { label: "Actor: Member", value: "member" },
  { label: "Actor: Guest (RO)", value: "guest" },
  { label: "Actor: Agent", value: "agent" },
];

const ANONYMITY_SELECT_OPTIONS: readonly SelectOption<AnonymityMode>[] = [
  { label: "Tier A: HMAC", value: "hmac_persistent" },
  { label: "Tier B: Until Lock", value: "hmac_until_lock" },
  { label: "Tier C: One-Way", value: "one_way" },
];

const LATENCY_OPTIONS: readonly SelectOption<number>[] = [
  { label: "0 ms (Instant)", value: 0 },
  { label: "400 ms (Under 1s)", value: 400 },
  { label: "1500 ms (1s Saving strip)", value: 1500 },
  { label: "3000 ms (Slow network)", value: 3000 },
];

const CHAOS_FAULTS: readonly { id: ChaosFaultMode; label: string }[] = [
  { id: "none", label: "None" },
  { id: "transport", label: "Transport Error" },
  { id: "conflict", label: "ifSeq Conflict" },
  { id: "stage_locked", label: "stage_locked" },
  { id: "not_writer", label: "not_writer" },
  { id: "rate_limited", label: "rate_limited" },
];

const DEFAULT_SAMPLE = DEMO_SAMPLES.find((s) => s.id === "pika-poll") ?? DEMO_SAMPLES[0]!;

function measureBudgetPct(used: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((used / max) * 100));
}

export interface DebugInspectorProps {
  readonly chatCards: readonly InspectedChatCard[];
  readonly selectedTargetKey: string | null;
  readonly onSelectTargetKey: (key: string) => void;
  readonly pikaTheme: PikaTheme;
  readonly themeMode: ThemeMode;
  readonly fullscreen: boolean;
  readonly onToggleFullscreen?: () => void;
}

export function DebugInspector({
  chatCards,
  selectedTargetKey,
  onSelectTargetKey,
  pikaTheme,
  themeMode,
  fullscreen,
  onToggleFullscreen,
}: DebugInspectorProps): ReactNode {
  const vault = useMemo(() => createSproutSecretVault(), []);

  // Resolve active target: explicit selection -> latest card in active chat -> Pika demo sample
  const resolvedTarget = useMemo(() => {
    if (selectedTargetKey) {
      const fromChat = chatCards.find((c) => c.key === selectedTargetKey);
      if (fromChat) {
        return {
          key: fromChat.key,
          title: fromChat.label,
          subtitle: fromChat.modelLabel ? `Live chat card · ${fromChat.modelLabel}` : "Live chat card",
          designSystem: fromChat.designSystem,
          source: fromChat.source,
          streaming: Boolean(fromChat.streaming),
          snapshot: fromChat.snapshot ?? null,
        };
      }
      if (selectedTargetKey.startsWith("sample:")) {
        const sampleId = selectedTargetKey.slice("sample:".length);
        const sample = DEMO_SAMPLES.find((s) => s.id === sampleId);
        if (sample) {
          return {
            key: selectedTargetKey,
            title: sample.title,
            subtitle: sample.description,
            designSystem: sample.designSystem,
            source: sample.source,
            streaming: false,
            snapshot: null,
          };
        }
      }
    }
    const latestCard = chatCards.at(-1);
    if (latestCard) {
      return {
        key: latestCard.key,
        title: latestCard.label,
        subtitle: latestCard.modelLabel ? `Live chat card · ${latestCard.modelLabel}` : "Live chat card",
        designSystem: latestCard.designSystem,
        source: latestCard.source,
        streaming: Boolean(latestCard.streaming),
        snapshot: latestCard.snapshot ?? null,
      };
    }
    return {
      key: `sample:${DEFAULT_SAMPLE.id}`,
      title: DEFAULT_SAMPLE.title,
      subtitle: DEFAULT_SAMPLE.description,
      designSystem: DEFAULT_SAMPLE.designSystem,
      source: DEFAULT_SAMPLE.source,
      streaming: false,
      snapshot: null,
    };
  }, [chatCards, selectedTargetKey]);

  const targetKey = resolvedTarget.key;
  const targetDs = resolvedTarget.designSystem;
  const targetSource = resolvedTarget.source;
  const targetSnapshot = resolvedTarget.snapshot;

  const [designSystem, setDesignSystem] = useState<DesignSystemId>(targetDs);
  const [source, setSource] = useState<string>(targetSource);
  const [isDirty, setIsDirty] = useState(false);
  const [viewerRole, setViewerRole] = useState<ActorPresetId>("author");
  const [anonymityMode, setAnonymityMode] = useState<AnonymityMode>("hmac_persistent");
  const [reducedMotion, setReducedMotion] = useState(false);
  const [viewportWidth, setViewportWidth] = useState("100%");
  const [streamPaceMs, setStreamPaceMs] = useState<24 | 80>(24);
  const [streamLen, setStreamLen] = useState<number | null>(null);
  const [storedSnapshot, setStoredSnapshot] = useState<SharedSnapshot | null>(targetSnapshot);
  const [labFrame, setLabFrame] = useState<V2SurfaceFrame | null>(null);
  const [staticSnap, setStaticSnap] = useState<StaticTreeSnapshot | null>(null);
  const [labDiagnostics, setLabDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [labEvents, setLabEvents] = useState<string[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const [activeTab, setActiveTab] = useState<InspectorTabId>("vnode");

  // Chaos simulator
  const [chaosLatencyMs, setChaosLatencyMs] = useState<number>(0);
  const [chaosOnline, setChaosOnline] = useState<boolean>(true);
  const [chaosFault, setChaosFault] = useState<ChaosFaultMode>("none");
  const [sealedPreview, setSealedPreview] = useState<string | null>(null);

  const viewRef = useRef<SproutViewHandle | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chaosTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const prevTargetKeyRef = useRef<string>(targetKey);
  const prevSchemaSigRef = useRef<string>("");

  const stopStream = useCallback(() => {
    if (streamTimerRef.current !== null) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    setStreamLen(null);
  }, []);

  // Sync local editor when target card/sample changes, or while an unedited live card streams new tokens.
  useEffect(() => {
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey;
      stopStream();
      setDesignSystem(targetDs);
      setSource(targetSource);
      setIsDirty(false);
      setStoredSnapshot(targetSnapshot);
      setStaticSnap(null);
      setLabDiagnostics([]);
      setLabEvents([]);
      setSealedPreview(null);
      return;
    }
    if (!isDirty) {
      setSource(targetSource);
      setDesignSystem(targetDs);
      if (targetSnapshot) {
        setStoredSnapshot(targetSnapshot);
      }
    }
  }, [isDirty, stopStream, targetDs, targetKey, targetSnapshot, targetSource]);

  const pushLabEvent = useCallback((line: string) => {
    setLabEvents((prev) => [`[${new Date().toLocaleTimeString()}] ${line}`, ...prev].slice(0, 40));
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

  // If fullscreen opens the Source pane on the left, make sure right tab doesn't stay on "source".
  const effectiveTab: InspectorTabId = fullscreen && activeTab === "source" ? "compiled" : activeTab;

  const sourceSelectOptions = useMemo<readonly SelectMixedOption<string>[]>(() => {
    const groups: SelectMixedOption<string>[] = [];
    if (chatCards.length > 0) {
      groups.push({
        type: "group",
        key: "chat-cards",
        label: `Current chat (${chatCards.length})`,
        children: chatCards.map((c) => ({
          value: c.key,
          label: c.modelLabel ? `${c.label} · ${c.modelLabel}` : c.label,
        })),
      });
    }
    groups.push({
      type: "group",
      key: "built-in-samples",
      label: "Built-in samples",
      children: DEMO_SAMPLES.map((s) => ({
        value: `sample:${s.id}`,
        label: s.title,
      })),
    });
    return groups;
  }, [chatCards]);

  const handleHotSwitchDs = (nextDs: DesignSystemId) => {
    setDesignSystem(nextDs);
    setIsDirty(true);
  };

  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;
  const isLiveCardStreaming = resolvedTarget.streaming && !isDirty;
  const effectiveStreaming = isStreaming || isLiveCardStreaming;
  const activeComponents = registryForDesignSystem(designSystem);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];
  const actor = ACTOR_PRESETS[viewerRole].actor;

  const extracted = useMemo(() => extractSproutDeclaration(liveSource), [liveSource]);
  const declaration = extracted.ok ? extracted.declaration : null;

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
    if (effectiveStreaming) {
      try {
        const tol = new StreamCompiler().update(liveSource);
        return {
          ok: true as const,
          code: tol.code,
          imports: tol.imports,
          declaration: declaration ?? { shared: {} },
          diagnostics: [],
          error: undefined,
        };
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
    }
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
  }, [declaration, effectiveStreaming, liveSource]);

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [actor, declaration, storedSnapshot]);

  const agentSemanticPreview = useMemo(() => {
    const decl = declaration ?? { shared: {} };
    const base = storedSnapshot ?? createInitialSnapshot(decl.shared);
    const agentView = projectSnapshotForViewer(decl.shared, base, {
      viewerId: "agent",
      isAuthor: true,
      isAgent: true,
    });
    const sem = extractSemanticView(decl, agentView, {
      id: `inspect_${targetKey}`,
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
  }, [declaration, labDiagnostics, labFrame, liveSource, storedSnapshot, targetKey]);

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      pushLabEvent(`host.invoke("${action}", ${JSON.stringify(params)})`);
      const rec =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      if (action === "copy_text") {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (text) {
          void navigator.clipboard
            ?.writeText(text)
            .then(() => toast.success("Copied to clipboard"))
            .catch(() => {});
        }
        return;
      }
      if (action === "notify") {
        const message = typeof rec.message === "string" ? rec.message.trim() : "";
        if (message) {
          if (rec.type === "success") toast.success(message);
          else if (rec.type === "warning") toast.warning(message);
          else if (rec.type === "error") toast.error(message);
          else toast.info(message);
        }
        return;
      }
      if (action === "seal_secret") {
        const fieldName = typeof rec.field === "string" && rec.field.trim() ? rec.field.trim() : "api_key";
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
          `sharedOp ${wireOp.state}.${wireOp.op.type} (seq ${res.snapshot.seq})${res.triggeredWakes.length > 0 ? " [wake]" : ""}`,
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

  const snapBytes = useMemo(
    () => (staticSnap ? new TextEncoder().encode(JSON.stringify(staticSnap)).length : 0),
    [staticSnap],
  );
  const sourceBytes = useMemo(() => new TextEncoder().encode(liveSource).length, [liveSource]);
  const frameTextChars = useMemo(() => (labFrame ? JSON.stringify(labFrame.root).length : 0), [labFrame]);

  const wrapWithHost = (node: ReactNode): ReactNode => {
    if (designSystem === "pika") {
      return (
        <PikaSurfaceHost theme={pikaTheme} themeMode={themeMode}>
          {node}
        </PikaSurfaceHost>
      );
    }
    if (designSystem === "raft-ui") {
      return (
        <RaftThemeProvider defaultMode={themeMode}>
          <RaftTooltipProvider delay={400}>{node}</RaftTooltipProvider>
        </RaftThemeProvider>
      );
    }
    return node;
  };

  const activeModulePolicy = getPlaygroundModulePolicy(designSystem);
  const activeManifest = getPlaygroundHostManifest(designSystem);

  const sproutNode = (
    <SproutSecretVaultProvider vault={vault}>
      <SproutView
        ref={viewRef}
        messageId={`inspect_${targetKey}_${designSystem}`}
        source={liveSource}
        streaming={effectiveStreaming}
        online={chaosOnline}
        components={activeComponents}
        manifest={activeManifest}
        modulePolicy={activeModulePolicy}
        actor={actor}
        anonymityMode={anonymityMode}
        snapshot={viewerSnapshot}
        declaration={declaration}
        hydrateMode="eager"
        sourceName="Sprout Inspector"
        onSharedOp={handleSharedOp}
        onHostAction={handleHostAction}
        onDraft={(text) => pushLabEvent(`host.chat.draft("${text}")`)}
        onOpenLink={(url) => pushLabEvent(`host.openLink("${url}")`)}
        reducedMotion={reducedMotion}
        theme={themeMode}
        label={`Live V2 · ${dsMeta.badge}${labFrame ? ` · ${labFrame.stats.nodes} nodes · rev ${labFrame.revision}` : ""}`}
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
        components={activeComponents}
        readOnly
        theme={themeMode}
        reducedMotion={reducedMotion}
        label={`Zero-QuickJS Static Snapshot · ${dsMeta.badge}`}
      />
    ) : null;

  const sourceEditorPane = (
    <div className="dbg-editor-pane">
      <div className="dbg-editor-toolbar">
        <Button
          attrType="button"
          type={isStreaming ? "warning" : "primary"}
          secondary={!isStreaming}
          size="tiny"
          title="Locally step through this static source to inspect tolerant streaming compilation (live chat always uses real model streaming)."
          icon={isStreaming ? <StopIcon size={12} /> : <PlayIcon size={12} />}
          onClick={isStreaming ? stopStream : startStreamReplay}
        >
          {isStreaming ? `Stop (${streamLen}/${source.length})` : "Simulate stream"}
        </Button>
        <Button
          attrType="button"
          quaternary
          size="tiny"
          onClick={() => setStreamPaceMs((p) => (p === 24 ? 80 : 24))}
        >
          Pace: {streamPaceMs === 80 ? "Slow (80ms)" : "Fast (24ms)"}
        </Button>
        {isDirty ? (
          <Button
            attrType="button"
            quaternary
            size="tiny"
            icon={<ResetIcon size={12} />}
            onClick={() => {
              stopStream();
              setSource(targetSource);
              setDesignSystem(targetDs);
              setIsDirty(false);
            }}
          >
            Revert edits
          </Button>
        ) : null}
        <div className="dbg-spacer" />
        <Tag
          size="tiny"
          bordered={false}
          type={effectiveStreaming ? "info" : compiledInfo.ok ? "success" : "error"}
        >
          {effectiveStreaming
            ? "Streaming…"
            : compiledInfo.ok
              ? "Compile OK"
              : (compiledInfo.error?.code ?? "Error")}
        </Tag>
      </div>
      <ScrollAreaTextarea
        size="small"
        wrapperClassName="dbg-editor-wrap"
        className="dbg-editor"
        aria-label="Sprout JSX source"
        value={source}
        onChange={(e) => {
          stopStream();
          setIsDirty(true);
          setSource(e.currentTarget.value);
        }}
        spellCheck={false}
      />
    </div>
  );

  const previewPane = (
    <div className="dbg-preview-pane">
      <div className="dbg-preview-head">
        <span className="dbg-section-label">Preview</span>
        <SegmentedControl
          size="small"
          itemWidth="content"
          aria-label="Preview container width"
          options={VIEWPORT_OPTIONS}
          value={viewportWidth}
          onUpdateValue={setViewportWidth}
        />
        <div className="dbg-spacer" />
        <Tooltip content="Toggle zero-QuickJS read-only static snapshot" placement="bottom">
          <Button
            attrType="button"
            size="tiny"
            type={showSnapshot ? "primary" : "default"}
            secondary={showSnapshot}
            quaternary={!showSnapshot}
            icon={<EyeIcon size={13} />}
            onClick={() => setShowSnapshot((v) => !v)}
          >
            Snapshot
          </Button>
        </Tooltip>
        <Tooltip content="Reset shared state snapshot" placement="bottom">
          <Button
            attrType="button"
            quaternary
            circle
            size="tiny"
            aria-label="Reset shared state"
            icon={<ResetIcon size={13} />}
            onClick={() => {
              setStoredSnapshot(null);
              pushLabEvent("host: reset shared state snapshot");
            }}
          />
        </Tooltip>
      </div>

      <ScrollArea
        className="dbg-preview-stage"
        contentClassName="dbg-preview-stage-content"
        orientation="both"
        size="small"
      >
        <div className="dbg-preview-box" style={{ width: viewportWidth }}>
          <div className="chat-block" data-mode="debug" data-design-system={designSystem}>
            {wrapWithHost(sproutNode)}
          </div>
          {snapshotNode ? (
            <div className="chat-block" data-mode="debug" data-design-system={designSystem} style={{ marginTop: 10 }}>
              {wrapWithHost(snapshotNode)}
            </div>
          ) : null}
          {sealedPreview ? (
            <div className="dbg-sealed-box">
              <div className="dbg-sublabel">Sealed P-256 JWE Envelope (Host Vault)</div>
              <Code code={sealedPreview} language="json" copyable wordWrap />
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );

  const inspectorTabs = (
    <div className="dbg-tabs-pane">
      <Tabs<InspectorTabId>
        type="line"
        size="small"
        value={effectiveTab}
        onUpdateValue={setActiveTab}
        className="dbg-tabs"
      >
        <TabsList>
          {!fullscreen ? <Tab value="source">Source</Tab> : null}
          <Tab value="vnode">
            <span className="dbg-tab-label">
              VNode &amp; Diag
              {labDiagnostics.length > 0 ? (
                <Tag size="tiny" type="warning" bordered={false}>
                  {labDiagnostics.length}
                </Tag>
              ) : null}
            </span>
          </Tab>
          <Tab value="compiled">Compiled</Tab>
          <Tab value="budgets">Budgets</Tab>
          <Tab value="ax">AX View</Tab>
          <Tab value="chaos">Chaos</Tab>
        </TabsList>

        {!fullscreen ? (
          <TabPanel value="source" className="dbg-tab-panel">
            {sourceEditorPane}
          </TabPanel>
        ) : null}

        <TabPanel value="vnode" className="dbg-tab-panel">
          <ScrollArea className="dbg-tab-scroll" contentClassName="dbg-tab-scroll-content" orientation="vertical" size="small">
          <div className="dbg-stack">
            {labDiagnostics.length > 0 ? (
              <div className="dbg-block">
                <div className="dbg-sublabel">Diagnostics ({labDiagnostics.length})</div>
                <div className="dbg-diag-stack">
                  {labDiagnostics.map((d, i) => (
                    <Banner
                      // oxlint-disable-next-line react/no-array-index-key -- Ordered diagnostics for current frame.
                      key={i}
                      type="warning"
                      title={d.code}
                      bordered
                    >
                      {d.message}
                    </Banner>
                  ))}
                </div>
              </div>
            ) : (
              <Banner type="success" title="Clean render" bordered>
                Zero compiler, policy, or runtime diagnostics on this surface.
              </Banner>
            )}

            <div className="dbg-block">
              <div className="dbg-sublabel">Host Events ({labEvents.length})</div>
              <ScrollArea className="dbg-log-box" contentClassName="dbg-log-box-content" orientation="vertical" size="small">
                {labEvents.length === 0 ? (
                  <span className="dbg-muted">
                    Interact with the preview card to inspect shared ops, wake triggers, host.invoke, and drafts.
                  </span>
                ) : (
                  labEvents.map((line, i) => (
                    // oxlint-disable-next-line react/no-array-index-key -- Append-only local event log.
                    <div key={i}>{line}</div>
                  ))
                )}
              </ScrollArea>
            </div>

            <div className="dbg-block">
              <div className="dbg-sublabel">Sanitized V2SurfaceFrame Root</div>
              <Code
                code={labFrame ? JSON.stringify(labFrame.root, null, 2) : "(No rendered frame yet)"}
                language="json"
                copyable
                wordWrap
              />
            </div>
          </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="compiled" className="dbg-tab-panel">
          <ScrollArea className="dbg-tab-scroll" contentClassName="dbg-tab-scroll-content" orientation="vertical" size="small">
          <div className="dbg-stack">
            <div className="dbg-tag-row">
              <Tag size="small" type={effectiveStreaming ? "info" : compiledInfo.ok ? "success" : "error"} bordered={false}>
                {effectiveStreaming
                  ? "Tolerant stream"
                  : compiledInfo.ok
                    ? "Strict compile OK"
                    : (compiledInfo.error?.code ?? "Compile error")}
              </Tag>
              <Tag size="small" type={(compiledInfo.imports?.length ?? 0) > 0 ? "info" : "default"} bordered={false}>
                CDN Imports: {compiledInfo.imports?.length ?? 0}
              </Tag>
              <Tag size="small" bordered={false}>
                Shared states: {Object.keys(declaration?.shared ?? {}).length}
              </Tag>
            </div>
            {compiledInfo.imports && compiledInfo.imports.length > 0 ? (
              <div className="dbg-block">
                <div className="dbg-sublabel">Resolved Multi-CDN Imports (esm.sh → jsDelivr → unpkg)</div>
                <div className="dbg-tag-row">
                  {compiledInfo.imports.map((imp) => (
                    <Tag key={imp.specifier} size="small" type="info" bordered>
                      {imp.specifier}
                    </Tag>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="dbg-block">
              <div className="dbg-sublabel">Extracted SproutDeclaration (zero-QuickJS header AST)</div>
              <Code
                code={JSON.stringify(declaration ?? { error: extracted.diagnostics }, null, 2)}
                language="json"
                copyable
                wordWrap
              />
            </div>
            <div className="dbg-block">
              <div className="dbg-sublabel">Compiled Sandbox JS</div>
              <Code
                code={compiledInfo.ok && compiledInfo.code ? compiledInfo.code : (compiledInfo.error?.message ?? "Compile failed")}
                language="js"
                copyable
                wordWrap
              />
            </div>
          </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="budgets" className="dbg-tab-panel">
          <ScrollArea className="dbg-tab-scroll" contentClassName="dbg-tab-scroll-content" orientation="vertical" size="small">
          <div className="dbg-stack">
            {(
              [
                ["VNode Count", labFrame?.stats.nodes ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodes],
                ["Max Tree Depth", labFrame?.stats.maxDepth ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodeDepth],
                ["Source Bytes", sourceBytes, SPROUT_WORKLOAD_LIMITS.maxSourceBytes],
                ["Serialized Frame Chars", frameTextChars, SPROUT_WORKLOAD_LIMITS.maxFrameTextChars],
                ["Static Snapshot Bytes", snapBytes, SPROUT_WORKLOAD_LIMITS.maxSharedPayloadChars],
              ] as const
            ).map(([metric, used, max]) => {
              const pct = measureBudgetPct(used, max);
              return (
                <div key={metric} className="dbg-budget-row">
                  <div className="dbg-budget-head">
                    <span>{metric}</span>
                    <span className="dbg-mono">
                      {used.toLocaleString()} / {max.toLocaleString()} ({pct}%)
                    </span>
                  </div>
                  <LinearProgress
                    percentage={pct}
                    height={6}
                    showIndicator={false}
                    status={pct > 80 ? "error" : pct > 50 ? "warning" : "default"}
                  />
                </div>
              );
            })}

            <div className="dbg-tag-row">
              <Tag size="small" bordered={false}>
                Rev {labFrame?.revision ?? 0}
              </Tag>
              <Tag size="small" bordered={false}>
                CPU cap: {SPROUT_WORKLOAD_LIMITS.defaultInterruptTicks} ticks
              </Tag>
              <Tag size="small" bordered={false}>
                Heap cap: {Math.round(SPROUT_WORKLOAD_LIMITS.defaultMemoryBytes / (1024 * 1024))} MiB
              </Tag>
            </div>
          </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="ax" className="dbg-tab-panel">
          <ScrollArea className="dbg-tab-scroll" contentClassName="dbg-tab-scroll-content" orientation="vertical" size="small">
          <div className="dbg-stack">
            <div className="dbg-block">
              <div className="dbg-sublabel">Same-Source Semantic View (exact LLM context — ZERO raw JSX)</div>
              <Code code={agentSemanticPreview.semanticText} copyable wordWrap />
            </div>
            <div className="dbg-block">
              <div className="dbg-sublabel">Plain-Text Fallback (notifications / search)</div>
              <Code code={agentSemanticPreview.fallbackText} copyable wordWrap />
            </div>
            <div className="dbg-block">
              <div className="dbg-sublabel">Self-Heal AX Diagnostics Prompt</div>
              <Code code={agentSemanticPreview.axDiag} copyable wordWrap />
            </div>
          </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="chaos" className="dbg-tab-panel">
          <ScrollArea className="dbg-tab-scroll" contentClassName="dbg-tab-scroll-content" orientation="vertical" size="small">
          <div className="dbg-stack">
            <div className="dbg-chaos-row">
              <div className="dbg-chaos-field">
                <span className="dbg-sublabel">Op Latency</span>
                <Select<number>
                  aria-label="Op Latency"
                  size="small"
                  consistentMenuWidth={false}
                  options={LATENCY_OPTIONS}
                  value={chaosLatencyMs}
                  onUpdateValue={(val) => {
                    if (typeof val === "number") setChaosLatencyMs(val);
                  }}
                />
              </div>

              <div className="dbg-chaos-field">
                <span className="dbg-sublabel">Network</span>
                <Button
                  attrType="button"
                  size="small"
                  type={chaosOnline ? "default" : "error"}
                  secondary
                  icon={chaosOnline ? <WifiIcon size={13} /> : <WifiOffIcon size={13} />}
                  onClick={() => setChaosOnline((v) => !v)}
                >
                  {chaosOnline ? "Online" : "Offline (5s → RO)"}
                </Button>
              </div>
            </div>

            <div className="dbg-block">
              <div className="dbg-sublabel">Next-Op One-Shot Fault Injection</div>
              <div className="dbg-fault-chips">
                {CHAOS_FAULTS.map((f) => (
                  <Button
                    key={f.id}
                    attrType="button"
                    size="tiny"
                    type={chaosFault === f.id ? "primary" : "default"}
                    secondary={chaosFault !== f.id}
                    onClick={() => setChaosFault(f.id)}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>

            <Banner type="info" bordered>
              Set Latency = 1500 ms to trigger the host &gt;1s pending indicator, toggle Offline to test the 5s read-only
              grace window, or arm a one-shot conflict / transport fault before clicking inside the preview card.
            </Banner>
          </div>
          </ScrollArea>
        </TabPanel>
      </Tabs>
    </div>
  );

  return (
    <section className="dbg-shell" aria-label="Sprout Debug Inspector" data-testid="debug-inspector">
      <div className="dbg-topbar">
        <div className="dbg-topbar-left">
          <span className="dbg-title-badge">
            <InspectorIcon size={14} />
            <span>Inspector</span>
          </span>
          <Select<string>
            aria-label="Inspected card or sample"
            size="small"
            consistentMenuWidth={false}
            className="dbg-source-select"
            options={sourceSelectOptions}
            value={targetKey}
            onUpdateValue={(val) => {
              if (typeof val === "string") onSelectTargetKey(val);
            }}
          />
          {isDirty ? (
            <Tag size="tiny" type="warning" bordered={false}>
              edited
            </Tag>
          ) : null}
        </div>
        <div className="dbg-topbar-right">
          {onToggleFullscreen ? (
            <Tooltip content={fullscreen ? "Split with chat" : "Expand full inspector"} placement="bottom">
              <Button
                attrType="button"
                quaternary
                circle
                size="tiny"
                aria-label={fullscreen ? "Split with chat" : "Expand full inspector"}
                data-testid="inspector-fullscreen-btn"
                icon={fullscreen ? <CollapseIcon size={14} /> : <ExpandIcon size={14} />}
                onClick={onToggleFullscreen}
              />
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div className="dbg-controls">
        <SegmentedControl
          size="small"
          itemWidth="content"
          aria-label="Inspector Host Design System"
          options={DS_SEGMENT_OPTIONS}
          value={designSystem}
          onUpdateValue={handleHotSwitchDs}
        />

        <Select<ActorPresetId>
          aria-label="Viewer Actor Role"
          size="small"
          consistentMenuWidth={false}
          className="dbg-compact-select"
          options={ACTOR_SELECT_OPTIONS}
          value={viewerRole}
          onUpdateValue={(val) => {
            if (val === "author" || val === "member" || val === "guest" || val === "agent") {
              setViewerRole(val);
            }
          }}
        />

        <Select<AnonymityMode>
          aria-label="Anonymity Tier"
          size="small"
          consistentMenuWidth={false}
          className="dbg-compact-select"
          options={ANONYMITY_SELECT_OPTIONS}
          value={anonymityMode}
          onUpdateValue={(val) => {
            if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
              setAnonymityMode(val);
            }
          }}
        />

        <label className="chat-switch" title="Simulate prefers-reduced-motion inside the sandboxed surface">
          <Switch size="small" value={reducedMotion} onUpdateValue={setReducedMotion} aria-label="Reduced motion" />
          <span>Reduced motion</span>
        </label>
      </div>

      <div className="dbg-body">
        {fullscreen ? (
          <Split direction="horizontal" autoSaveId="sprout-inspector-full-split" className="dbg-split">
            <SplitPanel id="dbg-full-source" defaultSize="42%" minSize="26%" className="dbg-split-pane">
              {sourceEditorPane}
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize source and preview" />
            <SplitPanel id="dbg-full-right" defaultSize="58%" minSize="34%" className="dbg-split-pane">
              <Split direction="vertical" autoSaveId="sprout-inspector-full-vsplit" className="dbg-split">
                <SplitPanel id="dbg-full-preview" defaultSize="48%" minSize="22%" className="dbg-split-pane">
                  {previewPane}
                </SplitPanel>
                <SplitHandle indicator={false} aria-label="Resize preview and diagnostics" />
                <SplitPanel id="dbg-full-tabs" defaultSize="52%" minSize="24%" className="dbg-split-pane">
                  {inspectorTabs}
                </SplitPanel>
              </Split>
            </SplitPanel>
          </Split>
        ) : (
          <Split direction="vertical" autoSaveId="sprout-inspector-side-vsplit" className="dbg-split">
            <SplitPanel id="dbg-side-preview" defaultSize="46%" minSize="22%" className="dbg-split-pane">
              {previewPane}
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize preview and inspector tabs" />
            <SplitPanel id="dbg-side-tabs" defaultSize="54%" minSize="24%" className="dbg-split-pane">
              {inspectorTabs}
            </SplitPanel>
          </Split>
        )}
      </div>
    </section>
  );
}
