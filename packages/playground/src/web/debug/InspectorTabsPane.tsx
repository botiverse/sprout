import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Banner,
  Button,
  Code,
  JsonViewer,
  LinearProgress,
  ScrollArea,
  SegmentedControl,
  Select,
  Tab,
  TabPanel,
  Tabs,
  TabsList,
  Tag,
  TokenViewer,
  estimateTokens,
} from "@pika-lab/react";
import type { SegmentedControlOption, TokenViewerToken, TokenViewerTone } from "@pika-lab/react";
import type { Diagnostic, V2SurfaceFrame } from "@sprout-build/core";
import { SPROUT_WORKLOAD_LIMITS } from "@sprout-build/core/ax";
import type { SproutDeclaration } from "@sprout-build/protocol";
import { CheckCircleIcon, WifiIcon, WifiOffIcon } from "../chat/icons";
import { CHAOS_FAULTS, LATENCY_OPTIONS, measureBudgetPct } from "./constants";
import type { ChaosFaultMode, InspectorTabId } from "./constants";

export interface InspectorCompiledInfo {
  readonly ok: boolean;
  readonly code: string | null;
  readonly imports?: readonly { specifier: string }[];
  readonly error?: { readonly code?: string; readonly message?: string };
}

export interface InspectorTabsPaneProps {
  readonly targetKey: string;
  readonly fullscreen: boolean;
  readonly effectiveTab: InspectorTabId;
  readonly onChangeTab: (next: InspectorTabId) => void;
  readonly sourceEditorPane: ReactNode;
  readonly labDiagnostics: readonly Diagnostic[];
  readonly labEvents: readonly string[];
  readonly labFrame: V2SurfaceFrame | null;
  readonly effectiveStreaming: boolean;
  readonly compiledInfo: InspectorCompiledInfo;
  readonly declaration: SproutDeclaration | null;
  readonly extractedDiagnostics: readonly unknown[];
  readonly sourceBytes: number;
  readonly frameTextChars: number;
  readonly snapBytes: number;
  readonly agentSemanticPreview: {
    readonly semanticText: string;
    readonly fallbackText: string;
    readonly axDiag: string;
    readonly hasFallback: boolean;
    readonly hasDiagnostics: boolean;
  };
  readonly chaosLatencyMs: number;
  readonly onChangeChaosLatencyMs: (ms: number) => void;
  readonly chaosOnline: boolean;
  readonly onToggleChaosOnline: () => void;
  readonly chaosFault: ChaosFaultMode;
  readonly onChangeChaosFault: (fault: ChaosFaultMode) => void;
}

type AxDisplayMode = "tokens" | "raw";

const AX_MODE_OPTIONS: readonly SegmentedControlOption<AxDisplayMode>[] = [
  { label: "Token view", value: "tokens" },
  { label: "Raw text", value: "raw" },
];

function tagSectionTokens(text: string, group: string, tone: TokenViewerTone): TokenViewerToken[] {
  return estimateTokens(text).map((tok) => ({ text: tok.text, group, tone }));
}

export function InspectorTabsPane({
  targetKey,
  fullscreen,
  effectiveTab,
  onChangeTab,
  sourceEditorPane,
  labDiagnostics,
  labEvents,
  labFrame,
  effectiveStreaming,
  compiledInfo,
  declaration,
  extractedDiagnostics,
  sourceBytes,
  frameTextChars,
  snapBytes,
  agentSemanticPreview,
  chaosLatencyMs,
  onChangeChaosLatencyMs,
  chaosOnline,
  onToggleChaosOnline,
  chaosFault,
  onChangeChaosFault,
}: InspectorTabsPaneProps): ReactNode {
  const [axMode, setAxMode] = useState<AxDisplayMode>("tokens");

  const declarationData = useMemo(
    () => declaration ?? { error: extractedDiagnostics },
    [declaration, extractedDiagnostics],
  );

  const axTokens = useMemo<readonly TokenViewerToken[]>(() => {
    const sections: { text: string; group: string; tone: TokenViewerTone }[] = [];
    if (agentSemanticPreview.semanticText) {
      sections.push({ text: agentSemanticPreview.semanticText, group: "semantic-view", tone: "info" });
    }
    if (agentSemanticPreview.hasFallback && agentSemanticPreview.fallbackText) {
      sections.push({ text: agentSemanticPreview.fallbackText, group: "fallback-text", tone: "success" });
    }
    if (agentSemanticPreview.hasDiagnostics && agentSemanticPreview.axDiag) {
      sections.push({ text: agentSemanticPreview.axDiag, group: "diagnostics", tone: "warning" });
    }
    const tokens: TokenViewerToken[] = [];
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i]!;
      const needsTrailNewline = i < sections.length - 1 && !/[\r\n]$/.test(sec.text);
      const content = needsTrailNewline ? `${sec.text}\n` : sec.text;
      tokens.push(...tagSectionTokens(content, sec.group, sec.tone));
    }
    return tokens;
  }, [agentSemanticPreview]);

  return (
    <div className="dbg-tabs-pane">
      <Tabs<InspectorTabId>
        type="line"
        size="small"
        value={effectiveTab}
        onUpdateValue={onChangeTab}
        className="dbg-tabs"
      >
        <TabsList>
          <Tab value="vnode">
            <span className="dbg-tab-label">
              Inspect
              {labDiagnostics.length > 0 ? (
                <Tag size="tiny" type="warning" bordered={false}>
                  {labDiagnostics.length}
                </Tag>
              ) : null}
            </span>
          </Tab>
          {!fullscreen ? <Tab value="source">Source</Tab> : null}
          <Tab value="compiled">Compiled</Tab>
          <Tab value="budgets">Budgets</Tab>
          <Tab value="ax">Agent view</Tab>
          <Tab value="chaos">Faults</Tab>
        </TabsList>

        <TabPanel value="vnode" className="dbg-tab-panel">
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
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
                <div className="dbg-clean-status">
                  <CheckCircleIcon size={14} aria-hidden />
                  <span>Clean render — zero compiler, policy, or runtime diagnostics.</span>
                </div>
              )}

              <div className="dbg-block">
                <div className="dbg-sublabel">Host events ({labEvents.length})</div>
                <ScrollArea
                  className="dbg-log-box"
                  contentClassName="dbg-log-box-content"
                  orientation="vertical"
                  size="small"
                >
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
                <div className="dbg-sublabel">Sanitized frame root</div>
                {labFrame ? (
                  <JsonViewer
                    key={`${targetKey}:${labFrame.root.length > 0 ? "1" : "0"}`}
                    data={labFrame.root}
                    defaultExpandedDepth={2}
                    maxHeight="min(360px, 48dvh)"
                    searchable
                    size="small"
                  />
                ) : (
                  <div className="dbg-empty-note">No rendered frame yet.</div>
                )}
              </div>
            </div>
          </ScrollArea>
        </TabPanel>

        {!fullscreen ? (
          <TabPanel value="source" className="dbg-tab-panel">
            {sourceEditorPane}
          </TabPanel>
        ) : null}

        <TabPanel value="compiled" className="dbg-tab-panel">
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
            <div className="dbg-stack">
              <div className="dbg-tag-row">
                <Tag
                  size="small"
                  type={effectiveStreaming ? "info" : compiledInfo.ok ? "success" : "error"}
                  bordered={false}
                >
                  {effectiveStreaming
                    ? "Tolerant stream"
                    : compiledInfo.ok
                      ? "Strict compile OK"
                      : (compiledInfo.error?.code ?? "Compile error")}
                </Tag>
                <Tag
                  size="small"
                  type={(compiledInfo.imports?.length ?? 0) > 0 ? "info" : "default"}
                  bordered={false}
                >
                  CDN imports: {compiledInfo.imports?.length ?? 0}
                </Tag>
                <Tag size="small" bordered={false}>
                  Shared states: {Object.keys(declaration?.shared ?? {}).length}
                </Tag>
              </div>
              {compiledInfo.imports && compiledInfo.imports.length > 0 ? (
                <div className="dbg-block">
                  <div className="dbg-sublabel">Resolved Multi-CDN imports (esm.sh → jsDelivr → unpkg)</div>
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
                <div className="dbg-sublabel">Extracted SproutDeclaration (static header AST)</div>
                <JsonViewer
                  key={`${targetKey}:${declaration ? "ok" : "err"}`}
                  data={declarationData}
                  defaultExpandedDepth={3}
                  maxHeight="min(320px, 44dvh)"
                  searchable
                  size="small"
                />
              </div>
              <div className="dbg-block">
                <div className="dbg-sublabel">Compiled sandbox JS</div>
                <Code
                  code={
                    compiledInfo.ok && compiledInfo.code
                      ? compiledInfo.code
                      : (compiledInfo.error?.message ?? "Compile failed")
                  }
                  language="js"
                  copyable
                  wordWrap
                />
              </div>
            </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="budgets" className="dbg-tab-panel">
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
            <div className="dbg-stack">
              {(
                [
                  ["VNode count", labFrame?.stats.nodes ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodes],
                  ["Max tree depth", labFrame?.stats.maxDepth ?? 0, SPROUT_WORKLOAD_LIMITS.maxVNodeDepth],
                  ["Source bytes", sourceBytes, SPROUT_WORKLOAD_LIMITS.maxSourceBytes],
                  ["Serialized frame chars", frameTextChars, SPROUT_WORKLOAD_LIMITS.maxFrameTextChars],
                  ["Static snapshot bytes", snapBytes, SPROUT_WORKLOAD_LIMITS.maxSharedPayloadChars],
                ] as const
              ).map(([metric, used, max]) => {
                const pct = measureBudgetPct(used, max);
                return (
                  <div key={metric} className="dbg-budget-row">
                    <div className="dbg-budget-head">
                      <span>{metric}</span>
                      <span className="dbg-mono">
                        {used.toLocaleString()} / {max.toLocaleString()} ({pct}% used)
                      </span>
                    </div>
                    <LinearProgress
                      percentage={pct}
                      height={6}
                      showIndicator={false}
                      status={pct >= 100 ? "error" : pct >= 80 ? "warning" : "default"}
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
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
            <div className="dbg-stack">
              <div className="dbg-ax-head">
                <div className="dbg-sublabel">Same-source AX context (estimated tokens)</div>
                <SegmentedControl<AxDisplayMode>
                  size="small"
                  itemWidth="content"
                  aria-label="Agent view format"
                  options={AX_MODE_OPTIONS}
                  value={axMode}
                  onUpdateValue={setAxMode}
                />
              </div>

              {axMode === "tokens" ? (
                <div className="dbg-block">
                  <TokenViewer
                    key={targetKey}
                    defaultViewMode="structured"
                    maxHeight="min(420px, 52dvh)"
                    showBreakdown
                    size="small"
                    tokens={axTokens}
                  />
                  {!agentSemanticPreview.hasDiagnostics ? (
                    <div className="dbg-empty-note">Self-heal diagnostics: clean render (0 diagnostics)</div>
                  ) : null}
                </div>
              ) : (
                <>
                  <div className="dbg-block">
                    <div className="dbg-sublabel">Same-source semantic view (exact LLM context, no raw JSX)</div>
                    <Code code={agentSemanticPreview.semanticText} copyable wordWrap />
                  </div>
                  <div className="dbg-block">
                    <div className="dbg-sublabel">Plain-text fallback (notifications and search)</div>
                    <Code code={agentSemanticPreview.fallbackText} copyable wordWrap />
                  </div>
                  <div className="dbg-block">
                    <div className="dbg-sublabel">Self-heal AX diagnostics prompt</div>
                    <Code code={agentSemanticPreview.axDiag} copyable wordWrap />
                  </div>
                </>
              )}
            </div>
          </ScrollArea>
        </TabPanel>

        <TabPanel value="chaos" className="dbg-tab-panel">
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
            <div className="dbg-stack">
              <div className="dbg-chaos-row">
                <div className="dbg-chaos-field">
                  <span className="dbg-sublabel">Simulated latency</span>
                  <Select<number>
                    aria-label="Simulated operation latency"
                    size="small"
                    consistentMenuWidth={false}
                    className="dbg-compact-select"
                    options={LATENCY_OPTIONS}
                    value={chaosLatencyMs}
                    onUpdateValue={(val) => {
                      if (typeof val === "number") onChangeChaosLatencyMs(val);
                    }}
                  />
                </div>

                <div className="dbg-chaos-field">
                  <span className="dbg-sublabel">Network</span>
                  <Button
                    attrType="button"
                    size="small"
                    type={chaosOnline ? "default" : "warning"}
                    secondary
                    aria-pressed={!chaosOnline}
                    icon={chaosOnline ? <WifiIcon size={14} /> : <WifiOffIcon size={14} />}
                    onClick={onToggleChaosOnline}
                  >
                    {chaosOnline ? "Online" : "Offline (read-only after 5s)"}
                  </Button>
                </div>
              </div>

              <div className="dbg-block">
                <div className="dbg-sublabel">Inject error on next interaction</div>
                <div className="dbg-fault-chips">
                  {CHAOS_FAULTS.map((f) => (
                    <Button
                      key={f.id}
                      attrType="button"
                      size="small"
                      type={chaosFault === f.id ? "primary" : "default"}
                      secondary={chaosFault !== f.id}
                      aria-pressed={chaosFault === f.id}
                      onClick={() => onChangeChaosFault(f.id)}
                    >
                      {f.label}
                    </Button>
                  ))}
                </div>
              </div>

              <Banner type="info" bordered>
                Simulate slow responses (&gt;1s shows the saving indicator), offline grace periods (read-only after 5s),
                or a one-shot server error on your next click in the preview card.
              </Banner>
            </div>
          </ScrollArea>
        </TabPanel>
      </Tabs>
    </div>
  );
}
