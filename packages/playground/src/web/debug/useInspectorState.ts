import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@pika-lab/react";
import { StreamCompiler, compileSprout } from "@sprout-build/compiler";
import { extractSproutDeclaration } from "@sprout-build/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout-build/core";
import { extractSemanticView, formatDiagnosticsForAgent, formatSemanticView } from "@sprout-build/core/ax";
import {
  applySharedOp,
  createInitialSnapshot,
  projectSnapshotForViewer,
  renderPlainTextFallback,
} from "@sprout-build/protocol";
import type {
  ActorIdentity,
  AnonymityMode,
  SharedOpRequest,
  SharedSnapshot,
  SproutOpRejectCode,
  StaticTreeSnapshot,
} from "@sprout-build/protocol";
import { createSproutSecretVault } from "@sprout-build/react/registry";
import type { SealedSecretEnvelope, SproutViewHandle } from "@sprout-build/react/view";
import { HOST_ACTION_ID } from "../../shared/constants";
import type { SubmitOpResponse } from "../chat/usePlaygroundClient";
import type { DesignSystemId } from "../hostRegistries";
import { DEMO_SAMPLES } from "../samples";
import { ACTOR_PRESETS, DEFAULT_SAMPLE } from "./constants";
import type { ActorPresetId, ChaosFaultMode, InspectedChatCard, InspectorTabId } from "./constants";

export type SubmitInspectorCardOp = (
  surfaceId: string,
  op: SharedOpRequest,
  actor: ActorIdentity & { name: string },
  designSystem: DesignSystemId,
) => Promise<SubmitOpResponse>;

export function useInspectorState({
  chatCards,
  selectedTargetKey,
  fullscreen,
  onSubmitChatCardOp,
}: {
  chatCards: readonly InspectedChatCard[];
  selectedTargetKey: string | null;
  fullscreen: boolean;
  onSubmitChatCardOp?: SubmitInspectorCardOp;
}) {
  const vault = useMemo(() => createSproutSecretVault(), []);

  const resolvedTarget = useMemo(() => {
    if (selectedTargetKey) {
      const fromChat = chatCards.find((c) => c.key === selectedTargetKey);
      if (fromChat) {
        return {
          key: fromChat.key,
          surfaceId: fromChat.surfaceId,
          isChatCard: true,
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
            surfaceId: null,
            isChatCard: false,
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
        surfaceId: latestCard.surfaceId,
        isChatCard: true,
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
      surfaceId: null,
      isChatCard: false,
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
  const [chaosLatencyMs, setChaosLatencyMs] = useState<number>(0);
  const [chaosOnline, setChaosOnline] = useState<boolean>(true);
  const [chaosFault, setChaosFault] = useState<ChaosFaultMode>("none");
  const [sealedPreview, setSealedPreview] = useState<SealedSecretEnvelope | null>(null);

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
      setStoredSnapshot(targetSnapshot);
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

  const effectiveTab: InspectorTabId = fullscreen && activeTab === "source" ? "compiled" : activeTab;
  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;
  const isLiveCardStreaming = resolvedTarget.streaming && !isDirty;
  const effectiveStreaming = isStreaming || isLiveCardStreaming;
  const actor = ACTOR_PRESETS[viewerRole].actor;

  const extracted = useMemo(() => extractSproutDeclaration(liveSource), [liveSource]);
  const declaration = extracted.ok ? extracted.declaration : null;

  const schemaSig = useMemo(
    () => (declaration ? JSON.stringify(declaration.shared) : ""),
    [declaration],
  );
  useEffect(() => {
    // Only reset local sandbox snapshot when the user manually edited the schema (`isDirty`).
    // Never wipe a live chat card's authoritative snapshot when switching `targetKey`.
    if (isDirty && prevSchemaSigRef.current && schemaSig && prevSchemaSigRef.current !== schemaSig) {
      setStoredSnapshot(null);
    }
    prevSchemaSigRef.current = schemaSig;
  }, [isDirty, schemaSig]);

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

  const isLiveSynced = Boolean(
    resolvedTarget.isChatCard &&
      resolvedTarget.surfaceId &&
      onSubmitChatCardOp &&
      !isDirty &&
      !isStreaming &&
      chaosOnline &&
      chaosFault === "none" &&
      chaosLatencyMs === 0,
  );
  const liveTargetKeyRef = useRef(targetKey);
  liveTargetKeyRef.current = targetKey;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const effectiveStoredSnapshot = isLiveSynced ? (targetSnapshot ?? storedSnapshot) : storedSnapshot;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = effectiveStoredSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [actor, declaration, effectiveStoredSnapshot]);

  const agentSemanticPreview = useMemo(() => {
    const decl = declaration ?? { shared: {} };
    const base = effectiveStoredSnapshot ?? createInitialSnapshot(decl.shared);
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
        ? formatDiagnosticsForAgent({ diagnostics: labDiagnostics, frame: labFrame }, { source: liveSource })
        : "(No diagnostics — clean render)";
    return {
      semanticText: formatSemanticView(sem),
      fallbackText: fallback || "(No declarative shared state fallback)",
      axDiag,
      hasFallback: Boolean(fallback),
      hasDiagnostics: labDiagnostics.length > 0,
    };
  }, [declaration, effectiveStoredSnapshot, labDiagnostics, labFrame, liveSource, targetKey]);

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      pushLabEvent(`host.invoke("${action}", ${JSON.stringify(params)})`);
      const rec =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      if (action === HOST_ACTION_ID.COPY_TEXT) {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (text) {
          void navigator.clipboard
            ?.writeText(text)
            .then(() => toast.success("Copied to clipboard"))
            .catch(() => {});
        }
        return;
      }
      if (action === HOST_ACTION_ID.NOTIFY) {
        const message = typeof rec.message === "string" ? rec.message.trim() : "";
        if (message) {
          if (rec.type === "success") toast.success(message);
          else if (rec.type === "warning") toast.warning(message);
          else if (rec.type === "error") toast.error(message);
          else toast.info(message);
        }
        return;
      }
      if (action === HOST_ACTION_ID.SEAL_SECRET) {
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
            setSealedPreview(env);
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
      if (isLiveSynced && resolvedTarget.surfaceId && onSubmitChatCardOp) {
        const opTargetKey = targetKey;
        const surfaceId = resolvedTarget.surfaceId;
        const actorPreset = ACTOR_PRESETS[viewerRole];
        void onSubmitChatCardOp(
          surfaceId,
          wireOp,
          { ...actorPreset.actor, name: actorPreset.label },
          designSystem,
        )
          .then((res) => {
            if (liveTargetKeyRef.current !== opTargetKey) return;
            if (res.ok) {
              if (!isDirtyRef.current) {
                setStoredSnapshot(res.snapshot);
              }
              const nextViewer = projectSnapshotForViewer(declaration.shared, res.snapshot, {
                viewerId: actor.actorId,
                isAuthor: actor.isAuthor,
                isAgent: actor.isAgent,
              });
              viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
              pushLabEvent(
                `liveOp ${wireOp.state}.${wireOp.op.type} as ${actorPreset.label} (seq ${res.snapshot.seq})`,
              );
            } else {
              viewRef.current?.rejectSharedOp(wireOp.opId, res.code, res.message, res.conflict);
              pushLabEvent(`liveOp rejected [${res.code}]: ${res.message ?? ""}`);
            }
          })
          .catch((err) => {
            if (liveTargetKeyRef.current !== opTargetKey) return;
            const msg = err instanceof Error ? err.message : "Network error";
            viewRef.current?.failSharedOpTransport(wireOp.opId, msg);
            pushLabEvent(`liveOp transport failed: ${msg}`);
          });
        return;
      }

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
          const curSt = effectiveStoredSnapshot?.states[wireOp.state];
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

        const base = effectiveStoredSnapshot ?? createInitialSnapshot(declaration.shared);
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
    [
      actor,
      chaosFault,
      chaosLatencyMs,
      chaosOnline,
      declaration,
      designSystem,
      effectiveStoredSnapshot,
      isLiveSynced,
      onSubmitChatCardOp,
      pushLabEvent,
      resolvedTarget.surfaceId,
      targetKey,
      viewerRole,
    ],
  );

  const snapBytes = useMemo(
    () => (staticSnap ? new TextEncoder().encode(JSON.stringify(staticSnap)).length : 0),
    [staticSnap],
  );
  const sourceBytes = useMemo(() => new TextEncoder().encode(liveSource).length, [liveSource]);
  const frameTextChars = useMemo(() => (labFrame ? JSON.stringify(labFrame.root).length : 0), [labFrame]);

  return {
    vault,
    viewRef,
    targetKey,
    targetSurfaceId: resolvedTarget.surfaceId,
    isLiveSynced,
    targetDs,
    targetSource,
    designSystem,
    setDesignSystem,
    source,
    setSource,
    isDirty,
    setIsDirty,
    viewerRole,
    setViewerRole,
    anonymityMode,
    setAnonymityMode,
    reducedMotion,
    setReducedMotion,
    viewportWidth,
    setViewportWidth,
    streamPaceMs,
    setStreamPaceMs,
    streamLen,
    setStoredSnapshot,
    labFrame,
    setLabFrame,
    staticSnap,
    setStaticSnap,
    labDiagnostics,
    setLabDiagnostics,
    labEvents,
    showSnapshot,
    setShowSnapshot,
    effectiveTab,
    setActiveTab,
    chaosLatencyMs,
    setChaosLatencyMs,
    chaosOnline,
    setChaosOnline,
    chaosFault,
    setChaosFault,
    sealedPreview,
    stopStream,
    startStreamReplay,
    pushLabEvent,
    liveSource,
    isStreaming,
    effectiveStreaming,
    actor,
    extracted,
    declaration,
    compiledInfo,
    viewerSnapshot,
    agentSemanticPreview,
    handleHostAction,
    handleSharedOp,
    snapBytes,
    sourceBytes,
    frameTextChars,
  };
}
