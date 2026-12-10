import { useMemo } from "react";
import type { ReactNode } from "react";
import { ThemeProvider as RaftThemeProvider, TooltipProvider as RaftTooltipProvider } from "@botiverse/raft-ui";
import {
  Button,
  SegmentedControl,
  Select,
  Split,
  SplitHandle,
  SplitPanel,
  Switch,
  Tag,
  Tooltip,
} from "@pika-lab/react";
import type { PikaTheme, SelectMixedOption, ThemeMode } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { SproutSecretVaultProvider } from "@sprout/react/registry";
import { SproutStaticView } from "@sprout/react/static";
import { SproutView } from "@sprout/react/view";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";
import { getPlaygroundHostManifest, getPlaygroundModulePolicy } from "../../shared/hostConfig";
import { CollapseIcon, ExpandIcon, InspectorIcon } from "../chat/icons";
import { DESIGN_SYSTEM_META, PikaSurfaceHost, registryForDesignSystem } from "../hostRegistries";
import { DEMO_SAMPLES } from "../samples";
import { ACTOR_SELECT_OPTIONS, ANONYMITY_SELECT_OPTIONS, DS_SEGMENT_OPTIONS } from "./constants";
import type { ActorPresetId, InspectedChatCard } from "./constants";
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
        <RaftThemeProvider defaultMode={themeMode}>
          <RaftTooltipProvider delay={400}>{node}</RaftTooltipProvider>
        </RaftThemeProvider>
      );
    }
    return node;
  };

  const sproutNode = (
    <SproutSecretVaultProvider vault={st.vault}>
      <SproutView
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
        theme={themeMode}
        label={`${st.isLiveSynced ? "Live synced" : "Local sandbox"} · ${dsMeta.badge}${st.labFrame ? ` · ${st.labFrame.stats.nodes} nodes · rev ${st.labFrame.revision}` : ""}`}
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
        theme={themeMode}
        reducedMotion={st.reducedMotion}
        label={`Zero-QuickJS Static Snapshot · ${dsMeta.badge}`}
      />
    ) : null;

  const sourceEditorPane = (
    <InspectorSourcePane
      source={st.source}
      isStreaming={st.isStreaming}
      effectiveStreaming={st.effectiveStreaming}
      streamLen={st.streamLen}
      streamPaceMs={st.streamPaceMs}
      isDirty={st.isDirty}
      compileOk={st.compiledInfo.ok}
      compileErrorCode={st.compiledInfo.error?.code}
      onStartStream={st.startStreamReplay}
      onStopStream={st.stopStream}
      onTogglePace={() => st.setStreamPaceMs((p) => (p === 24 ? 80 : 24))}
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
      onChangeViewportWidth={st.setViewportWidth}
      showSnapshot={st.showSnapshot}
      onToggleSnapshot={() => st.setShowSnapshot((v) => !v)}
      canResetSnapshot={!st.isLiveSynced}
      onResetSnapshot={() => {
        if (st.isLiveSynced) return;
        st.setStoredSnapshot(null);
        st.pushLabEvent("host: reset shared state snapshot");
      }}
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
            value={st.targetKey}
            onUpdateValue={(val) => {
              if (typeof val === "string") onSelectTargetKey(val);
            }}
          />
          {st.isDirty ? (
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
        <div className="dbg-control-group">
          <Tooltip content="Simulate how this card behaves for different viewer permissions." placement="bottom">
            <span className="dbg-control-label">Preview as</span>
          </Tooltip>
          <Select<ActorPresetId>
            aria-label="Preview viewer role"
            size="small"
            consistentMenuWidth={false}
            className="dbg-compact-select"
            options={ACTOR_SELECT_OPTIONS}
            value={st.viewerRole}
            onUpdateValue={(val) => {
              if (val === "author" || val === "member" || val === "guest" || val === "agent") {
                st.setViewerRole(val);
              }
            }}
          />
        </div>
        <div className="dbg-control-group">
          <Tooltip
            content="Controls anonymous voter identity: editable via HMAC, editable until locked, or strictly one-way."
            placement="bottom"
          >
            <span className="dbg-control-label">Anonymous votes</span>
          </Tooltip>
          <Select<AnonymityMode>
            aria-label="Anonymous voting mode"
            size="small"
            consistentMenuWidth={false}
            className="dbg-compact-select"
            options={ANONYMITY_SELECT_OPTIONS}
            value={st.anonymityMode}
            onUpdateValue={(val) => {
              if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
                st.setAnonymityMode(val);
              }
            }}
          />
        </div>
        {st.targetKey.startsWith("sample:") || st.designSystem !== DESIGN_SYSTEM_ID.PIKA ? (
          <div className="dbg-control-group">
            <Tooltip content="Switch which host UI component library renders this sandbox sample." placement="bottom">
              <span className="dbg-control-label">Host UI</span>
            </Tooltip>
            <SegmentedControl
              size="small"
              itemWidth="content"
              aria-label="Inspector host UI library"
              options={DS_SEGMENT_OPTIONS}
              value={st.designSystem}
              onUpdateValue={(nextDs) => {
                st.setDesignSystem(nextDs);
                st.setIsDirty(true);
              }}
            />
          </div>
        ) : null}
        <label className="chat-switch" title="Simulate prefers-reduced-motion inside the sandboxed preview">
          <Switch
            size="small"
            value={st.reducedMotion}
            onUpdateValue={st.setReducedMotion}
            aria-label="Reduced motion"
          />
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
