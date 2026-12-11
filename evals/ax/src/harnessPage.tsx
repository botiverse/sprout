/**
 * Browser-side Sprout V2 verification harness for `@sprout-build/eval-ax`.
 * Exposes `window.__verifySprout(req)` for Playwright Chromium to execute real QuickJS V2 rendering
 * via `<SproutView>`, WCAG 2.1 alpha-composited contrast checks, responsive height & overflow checks,
 * DOM interaction probes, diagnostic capture, and V2 shared-op/wake/draft checks.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as RaftUi from "@botiverse/raft-ui";
import { extractSproutDeclaration } from "@sprout-build/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout-build/core";
import { applySharedOp, createInitialSnapshot, projectSnapshotForViewer } from "@sprout-build/protocol";
import type { ActorIdentity, SharedOpRequest, SharedSnapshot } from "@sprout-build/protocol";
import { createComponentRegistry } from "@sprout-build/react/registry";
import { EMPTY_COMPONENT_REGISTRY } from "@sprout-build/react/static";
import type { SproutComponentRegistry } from "@sprout-build/react/static";
import { SproutView } from "@sprout-build/react/view";
import type { SproutViewHandle } from "@sprout-build/react/view";
import { auditLayoutAndContrast, driveInteractions, sleep } from "./harnessAudit";
import type { ContrastIssue } from "./harnessAudit";
import type { CommsExpectation } from "./types";

const RAFT_UI_REGISTRY: SproutComponentRegistry = createComponentRegistry({
  includeHostSecretInput: true,
  components: {
    Avatar: RaftUi.Avatar,
    AvatarFallback: RaftUi.AvatarFallback,
    Badge: RaftUi.Badge,
    Banner: RaftUi.Banner,
    BannerAction: RaftUi.BannerAction,
    BannerDescription: RaftUi.BannerDescription,
    BannerTitle: RaftUi.BannerTitle,
    Button: RaftUi.Button,
    Card: RaftUi.Card,
    CardContent: RaftUi.CardContent,
    CardDescription: RaftUi.CardDescription,
    CardFooter: RaftUi.CardFooter,
    CardHeader: RaftUi.CardHeader,
    CardTitle: RaftUi.CardTitle,
    Checkbox: RaftUi.Checkbox,
    DescriptionDetails: RaftUi.DescriptionDetails,
    DescriptionItem: RaftUi.DescriptionItem,
    DescriptionList: RaftUi.DescriptionList,
    DescriptionTerm: RaftUi.DescriptionTerm,
    EmptyState: RaftUi.EmptyState,
    EmptyStateActions: RaftUi.EmptyStateActions,
    EmptyStateContent: RaftUi.EmptyStateContent,
    EmptyStateDescription: RaftUi.EmptyStateDescription,
    EmptyStateTitle: RaftUi.EmptyStateTitle,
    Input: RaftUi.Input,
    Label: RaftUi.Label,
    Progress: RaftUi.Progress,
    ProgressHeader: RaftUi.ProgressHeader,
    ProgressIndicator: RaftUi.ProgressIndicator,
    ProgressLabel: RaftUi.ProgressLabel,
    ProgressTrack: RaftUi.ProgressTrack,
    ProgressValue: RaftUi.ProgressValue,
    RadioGroup: RaftUi.RadioGroup,
    RadioGroupItem: RaftUi.RadioGroupItem,
    SegmentedControl: RaftUi.SegmentedControl,
    SegmentedControlCount: RaftUi.SegmentedControlCount,
    SegmentedControlItem: RaftUi.SegmentedControlItem,
    SegmentedControlLabel: RaftUi.SegmentedControlLabel,
    Separator: RaftUi.Separator,
    Skeleton: RaftUi.Skeleton,
    Spinner: RaftUi.Spinner,
    Status: RaftUi.Status,
    Switch: RaftUi.Switch,
    Table: RaftUi.Table,
    TableBody: RaftUi.TableBody,
    TableCell: RaftUi.TableCell,
    TableHead: RaftUi.TableHead,
    TableHeader: RaftUi.TableHeader,
    TableRow: RaftUi.TableRow,
    Tabs: RaftUi.Tabs,
    TabsList: RaftUi.TabsList,
    TabsPanel: RaftUi.TabsPanel,
    TabsTab: RaftUi.TabsTab,
    Textarea: RaftUi.Textarea,
  },
});

const HARNESS_ACTOR: ActorIdentity = {
  actorId: "eval_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

interface VerifyRequest {
  source: string;
  theme: "light" | "dark";
  useRaftComponents?: boolean;
  probeInteraction?: boolean;
  probeComms?: CommsExpectation;
}

interface VerifyResponse {
  mounted: boolean;
  errorText: string | null;
  diagnostics: readonly Diagnostic[];
  nodeCount: number;
  overflowIssues: string[];
  contrastIssues: ContrastIssue[];
  interactiveOk: boolean;
  interactionDetail: string;
  drafts: string[];
  sharedOps: number;
  triggeredWakes: number;
  stageAdvances: number;
  hasWakeRules: boolean;
}

declare global {
  interface Window {
    __verifySprout?: (req: VerifyRequest) => Promise<VerifyResponse>;
  }
}

let activeMount: ((req: VerifyRequest) => Promise<VerifyResponse>) | null = null;

function HarnessApp() {
  const [job, setJob] = useState<{
    id: number;
    req: VerifyRequest;
    resolve: (res: VerifyResponse) => void;
  } | null>(null);

  useEffect(() => {
    let seq = 0;
    activeMount = (req) =>
      new Promise<VerifyResponse>((resolve) => {
        setJob({ id: ++seq, req, resolve });
      });
    window.__verifySprout = (req) => activeMount!(req);
    return () => {
      activeMount = null;
      delete window.__verifySprout;
    };
  }, []);

  if (!job) return <div id="harness-idle">ready</div>;
  return <HarnessRunner key={job.id} jobId={job.id} req={job.req} onDone={job.resolve} />;
}

function HarnessRunner({
  jobId,
  req,
  onDone,
}: {
  jobId: number;
  req: VerifyRequest;
  onDone: (res: VerifyResponse) => void;
}) {
  const extracted = useMemo(() => extractSproutDeclaration(req.source), [req.source]);
  const declaration = extracted.ok ? extracted.declaration : null;
  const [storedSnapshot, setStoredSnapshot] = useState<SharedSnapshot | null>(null);
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const snapshotRef = useRef<SharedSnapshot | null>(null);
  snapshotRef.current = storedSnapshot;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: HARNESS_ACTOR.actorId,
      isAuthor: HARNESS_ACTOR.isAuthor,
      isAgent: HARNESS_ACTOR.isAgent,
    });
  }, [declaration, storedSnapshot]);

  useEffect(() => {
    let cancelled = false;
    const drafts: string[] = [];
    const accumulatedDiags: Diagnostic[] = [];
    const counters = { sharedOps: 0, wakes: 0, stageAdvances: 0 };

    (window as unknown as Record<string, unknown>).__jobCallbacks = {
      onDraft: (t: string) => drafts.push(t),
      onSharedOpResult: (opType: string, wakeCount: number) => {
        counters.sharedOps += 1;
        counters.wakes += wakeCount;
        if (opType === "advance") counters.stageAdvances += 1;
      },
      onDiagnostics: (ds: readonly Diagnostic[]) => {
        for (const d of ds) accumulatedDiags.push(d);
      },
    };

    const run = async () => {
      for (let i = 0; i < 60; i++) {
        await sleep(50);
        if (cancelled) return;
        const container = document.getElementById("harness-stage");
        if (
          container?.querySelector("[data-sprout-root] > *") ||
          container?.querySelector("[data-sprout-fallback]")
        ) {
          break;
        }
      }
      await sleep(80);
      if (cancelled) return;

      const stage = document.getElementById("harness-stage")!;
      const fallbackEl = stage.querySelector("[data-sprout-fallback]");
      const errorText = fallbackEl ? (fallbackEl.textContent?.trim() ?? "fallback") : null;
      const mounted = Boolean(stage.querySelector("[data-sprout-root] > *") && !fallbackEl);

      const { overflowIssues, contrastIssues } = mounted
        ? auditLayoutAndContrast(stage, req.theme)
        : { overflowIssues: [], contrastIssues: [] };

      let interactiveOk = false;
      let interactionDetail = "skipped";
      if (mounted && req.probeInteraction) {
        const res = await driveInteractions(stage, req.probeComms, () => ({
          drafts: drafts.length,
          sharedOps: counters.sharedOps,
          wakes: counters.wakes,
          stageAdvances: counters.stageAdvances,
        }));
        interactiveOk = res.ok;
        interactionDetail = res.detail;
      }

      const latestFrame = (window as unknown as Record<string, V2SurfaceFrame | null>).__latestFrame ?? null;
      onDone({
        mounted,
        errorText,
        diagnostics: accumulatedDiags,
        nodeCount: latestFrame?.stats.nodes ?? 0,
        overflowIssues,
        contrastIssues,
        interactiveOk,
        interactionDetail,
        drafts,
        sharedOps: counters.sharedOps,
        triggeredWakes: counters.wakes,
        stageAdvances: counters.stageAdvances,
        hasWakeRules: (declaration?.wake?.length ?? 0) > 0,
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [declaration, req, onDone]);

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__latestFrame = frame;
  }, [frame]);

  const bg = req.theme === "dark" ? "#0f172a" : "#ffffff";
  const fg = req.theme === "dark" ? "#f8fafc" : "#0f172a";

  return (
    <div
      id="harness-stage"
      style={{
        minHeight: "100vh",
        padding: 16,
        boxSizing: "border-box",
        background: bg,
        color: fg,
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div style={{ maxWidth: 780, margin: "0 auto" }}>
        <SproutView
          ref={viewRef}
          messageId={`harness_${jobId}`}
          source={req.source}
          components={req.useRaftComponents ? RAFT_UI_REGISTRY : EMPTY_COMPONENT_REGISTRY}
          actor={HARNESS_ACTOR}
          snapshot={viewerSnapshot}
          declaration={declaration}
          theme={req.theme}
          hydrateMode="eager"
          slowCardMs={0}
          confirmIrreversibleStage={false}
          onSharedOp={(wireOp: SharedOpRequest) => {
            if (!declaration) return;
            const base = snapshotRef.current ?? createInitialSnapshot(declaration.shared);
            const applied = applySharedOp(declaration.shared, base, wireOp, {
              actorId: HARNESS_ACTOR.actorId,
              isAuthor: HARNESS_ACTOR.isAuthor,
              isChannelMember: HARNESS_ACTOR.isChannelMember,
              isAgent: HARNESS_ACTOR.isAgent,
              timestamp: Date.now(),
              wakeRules: declaration.wake,
            });
            if (applied.ok) {
              setStoredSnapshot(applied.snapshot);
              const nextViewer = projectSnapshotForViewer(declaration.shared, applied.snapshot, {
                viewerId: HARNESS_ACTOR.actorId,
                isAuthor: HARNESS_ACTOR.isAuthor,
                isAgent: HARNESS_ACTOR.isAgent,
              });
              viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
              const cb = (window as unknown as Record<string, { onSharedOpResult?: (t: string, w: number) => void }>)
                .__jobCallbacks;
              cb?.onSharedOpResult?.(wireOp.op.type, applied.triggeredWakes.length);
            } else {
              viewRef.current?.rejectSharedOp(wireOp.opId, applied.code, applied.message, applied.conflict);
            }
          }}
          onDraft={(text) => {
            const cb = (window as unknown as Record<string, { onDraft?: (t: string) => void }>).__jobCallbacks;
            cb?.onDraft?.(text);
          }}
          onFrame={setFrame}
          onDiagnostics={(ds) => {
            const cb = (
              window as unknown as Record<string, { onDiagnostics?: (d: readonly Diagnostic[]) => void }>
            ).__jobCallbacks;
            cb?.onDiagnostics?.(ds);
          }}
        />
      </div>
    </div>
  );
}

const mountEl = document.getElementById("root")!;
createRoot(mountEl).render(
  <StrictMode>
    <HarnessApp />
  </StrictMode>,
);
