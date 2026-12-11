import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ConfigProvider } from "@pika-lab/react";
import type { ThemeMode, ThemeName } from "@pika-lab/react";
import { extractSproutDeclaration } from "@sprout-build/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout-build/core";
import { applySharedOp, createInitialSnapshot, projectSnapshotForViewer } from "@sprout-build/protocol";
import type { SharedOpRequest, SharedSnapshot } from "@sprout-build/protocol";
import type { SubmitOpResponse } from "../web/chat/usePlaygroundClient";
import type { SproutComponentRegistry } from "@sprout-build/react/static";
import { SproutView } from "@sprout-build/react/view";
import type { SproutViewHandle } from "@sprout-build/react/view";
import { HOST_ACTION_ID } from "../shared/constants";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../shared/hostConfig";
import { CardTargetHost } from "../web/chat/SproutCardBlock";
import { createPikaSproutTheme, registryForDesignSystem } from "../web/hostRegistries";
import { resolvePikaTheme } from "../web/usePikaAppearance";
import { MobileHostBridge, collectInteractiveRects } from "./bridge";
import type { RenderCardCommand, SecretResultCommand } from "./bridge";
import { NativeMobileHostSecretInput, NativeSecretContext } from "./NativeMobileHostSecretInput";

const MOBILE_HOST_VERSION = "2.0.0";

function withNativeSecretInput(base: SproutComponentRegistry): SproutComponentRegistry {
  return {
    ...base,
    components: {
      ...base.components,
      HostSecretInput: NativeMobileHostSecretInput as SproutComponentRegistry["components"][string],
    },
  };
}

function applyDocumentTheme(themeName: ThemeName, themeMode: ThemeMode): void {
  const root = document.documentElement;
  if (themeName === "default") {
    delete root.dataset.pTheme;
  } else {
    root.dataset.pTheme = themeName;
  }
  root.dataset.pThemeMode = themeMode;
  root.classList.toggle("dark", themeMode === "dark");
  root.classList.toggle("light", themeMode === "light");
  root.style.colorScheme = themeMode;
}

export function MobileCardHostApp(): ReactNode {
  const bridge = useMemo(() => new MobileHostBridge(), []);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const mountStartMsRef = useRef<number>(0);
  const firstFrameMsRef = useRef<number | null>(null);
  const lastDiagSentRef = useRef<{ status: string; errKey: string; sentAt: number }>({
    status: "",
    errKey: "",
    sentAt: 0,
  });

  const [renderCmd, setRenderCmd] = useState<RenderCardCommand | null>(null);
  const [themeName, setThemeName] = useState<ThemeName>("default");
  const [themeMode, setThemeMode] = useState<ThemeMode>("light");
  const [liveSnapshot, setLiveSnapshot] = useState<SharedSnapshot | null>(null);
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const sealedSecretsRef = useRef<Map<string, SecretResultCommand>>(new Map());
  const [secretVersion, setSecretVersion] = useState(0);
  const activeMountRef = useRef<{ mountKey: string; epoch: number; cardId: string }>({
    mountKey: "",
    epoch: 0,
    cardId: "",
  });

  const currentEpoch = renderCmd?.mountEpoch ?? 0;

  useEffect(() => {
    bridge.bind();
    const unsub = bridge.onCommand((cmd) => {
      if (cmd.type === "render") {
        const nextMountKey = `${cmd.mountEpoch}:${cmd.cardId}:${cmd.designSystem}`;
        const isNewCardMount = activeMountRef.current.mountKey !== nextMountKey;
        activeMountRef.current = {
          mountKey: nextMountKey,
          epoch: cmd.mountEpoch,
          cardId: cmd.cardId,
        };
        if (isNewCardMount) {
          mountStartMsRef.current = performance.now();
          firstFrameMsRef.current = null;
          lastDiagSentRef.current = { status: "", errKey: "", sentAt: 0 };
          sealedSecretsRef.current.clear();
          setSecretVersion((v) => v + 1);
          setFrame(null);
          setDiagnostics([]);
        }
        setThemeName(cmd.themeName);
        setThemeMode(cmd.themeMode);
        if (cmd.snapshot !== undefined || isNewCardMount) {
          setLiveSnapshot(cmd.snapshot ?? null);
        }
        setRenderCmd(cmd);
        return;
      }
      if (cmd.type === "theme") {
        setThemeName(cmd.themeName);
        setThemeMode(cmd.themeMode);
        return;
      }
      if (cmd.type === "snapshot") {
        if (
          cmd.mountEpoch !== activeMountRef.current.epoch ||
          cmd.cardId !== activeMountRef.current.cardId
        ) {
          return;
        }
        setLiveSnapshot(cmd.snapshot);
      }
    });

    bridge.send({ type: "ready", version: MOBILE_HOST_VERSION });
    return unsub;
  }, [bridge]);

  useEffect(() => {
    applyDocumentTheme(themeName, themeMode);
  }, [themeName, themeMode]);

  // Report accurate layout height + horizontal scrollable & touch-capture regions to native Compose.
  // Hold reserved height steady until the first frame (or error fallback) commits so cards never
  // collapse from reserved height -> 56dp -> full height on mount, and throttle scans during 60Hz animations.
  const hasRenderedOutput = Boolean(frame) || (!renderCmd?.streaming && diagnostics.length > 0);
  useEffect(() => {
    const el = stageRef.current;
    if (!el || currentEpoch <= 0 || !hasRenderedOutput) return;
    let rafId = 0;
    let throttleTimer = 0;
    let lastMeasureMs = 0;
    let lastHeight = -1;
    let lastRectsKey = "";

    const measure = () => {
      rafId = 0;
      lastMeasureMs = performance.now();
      const node = stageRef.current;
      if (!node) return;
      const heightCssPx = Math.max(48, Math.ceil(node.getBoundingClientRect().height));
      const { scrollableRects, touchCaptureRects } = collectInteractiveRects(node);
      const rectsKey = JSON.stringify([scrollableRects, touchCaptureRects]);
      if (heightCssPx === lastHeight && rectsKey === lastRectsKey) return;
      lastHeight = heightCssPx;
      lastRectsKey = rectsKey;
      bridge.send({
        type: "resize",
        mountEpoch: currentEpoch,
        heightCssPx,
        scrollableRects,
        touchCaptureRects,
      });
    };

    const schedule = () => {
      if (rafId || throttleTimer) return;
      const elapsed = performance.now() - lastMeasureMs;
      if (elapsed >= 120) {
        rafId = window.requestAnimationFrame(measure);
      } else {
        throttleTimer = window.setTimeout(() => {
          throttleTimer = 0;
          rafId = window.requestAnimationFrame(measure);
        }, 120 - elapsed);
      }
    };

    schedule();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    const mo = new MutationObserver(schedule);
    mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-mermaid-ready", "style", "class"] });
    const t1 = window.setTimeout(() => {
      lastMeasureMs = 0;
      schedule();
    }, 180);
    const t2 = window.setTimeout(() => {
      lastMeasureMs = 0;
      schedule();
    }, 650);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (throttleTimer) window.clearTimeout(throttleTimer);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      ro?.disconnect();
      mo.disconnect();
    };
  }, [bridge, currentEpoch, hasRenderedOutput, themeName, themeMode]);

  // Emit structured diagnostics telemetry to native inspector & Android QA harness.
  // Locks `renderMs` at Time-to-First-Frame and throttles periodic updates during 15-60Hz animations.
  useEffect(() => {
    if (!renderCmd) return;
    const now = performance.now();
    const errors = diagnostics.map((d) => `${d.code}: ${d.message}`);
    const status: "rendering" | "ready" | "error" = frame
      ? "ready"
      : !renderCmd.streaming && errors.length > 0
        ? "error"
        : "rendering";
    if (frame && firstFrameMsRef.current === null) {
      firstFrameMsRef.current = Math.round(now - mountStartMsRef.current);
    }
    const errKey = errors.join("\n");
    const prev = lastDiagSentRef.current;
    const changed = prev.status !== status || prev.errKey !== errKey;
    if (!changed && now - prev.sentAt < 2000) return;
    lastDiagSentRef.current = { status, errKey, sentAt: now };

    bridge.send({
      type: "diagnostics",
      mountEpoch: renderCmd.mountEpoch,
      cardId: renderCmd.cardId,
      status,
      nodeCount: frame?.stats.nodes ?? 0,
      revision: frame?.revision ?? 0,
      renderMs: firstFrameMsRef.current ?? Math.round(now - mountStartMsRef.current),
      errors,
    });
  }, [bridge, renderCmd, frame, diagnostics]);

  const designSystem = renderCmd?.designSystem ?? "pika";
  const components = useMemo(
    () => withNativeSecretInput(registryForDesignSystem(designSystem)),
    [designSystem],
  );
  const manifest = useMemo(() => getPlaygroundHostManifest(designSystem), [designSystem]);

  // Route external Multi-CDN package fetches through native Ktor JSB so WebView remains zero-egress.
  const modulePolicy = useMemo(() => {
    const base = getPlaygroundModulePolicy(designSystem);
    const nativeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (bridge.hasNativeTransport() && /^https?:\/\//i.test(url) && !url.startsWith("https://sprout.localhost/")) {
        return bridge.fetchExternalModule(currentEpoch, url);
      }
      return fetch(input, init);
    };
    return {
      ...base,
      providers: base.providers.filter(
        (p) =>
          p.allowedOrigins.length > 0 &&
          p.allowedOrigins.every((origin) => origin === "https://esm.sh" || origin === "https://cdn.jsdelivr.net"),
      ),
      fetchImpl: nativeFetch,
    };
  }, [bridge, currentEpoch, designSystem]);

  const sproutTheme = useMemo(() => createPikaSproutTheme(themeMode), [themeMode]);
  const pikaTheme = useMemo(() => resolvePikaTheme(themeName), [themeName]);

  const source = renderCmd?.source ?? "";
  const extracted = useMemo(() => (source ? extractSproutDeclaration(source) : { ok: false as const }), [source]);
  const rawDeclaration = extracted.ok ? extracted.declaration : null;
  const declarationKey = useMemo(() => (rawDeclaration ? JSON.stringify(rawDeclaration) : ""), [rawDeclaration]);
  const declarationRef = useRef<{ key: string; value: typeof rawDeclaration }>({ key: "", value: null });
  if (declarationRef.current.key !== declarationKey) {
    declarationRef.current = { key: declarationKey, value: rawDeclaration };
  }
  const declaration = declarationRef.current.value;

  const viewerSnapshot = useMemo(() => {
    if (!declaration || !renderCmd) return undefined;
    const base = liveSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: renderCmd.actor.actorId,
      isAuthor: renderCmd.actor.isAuthor,
      isAgent: renderCmd.actor.isAgent,
    });
  }, [declaration, liveSnapshot, renderCmd]);

  const handleSharedOp = useCallback(
    async (wireOp: SharedOpRequest) => {
      if (!renderCmd) return;
      try {
        let localReduced: SubmitOpResponse | undefined;
        if (declaration) {
          const base = liveSnapshot ?? createInitialSnapshot(declaration.shared);
          const out = applySharedOp(declaration.shared, base, wireOp, {
            actorId: renderCmd.actor.actorId,
            isAuthor: renderCmd.actor.isAuthor,
            isChannelMember: renderCmd.actor.isChannelMember,
            isAgent: renderCmd.actor.isAgent,
            timestamp: Date.now(),
          });
          localReduced = out.ok
            ? { ok: true, snapshot: out.snapshot }
            : { ok: false, code: out.code, message: out.message, conflict: out.conflict };
        }
        const res = await bridge.submitSharedOp(
          renderCmd.mountEpoch,
          renderCmd.cardId,
          renderCmd.surfaceId,
          wireOp,
          localReduced,
        );
        if (res.ok) {
          setLiveSnapshot(res.snapshot);
          const nextViewer = declaration
            ? projectSnapshotForViewer(declaration.shared, res.snapshot, {
                viewerId: renderCmd.actor.actorId,
                isAuthor: renderCmd.actor.isAuthor,
                isAgent: renderCmd.actor.isAgent,
              })
            : undefined;
          viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
        } else {
          viewRef.current?.rejectSharedOp(wireOp.opId, res.code, res.message, res.conflict);
        }
      } catch (err) {
        viewRef.current?.failSharedOpTransport(
          wireOp.opId,
          err instanceof Error ? err.message : "Native bridge error",
        );
      }
    },
    [bridge, declaration, liveSnapshot, renderCmd],
  );

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      if (!renderCmd) return;
      const rec =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      if (action === HOST_ACTION_ID.SEAL_SECRET) {
        const fieldName = typeof rec.field === "string" && rec.field.trim() ? rec.field.trim() : "api_key";
        const sealed = sealedSecretsRef.current.get(fieldName);
        if (!sealed?.submitted) {
          bridge.send({
            type: "hostAction",
            mountEpoch: renderCmd.mountEpoch,
            action: HOST_ACTION_ID.NOTIFY,
            params: { type: "warning", message: `Tap "${fieldName}" to enter your secret in the native FLAG_SECURE sheet first.` },
          });
          return;
        }
        bridge.send({
          type: "hostAction",
          mountEpoch: renderCmd.mountEpoch,
          action: HOST_ACTION_ID.SEAL_SECRET,
          params: { field: fieldName, keyHint: sealed.keyHint ?? "••••" },
        });
        sealedSecretsRef.current.delete(fieldName);
        setSecretVersion((v) => v + 1);
        return;
      }
      bridge.send({
        type: "hostAction",
        mountEpoch: renderCmd.mountEpoch,
        action,
        params: rec,
      });
    },
    [bridge, renderCmd],
  );

  const secretCtx = useMemo(
    () => ({
      version: secretVersion,
      requestSecret: async (fieldName: string, label?: string, placeholder?: string) => {
        const res = await bridge.requestNativeSecret(currentEpoch, fieldName, label, placeholder);
        if (res.submitted) {
          sealedSecretsRef.current.set(fieldName, res);
          setSecretVersion((v) => v + 1);
        }
        return res;
      },
      getSealedReceipt: (fieldName: string) => sealedSecretsRef.current.get(fieldName),
    }),
    [bridge, currentEpoch, secretVersion],
  );

  if (!renderCmd) {
    return <div ref={stageRef} className="sprout-mobile-card-stage" data-sprout-mobile-idle="true" />;
  }

  return (
    <ConfigProvider theme={pikaTheme} themeMode={themeMode}>
      <div
        ref={stageRef}
        className="chat-block sprout-mobile-card-stage"
        data-sprout-card-id={renderCmd.cardId}
        data-design-system={designSystem}
      >
        <div className="chat-block-surface">
          <NativeSecretContext.Provider value={secretCtx}>
            <CardTargetHost designSystem={designSystem} pikaTheme={pikaTheme} themeMode={themeMode}>
              <SproutView
                key={`${renderCmd.mountEpoch}:${renderCmd.cardId}:${renderCmd.designSystem}`}
                ref={viewRef}
                messageId={renderCmd.surfaceId}
                source={renderCmd.source}
                streaming={Boolean(renderCmd.streaming)}
                readOnly={Boolean(renderCmd.readOnly)}
                components={components}
                manifest={manifest}
                modulePolicy={modulePolicy}
                actor={renderCmd.actor}
                anonymityMode={renderCmd.anonymityMode}
                snapshot={viewerSnapshot}
                declaration={declaration}
                hydrateMode="eager"
                sourceName="Sprout Mobile Host"
                label={null}
                onSharedOp={(wireOp) => {
                  void handleSharedOp(wireOp);
                }}
                onHostAction={handleHostAction}
                onDraft={(text) => {
                  bridge.send({ type: "draftReply", mountEpoch: renderCmd.mountEpoch, text });
                }}
                onOpenLink={(url) => {
                  bridge.send({ type: "openUrl", mountEpoch: renderCmd.mountEpoch, url });
                }}
                theme={sproutTheme}
                onFrame={setFrame}
                onDiagnostics={setDiagnostics}
              />
            </CardTargetHost>
          </NativeSecretContext.Provider>
        </div>
      </div>
    </ConfigProvider>
  );
}
