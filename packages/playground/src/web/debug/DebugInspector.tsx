import { useMemo } from "react";
import type { ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import { Button, Select, Split, SplitHandle, SplitPanel, Tag, Tooltip } from "@pika-lab/react";
import type { PikaTheme, SelectMixedOption, ThemeMode } from "@pika-lab/react";
import { SproutSecretVaultProvider } from "@sprout-build/react/registry";
import { SproutStaticView } from "@sprout-build/react/static";
import { SproutView } from "@sprout-build/react/view";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../../shared/hostConfig";
import { CollapseIcon, ExpandIcon, InspectorIcon, PlayIcon, StopIcon } from "../chat/icons";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, createPikaSproutTheme, registryForDesignSystem } from "../hostRegistries";
import { DEMO_SAMPLES } from "../samples";
import { ACTOR_SELECT_OPTIONS } from "./constants";
import type { InspectedChatCard } from "./constants";
import { InspectorOptionsPopover } from "./InspectorOptionsPopover";
import { InspectorPreviewPane } from "./InspectorPreviewPane";
import { InspectorSourcePane } from "./InspectorSourcePane";
import { InspectorTabsPane } from "./InspectorTabsPane";
import { useInspectorState } from "./useInspectorState";
import type { SubmitInspectorCardOp } from "./useInspectorState";
import "./debug.css";

export type { InspectedChatCard, SubmitInspectorCardOp };

export interface DebugInspectorProps {
  readonly chatCards: readonly InspectedChatCard[];
  readonly selectedTargetKey: string | null;
  readonly onSelectTargetKey: (key: string) => void;
  readonly onSubmitChatCardOp?: SubmitInspectorCardOp;
  readonly pikaTheme: PikaTheme;
  readonly themeMode: ThemeMode;
  readonly fullscreen: boolean;
  readonly compact?: boolean;
  readonly onToggleFullscreen?: () => void;
}

export function DebugInspector({
  chatCards,
  selectedTargetKey,
  onSelectTargetKey,
  onSubmitChatCardOp,
  pikaTheme,
  themeMode,
  fullscreen,
  compact = false,
  onToggleFullscreen,
}: DebugInspectorProps): ReactNode {
  const st = useInspectorState({ chatCards, selectedTargetKey, fullscreen, onSubmitChatCardOp });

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

  const activeComponents = registryForDesignSystem(st.designSystem);
  const dsMeta = DESIGN_SYSTEM_META[st.designSystem];
  const sproutTheme = useMemo(() => createPikaSproutTheme(themeMode), [themeMode]);

  const wrapWithHost = (node: ReactNode): ReactNode => {
    if (st.designSystem === DESIGN_SYSTEM_ID.PIKA) {
      return (
        <PikaSurfaceHost theme={pikaTheme} themeMode={themeMode}>
          {node}
        </PikaSurfaceHost>
      );
    }
    if (st.designSystem === DESIGN_SYSTEM_ID.RAFT_UI) {
      return (
        <div className={themeMode}>
          <RaftThemeProvider mode={themeMode} syncDom={false}>
            <RaftTooltipProvider delay={400}>{node}</RaftTooltipProvider>
          </RaftThemeProvider>
        </div>
      );
    }
    return node;
  };

  const sproutNode = (
    <SproutSecretVaultProvider vault={st.vault}>
      <SproutView
        key={st.targetKey}
        ref={st.viewRef}
        messageId={st.isLiveSynced && st.targetSurfaceId ? st.targetSurfaceId : `inspect_${st.targetKey}_${st.designSystem}`}
        source={st.liveSource}
        streaming={st.effectiveStreaming}
        online={st.chaosOnline}
        components={activeComponents}
        manifest={getPlaygroundHostManifest(st.designSystem)}
        modulePolicy={getPlaygroundModulePolicy(st.designSystem)}
        actor={st.actor}
        anonymityMode={st.anonymityMode}
        snapshot={st.viewerSnapshot}
        declaration={st.declaration}
        hydrateMode="eager"
        sourceName="Sprout Inspector"
        onSharedOp={st.handleSharedOp}
        onHostAction={st.handleHostAction}
        onDraft={(text) => st.pushLabEvent(`host.chat.draft("${text}")`)}
        onOpenLink={(url) => st.pushLabEvent(`host.openLink("${url}")`)}
        reducedMotion={st.reducedMotion}
        theme={sproutTheme}
        label={null}
        onFrame={st.setLabFrame}
        onStaticSnapshot={st.setStaticSnap}
        onDiagnostics={st.setLabDiagnostics}
        onLog={(lvl, msg) => st.pushLabEvent(`console.${lvl}: ${msg}`)}
      />
    </SproutSecretVaultProvider>
  );

  const snapshotNode =
    st.showSnapshot && (st.staticSnap || st.labFrame) ? (
      <SproutStaticView
        snapshot={st.staticSnap}
        frame={st.staticSnap ? null : st.labFrame}
        components={activeComponents}
        readOnly
        theme={sproutTheme}
        reducedMotion={st.reducedMotion}
        label={`Static snapshot · ${dsMeta.badge}`}
      />
    ) : null;

  const hasCustomOptions =
    st.viewerRole !== "author" ||
    st.anonymityMode !== "hmac_persistent" ||
    st.viewportWidth !== "100%" ||
    st.showSnapshot ||
    st.reducedMotion ||
    st.streamPaceMs !== 24;

  const activeOverridesSummary = useMemo(() => {
    const chips: string[] = [];
    if (st.viewerRole !== "author") {
      const opt = ACTOR_SELECT_OPTIONS.find((o) => o.value === st.viewerRole);
      if (typeof opt?.label === "string") chips.push(opt.label);
    }
    if (st.viewportWidth !== "100%") chips.push(st.viewportWidth);
    if (st.showSnapshot) chips.push("Static");
    if (st.reducedMotion) chips.push("Reduced motion");
    return chips;
  }, [st.reducedMotion, st.showSnapshot, st.viewerRole, st.viewportWidth]);

  const sourceEditorPane = (
    <InspectorSourcePane
      source={st.source}
      isDirty={st.isDirty}
      onRevertEdits={() => {
        st.stopStream();
        st.setSource(st.targetSource);
        st.setDesignSystem(st.targetDs);
        st.setIsDirty(false);
      }}
      onChangeSource={(next) => {
        st.stopStream();
        st.setIsDirty(next !== st.targetSource);
        st.setSource(next);
      }}
    />
  );

  const previewPane = (
    <InspectorPreviewPane
      viewportWidth={st.viewportWidth}
      designSystem={st.designSystem}
      renderedLiveNode={wrapWithHost(sproutNode)}
      renderedSnapshotNode={snapshotNode ? wrapWithHost(snapshotNode) : null}
      sealedPreview={st.sealedPreview}
    />
  );

  const inspectorTabs = (
    <InspectorTabsPane
      targetKey={st.targetKey}
      fullscreen={fullscreen}
      effectiveTab={st.effectiveTab}
      onChangeTab={st.setActiveTab}
      sourceEditorPane={sourceEditorPane}
      labDiagnostics={st.labDiagnostics}
      labEvents={st.labEvents}
      labFrame={st.labFrame}
      effectiveStreaming={st.effectiveStreaming}
      compiledInfo={st.compiledInfo}
      declaration={st.declaration}
      extractedDiagnostics={st.extracted.diagnostics}
      sourceBytes={st.sourceBytes}
      frameTextChars={st.frameTextChars}
      snapBytes={st.snapBytes}
      agentSemanticPreview={st.agentSemanticPreview}
      chaosLatencyMs={st.chaosLatencyMs}
      onChangeChaosLatencyMs={st.setChaosLatencyMs}
      chaosOnline={st.chaosOnline}
      onToggleChaosOnline={() => st.setChaosOnline((v) => !v)}
      chaosFault={st.chaosFault}
      onChangeChaosFault={st.setChaosFault}
    />
  );

  return (
    <section
      className="dbg-shell"
      data-fullscreen={fullscreen ? "" : undefined}
      data-compact={compact ? "" : undefined}
      aria-label="Sprout debug inspector"
      data-testid="debug-inspector"
    >
      <div className="dbg-topbar">
        <div className="dbg-topbar-left">
          <span className="dbg-title-badge" title="Sprout Inspector">
            <InspectorIcon size={14} />
            <span className="dbg-title-label">Inspector</span>
          </span>
          <Select<string>
            aria-label="Inspected card or sample"
            size="small"
            consistentMenuWidth={false}
            className="dbg-source-select"
            options={sourceSelectOptions}
            value={st.targetKey}
            onUpdateValue={(val) => {
              if (typeof val === "string") onSelectTargetKey(val);
            }}
          />
          <Tag
            size="tiny"
            bordered={false}
            type={st.effectiveStreaming ? "info" : st.compiledInfo.ok ? "success" : "error"}
            data-testid="inspector-compile-status"
          >
            {st.effectiveStreaming
              ? "Streaming…"
              : st.compiledInfo.ok
                ? "Compile OK"
                : (st.compiledInfo.error?.code ?? "Error")}
          </Tag>
          {st.isDirty ? (
            <Tag size="tiny" type="warning" bordered={false}>
              Edited
            </Tag>
          ) : null}
          {activeOverridesSummary.length > 0 ? (
            <span className="dbg-override-hint">{activeOverridesSummary.join(" · ")}</span>
          ) : null}
        </div>

        <div className="dbg-topbar-right">
          <Tooltip
            content={
              st.isStreaming
                ? "Stop simulated stream"
                : "Replay tolerant streaming compilation from source"
            }
            placement="bottom"
          >
            <Button
              attrType="button"
              type={st.isStreaming ? "warning" : "default"}
              secondary={st.isStreaming}
              quaternary={!st.isStreaming}
              size="small"
              aria-label={st.isStreaming ? "Stop simulated stream" : "Replay streaming compilation"}
              data-testid="simulate-stream-btn"
              icon={st.isStreaming ? <StopIcon size={13} /> : <PlayIcon size={13} />}
              onClick={st.isStreaming ? st.stopStream : st.startStreamReplay}
            >
              <span className="dbg-action-label">
                {st.isStreaming ? `Stop (${st.streamLen}/${st.source.length})` : "Replay"}
              </span>
            </Button>
          </Tooltip>

          <InspectorOptionsPopover
            targetKey={st.targetKey}
            hasCustomOptions={hasCustomOptions}
            viewportWidth={st.viewportWidth}
            onChangeViewportWidth={st.setViewportWidth}
            viewerRole={st.viewerRole}
            onChangeViewerRole={st.setViewerRole}
            anonymityMode={st.anonymityMode}
            onChangeAnonymityMode={st.setAnonymityMode}
            designSystem={st.designSystem}
            onChangeDesignSystem={(nextDs) => {
              st.setDesignSystem(nextDs);
              st.setIsDirty(true);
            }}
            streamPaceMs={st.streamPaceMs}
            onChangeStreamPaceMs={st.setStreamPaceMs}
            showSnapshot={st.showSnapshot}
            onChangeShowSnapshot={st.setShowSnapshot}
            reducedMotion={st.reducedMotion}
            onChangeReducedMotion={st.setReducedMotion}
            isDirty={st.isDirty}
            isLiveSynced={st.isLiveSynced}
            onRevertEdits={() => {
              st.stopStream();
              st.setSource(st.targetSource);
              st.setDesignSystem(st.targetDs);
              st.setIsDirty(false);
            }}
            onResetSnapshot={() => {
              st.setStoredSnapshot(null);
              st.pushLabEvent("host: reset shared state snapshot");
            }}
          />

          {onToggleFullscreen ? (
            <Tooltip content={fullscreen ? "Exit full screen (Esc)" : "Full screen inspector"} placement="bottom">
              <Button
                attrType="button"
                quaternary
                size="small"
                aria-pressed={fullscreen}
                aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                data-testid="inspector-fullscreen-btn"
                icon={fullscreen ? <CollapseIcon size={14} /> : <ExpandIcon size={14} />}
                onClick={onToggleFullscreen}
              />
            </Tooltip>
          ) : null}
        </div>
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
                <SplitPanel id="dbg-full-preview" defaultSize="66%" minSize="28%" className="dbg-split-pane">
                  {previewPane}
                </SplitPanel>
                <SplitHandle indicator={false} aria-label="Resize preview and diagnostics" />
                <SplitPanel id="dbg-full-tabs" defaultSize="34%" minSize="20%" className="dbg-split-pane">
                  {inspectorTabs}
                </SplitPanel>
              </Split>
            </SplitPanel>
          </Split>
        ) : (
          <Split direction="vertical" autoSaveId="sprout-inspector-side-vsplit" className="dbg-split">
            <SplitPanel id="dbg-side-preview" defaultSize="54%" minSize="24%" className="dbg-split-pane">
              {previewPane}
            </SplitPanel>
            <SplitHandle indicator={false} aria-label="Resize preview and inspector tabs" />
            <SplitPanel id="dbg-side-tabs" defaultSize="46%" minSize="24%" className="dbg-split-pane">
              {inspectorTabs}
            </SplitPanel>
          </Split>
        )}
      </div>
    </section>
  );
}
