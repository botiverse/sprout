import type { ReactNode } from "react";
import {
  Banner,
  Button,
  Code,
  LinearProgress,
  ScrollArea,
  Select,
  Tab,
  TabPanel,
  Tabs,
  TabsList,
  Tag,
} from "@pika-lab/react";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import { SPROUT_WORKLOAD_LIMITS } from "@sprout/core/ax";
import type { SproutDeclaration } from "@sprout/protocol";
import { WifiIcon, WifiOffIcon } from "../chat/icons";
import { CHAOS_FAULTS, LATENCY_OPTIONS, measureBudgetPct } from "./constants";
import type { ChaosFaultMode, InspectorTabId } from "./constants";

export interface InspectorCompiledInfo {
  readonly ok: boolean;
  readonly code: string | null;
  readonly imports?: readonly { specifier: string }[];
  readonly error?: { readonly code?: string; readonly message?: string };
}

export interface InspectorTabsPaneProps {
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
  };
  readonly chaosLatencyMs: number;
  readonly onChangeChaosLatencyMs: (ms: number) => void;
  readonly chaosOnline: boolean;
  readonly onToggleChaosOnline: () => void;
  readonly chaosFault: ChaosFaultMode;
  readonly onChangeChaosFault: (fault: ChaosFaultMode) => void;
}

export function InspectorTabsPane({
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
          {!fullscreen ? <Tab value="source">Source</Tab> : null}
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
          <Tab value="compiled">Compiled</Tab>
          <Tab value="budgets">Budgets</Tab>
          <Tab value="ax">Agent View</Tab>
          <Tab value="chaos">Faults</Tab>
        </TabsList>

        {!fullscreen ? (
          <TabPanel value="source" className="dbg-tab-panel">
            {sourceEditorPane}
          </TabPanel>
        ) : null}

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
                <Banner type="success" title="Clean render" bordered>
                  Zero compiler, policy, or runtime diagnostics on this surface.
                </Banner>
              )}

              <div className="dbg-block">
                <div className="dbg-sublabel">Host Events ({labEvents.length})</div>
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
                  code={JSON.stringify(declaration ?? { error: extractedDiagnostics }, null, 2)}
                  language="json"
                  copyable
                  wordWrap
                />
              </div>
              <div className="dbg-block">
                <div className="dbg-sublabel">Compiled Sandbox JS</div>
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
          <ScrollArea
            className="dbg-tab-scroll"
            contentClassName="dbg-tab-scroll-content"
            orientation="vertical"
            size="small"
          >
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
                    type={chaosOnline ? "default" : "error"}
                    secondary
                    icon={chaosOnline ? <WifiIcon size={13} /> : <WifiOffIcon size={13} />}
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
                      size="tiny"
                      type={chaosFault === f.id ? "primary" : "default"}
                      secondary={chaosFault !== f.id}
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
