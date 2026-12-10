import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import { Banner, Button, ScrollArea, Spinner, Tag, Tooltip, toast } from "@pika-lab/react";
import type { PikaTheme, ThemeMode } from "@pika-lab/react";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import { createInitialSnapshot, projectSnapshotForViewer } from "@sprout/protocol";
import type { ActorIdentity, AnonymityMode, SharedOpRequest, SharedSnapshot } from "@sprout/protocol";
import { SproutSecretVaultProvider, createSproutSecretVault } from "@sprout/react/registry";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import { DELIVERY_MODE, DESIGN_SYSTEM_ID, HOST_ACTION_ID } from "../../shared/constants";
import type { DeliveryMode } from "../../shared/constants";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../../shared/hostConfig";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, createPikaSproutTheme, registryForDesignSystem } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import { formatSeconds } from "./channelConstants";
import type { ModelBadgeInfo, WireMessageTiming } from "./chatSync";
import { ChevronIcon, InspectorIcon, RepairIcon } from "./icons";
import type { SubmitOpResponse } from "./usePlaygroundClient";

export function CardTargetHost({
  designSystem,
  pikaTheme,
  themeMode,
  children,
}: {
  designSystem: DesignSystemId;
  pikaTheme?: PikaTheme;
  themeMode: ThemeMode;
  children: ReactNode;
}): ReactNode {
  if (designSystem === DESIGN_SYSTEM_ID.PIKA) {
    return (
      <PikaSurfaceHost theme={pikaTheme} themeMode={themeMode}>
        {children}
      </PikaSurfaceHost>
    );
  }
  if (designSystem === DESIGN_SYSTEM_ID.RAFT_UI) {
    return (
      <div className={themeMode}>
        <RaftThemeProvider mode={themeMode} syncDom={false}>
          <RaftTooltipProvider delay={400}>{children}</RaftTooltipProvider>
        </RaftThemeProvider>
      </div>
    );
  }
  return <>{children}</>;
}

export function LiveThinkingBlock({
  reasoning,
  streaming,
  delivery,
  hasAnswer,
  timing,
  startedAt,
}: {
  reasoning?: string;
  streaming: boolean;
  delivery?: DeliveryMode;
  hasAnswer: boolean;
  timing?: WireMessageTiming;
  startedAt: number;
}): ReactNode {
  const [now, setNow] = useState(() => Date.now());
  const activelyThinking = streaming && !hasAnswer;

  useEffect(() => {
    if (!activelyThinking) return;
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, [activelyThinking]);

  if (!activelyThinking && !reasoning) return null;

  const elapsedMs = Math.max(0, now - startedAt);
  const thoughtText = reasoning?.trim() ?? "";

  if (!thoughtText && activelyThinking) {
    const waitLabel =
      delivery === DELIVERY_MODE.ONESHOT
        ? `Generating response… ${formatSeconds(elapsedMs)}`
        : `Thinking… ${formatSeconds(elapsedMs)}`;
    return (
      <div className="chat-typing" role="status">
        <Spinner size="xs" aria-hidden />
        <span className="chat-typing-label">{waitLabel}</span>
      </div>
    );
  }

  const label = activelyThinking
    ? `Thinking… ${formatSeconds(elapsedMs)}`
    : typeof timing?.firstTokenMs === "number"
      ? `Thought · ${formatSeconds(timing.firstTokenMs)}`
      : "Thought process";

  return (
    <details className="chat-reasoning" open={activelyThinking} data-active={activelyThinking ? "" : undefined}>
      <summary>
        <ChevronIcon size={12} className="chat-details-chevron" />
        {activelyThinking ? <Spinner size="xs" aria-hidden /> : null}
        <span>{label}</span>
      </summary>
      <ScrollArea
        className="chat-reasoning-scroll"
        contentClassName="chat-reasoning-body"
        size="small"
        orientation="vertical"
      >
        {thoughtText}
      </ScrollArea>
    </details>
  );
}

export interface SproutCardBlockProps {
  readonly cardKey: string;
  readonly surfaceId: string;
  readonly source: string;
  readonly designSystem: DesignSystemId;
  readonly modelBadge: ModelBadgeInfo | null;
  readonly pikaTheme?: PikaTheme;
  readonly themeMode: ThemeMode;
  readonly debugMode: boolean;
  readonly isInspected: boolean;
  readonly building: boolean;
  readonly truncatedStopped: boolean;
  readonly canRepair: boolean;
  readonly repairing: boolean;
  readonly tolerantStreaming: boolean;
  readonly actor: ActorIdentity;
  readonly anonymityMode: AnonymityMode;
  readonly storedSnapshot?: SharedSnapshot;
  readonly onInspect?: (key: string) => void;
  readonly onRepair?: () => void;
  readonly onSubmitOp: (op: SharedOpRequest) => Promise<SubmitOpResponse>;
  readonly onDraft: (text: string) => void;
  readonly onOpenLink: (url: string) => void;
}

export function SproutCardBlock({
  cardKey,
  surfaceId,
  source,
  designSystem,
  modelBadge,
  pikaTheme,
  themeMode,
  debugMode,
  isInspected,
  building,
  truncatedStopped,
  canRepair,
  repairing,
  tolerantStreaming,
  actor,
  anonymityMode,
  storedSnapshot,
  onInspect,
  onRepair,
  onSubmitOp,
  onDraft,
  onOpenLink,
}: SproutCardBlockProps): ReactNode {
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const [diagnostics, setDiagnostics] = useState<readonly Diagnostic[]>([]);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const vault = useMemo(() => createSproutSecretVault(), []);
  const components = registryForDesignSystem(designSystem);
  const modulePolicy = getPlaygroundModulePolicy(designSystem);
  const manifest = getPlaygroundHostManifest(designSystem);
  const dsMeta = DESIGN_SYSTEM_META[designSystem];
  const sproutTheme = useMemo(() => createPikaSproutTheme(themeMode), [themeMode]);

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      const rec =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      if (action === HOST_ACTION_ID.COPY_TEXT) {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (!text) return;
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            toast.success("Copied to clipboard", {
              description: text.length > 72 ? `${text.slice(0, 72)}…` : text,
            });
          })
          .catch(() => {
            toast.error("Could not copy to clipboard");
          });
        return;
      }
      if (action === HOST_ACTION_ID.DRAFT_REPLY) {
        const text = typeof rec.text === "string" ? rec.text : "";
        if (text) onDraft(text);
        return;
      }
      if (action === HOST_ACTION_ID.OPEN_URL) {
        const url = typeof rec.url === "string" ? rec.url : "";
        if (url) onOpenLink(url);
        return;
      }
      if (action === HOST_ACTION_ID.NOTIFY) {
        const message = typeof rec.message === "string" ? rec.message.trim() : "";
        if (!message) return;
        const kind = rec.type;
        if (kind === "success") toast.success(message);
        else if (kind === "warning") toast.warning(message);
        else if (kind === "error") toast.error(message);
        else toast.info(message);
        return;
      }
      if (action === HOST_ACTION_ID.SEAL_SECRET) {
        const fieldName = typeof rec.field === "string" && rec.field.trim() ? rec.field.trim() : "api_key";
        const meta = vault.getFieldMeta(fieldName);
        if (!meta.filled) {
          toast.warning("Secret field is empty", { description: `Enter a value in "${fieldName}" first.` });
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
            toast.success(
              debugMode ? `Sealed "${fieldName}" via ECDH-ES+A256GCM` : `Encrypted "${fieldName}"`,
              {
                description: debugMode
                  ? `Ciphertext (${env.ciphertext.length} chars) — plaintext never entered QuickJS.`
                  : "Value encrypted locally and cleared from the input.",
              },
            );
          } catch (err) {
            toast.error("Could not encrypt secret", {
              description: err instanceof Error ? err.message : String(err),
            });
          }
        })();
      }
    },
    [debugMode, onDraft, onOpenLink, vault],
  );

  const extracted = useMemo(() => extractSproutDeclaration(source), [source]);
  const rawDeclaration = extracted.ok ? extracted.declaration : null;
  const declarationKey = useMemo(() => (rawDeclaration ? JSON.stringify(rawDeclaration) : ""), [rawDeclaration]);
  const declarationRef = useRef<{ key: string; value: typeof rawDeclaration }>({ key: "", value: null });
  if (declarationRef.current.key !== declarationKey) {
    declarationRef.current = { key: declarationKey, value: rawDeclaration };
  }
  const declaration = declarationRef.current.value;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: actor.actorId,
      isAuthor: actor.isAuthor,
      isAgent: actor.isAgent,
    });
  }, [actor, declaration, storedSnapshot]);

  const handleSharedOp = useCallback(
    async (wireOp: SharedOpRequest) => {
      try {
        const res = await onSubmitOp(wireOp);
        if (res.ok) {
          const nextViewer = declaration
            ? projectSnapshotForViewer(declaration.shared, res.snapshot, {
                viewerId: actor.actorId,
                isAuthor: actor.isAuthor,
                isAgent: actor.isAgent,
              })
            : undefined;
          viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
        } else {
          viewRef.current?.rejectSharedOp(wireOp.opId, res.code, res.message, res.conflict);
        }
      } catch (err) {
        viewRef.current?.failSharedOpTransport(
          wireOp.opId,
          err instanceof Error ? err.message : "Network error",
        );
      }
    },
    [actor, declaration, onSubmitOp],
  );

  const hasVisibleNodes = Boolean(frame && frame.root.length > 0);
  const cardNode = (
    <SproutSecretVaultProvider vault={vault}>
      <SproutView
        ref={viewRef}
        messageId={surfaceId}
        source={source}
        streaming={tolerantStreaming}
        components={components}
        manifest={manifest}
        modulePolicy={modulePolicy}
        actor={actor}
        anonymityMode={anonymityMode}
        snapshot={viewerSnapshot}
        declaration={declaration}
        hydrateMode="eager"
        sourceName="Sprout Agent"
        onSharedOp={(wireOp) => {
          void handleSharedOp(wireOp);
        }}
        onHostAction={handleHostAction}
        onDraft={onDraft}
        onOpenLink={onOpenLink}
        theme={sproutTheme}
        label={
          debugMode ? (
            <span className="chat-frame-label">
              <span>Interactive card</span>
              {designSystem !== DESIGN_SYSTEM_ID.PIKA ? (
                <span className="chat-frame-ds-badge">{dsMeta.badge}</span>
              ) : null}
              {building ? (
                <span className="chat-building">
                  <Spinner size="xs" aria-hidden />
                  {hasVisibleNodes
                    ? `Streaming · ${frame!.stats.nodes} nodes · ${(source.length / 1024).toFixed(1)} KB`
                    : `Streaming… ${(source.length / 1024).toFixed(1)} KB`}
                </span>
              ) : null}
            </span>
          ) : building ? (
            <span className="chat-frame-label">
              <span className="chat-building">
                <Spinner size="xs" aria-hidden />
                {hasVisibleNodes
                  ? `Building… (${frame!.stats.nodes} nodes)`
                  : `Building… ${(source.length / 1024).toFixed(1)} KB`}
              </span>
            </span>
          ) : null
        }
        onFrame={setFrame}
        onDiagnostics={setDiagnostics}
      />
    </SproutSecretVaultProvider>
  );

  const renderFailed = !building && !tolerantStreaming && !frame && diagnostics.length > 0;

  return (
    <div
      className="chat-block"
      data-mode={debugMode ? "debug" : "normal"}
      data-building={building ? "" : undefined}
      data-inspected={debugMode && isInspected ? "" : undefined}
      data-design-system={designSystem}
      data-testid="sprout-block"
    >
      {truncatedStopped ? (
        <Banner
          type="warning"
          bordered
          title="Card stopped before completion"
          action={
            canRepair && onRepair ? (
              <Button
                attrType="button"
                size="small"
                type="default"
                loading={repairing}
                icon={<RepairIcon size={14} />}
                onClick={onRepair}
              >
                Auto-fix
              </Button>
            ) : undefined
          }
        >
          {debugMode
            ? "The fenced Sprout component ended before closing. Use Auto-fix or inspect the source in Debug."
            : "This interactive card was cut off before it finished generating."}
        </Banner>
      ) : (
        <div className="chat-block-surface">
          <CardTargetHost designSystem={designSystem} pikaTheme={pikaTheme} themeMode={themeMode}>
            {cardNode}
          </CardTargetHost>
        </div>
      )}
      {!truncatedStopped && renderFailed && canRepair && onRepair ? (
        <div className="chat-card-repair-bar" data-testid="card-repair-bar">
          <span
            className={debugMode ? "chat-card-repair-text chat-card-repair-text--mono" : "chat-card-repair-text"}
          >
            {debugMode
              ? `${diagnostics[0]?.code ?? "RENDER_ERROR"}: ${diagnostics[0]?.message}`
              : "This interactive card could not render cleanly."}
          </span>
          <Button
            attrType="button"
            size="small"
            type="default"
            loading={repairing}
            icon={<RepairIcon size={14} />}
            data-testid="auto-fix-card-btn"
            onClick={onRepair}
          >
            Auto-fix card
          </Button>
        </div>
      ) : null}
      {debugMode ? (
        <div className="chat-card-debug-strip">
          <div className="chat-card-debug-meta">
            {designSystem !== DESIGN_SYSTEM_ID.PIKA ? <span>{dsMeta.badge} ·</span> : null}
            {modelBadge ? <span>{modelBadge.label}</span> : null}
            {frame ? (
              <span>
                {modelBadge ? "· " : ""}
                {frame.stats.nodes} nodes · rev {frame.revision}
              </span>
            ) : null}
            {frame?.semanticValues && Object.keys(frame.semanticValues).length > 0 ? (
              <Tag size="tiny" type="info" bordered={false}>
                Semantic: {Object.keys(frame.semanticValues).length}
              </Tag>
            ) : null}
            {diagnostics.length > 0 ? (
              <Tag size="tiny" type="warning" bordered={false}>
                {diagnostics.length} notice{diagnostics.length === 1 ? "" : "s"}
              </Tag>
            ) : null}
          </div>
          {onInspect ? (
            <Tooltip
              content={isInspected ? "Currently shown in Inspector" : "Open this card in the Inspector"}
              placement="top"
            >
              <Button
                attrType="button"
                size="small"
                type={isInspected ? "primary" : "default"}
                secondary={isInspected}
                quaternary={!isInspected}
                aria-pressed={isInspected}
                icon={<InspectorIcon size={14} />}
                data-testid="inspect-card-btn"
                onClick={() => onInspect(cardKey)}
              >
                {isInspected ? "Inspecting" : "Inspect"}
              </Button>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
