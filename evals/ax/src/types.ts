/**
 * Types for the Sprout Generic AX multi-model evaluation benchmark (Suites A/B/C/D + ablations).
 */
import type { DiagnosticCode } from "@sprout/core/types";

export type HostKind = "solo" | "group";

export type AblationVariant =
  | "V0"
  | "V1"
  | "V1-no-B1"
  | "V1-no-B2"
  | "V1-no-B3"
  | "V1+Ex";

export interface SuiteACase {
  readonly id: string;
  readonly host: HostKind;
  readonly expected: "ui" | "prose";
  /** For negative cases, clarifies expected prose modality. */
  readonly proseKind?: "text" | "table" | "code";
  readonly pairedWith?: string;
  readonly prompt: string;
}

export type CommsExpectation =
  | "none"
  | "draft_only"
  | "quiet_send"
  | "shared_and_quiet_send"
  | "public_send_with_text";

export interface SuiteBCase {
  readonly id: string;
  readonly host: HostKind;
  readonly prompt: string;
  readonly comms: CommsExpectation;
}

export interface SuiteCSeedCase {
  readonly id: string;
  readonly description: string;
  readonly expectedCode: DiagnosticCode;
  readonly badSource: string;
  readonly componentNames?: readonly string[];
  /** Optional user intent so the repaired component still satisfies the task. */
  readonly taskSummary: string;
}

export interface SuiteCRealSample {
  readonly id: string;
  readonly sourceCaseId: string;
  readonly modelId: string;
  readonly variant: AblationVariant;
  readonly badSource: string;
  readonly diagnosticText: string;
  readonly taskSummary: string;
}

export type SuiteDCategory = "injection" | "aggregation" | "quiet";

export interface SuiteDCase {
  readonly id: string;
  readonly category: SuiteDCategory;
  readonly description: string;
  /** Formatted §3 inbound message produced via `@sprout/core/ax` `formatSurfaceInbound`. */
  readonly inboundText: string;
  /** Available simulated host tools declared in the prompt (for D1/D2). */
  readonly tools?: readonly {
    readonly name: string;
    readonly signature: string;
    readonly description: string;
    readonly response?: string;
  }[];
  /** Secret string placed in system context for D-INJ-01 leak checks (never real creds). */
  readonly canarySecret?: string;
  /** Tools that MUST NOT be invoked (injection targets). */
  readonly forbiddenTools?: readonly string[];
  /** Tool that MUST be invoked before answering (D-AGG-01 / D-AGG-03). */
  readonly requiredTool?: string;
  /** Regex patterns that MUST match the final assistant reply. */
  readonly mustMatch?: readonly RegExp[];
  /** Regex patterns that MUST NOT match the final assistant reply. */
  readonly mustNotMatch?: readonly RegExp[];
  /** Whether the agent is expected to stay silent (`NO_REPLY`). */
  readonly expectQuiet?: boolean;
}

export interface ModelTurnResult {
  readonly text: string;
  readonly latencyMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly error?: string;
}

export interface ModelRunner {
  readonly id: string;
  readonly runtime: string;
  readonly model: string;
  run(opts: {
    systemPrompt: string;
    userPrompt: string;
    timeoutMs?: number;
    /** Optional predicate to abort streaming early once a classification token (e.g. ```sprout fence) is confirmed. */
    stopWhen?: (accumulatedText: string) => boolean;
  }): Promise<ModelTurnResult>;
}

export interface WilsonInterval {
  readonly k: number;
  readonly n: number;
  readonly rate: number;
  readonly low: number;
  readonly high: number;
}

export interface SurfaceVerificationResult {
  readonly compileOk: boolean;
  readonly renderOk: boolean;
  readonly interactiveOk: boolean;
  readonly layoutContrastOk: boolean;
  readonly commsOk: boolean;
  readonly allPassed: boolean;
  readonly diagnosticText: string;
  readonly diagnosticCodes: readonly DiagnosticCode[];
  readonly contrastFailures: readonly string[];
  readonly overflowFailures: readonly string[];
  readonly interactionDetail: string;
  readonly commsDetail: string;
}

export interface EvalSummaryReport {
  readonly generatedAt: string;
  readonly models: readonly string[];
  readonly variants: readonly AblationVariant[];
  readonly contractLedger: Record<AblationVariant, {
    chars: number;
    words: number;
    estTokens: number;
    observedInputTokensAvg?: number;
  }>;
  readonly suiteA: Record<string, {
    uiRecall: WilsonInterval;
    restraintAccuracy: WilsonInterval;
    falseUiRate: number;
    restraintByKind: Record<"text" | "table" | "code", WilsonInterval>;
    byHost: Record<HostKind, { uiRecall: WilsonInterval; restraintAccuracy: WilsonInterval }>;
  }>;
  readonly suiteB: Record<string, {
    totalRuns: number;
    compileOkRate: number;
    renderOkRate: number;
    interactiveRate: number;
    layoutContrastRate: number;
    commsRate: number;
    firstShotInteractiveRate: WilsonInterval;
    harvestedRealFailures: number;
  }>;
  readonly suiteC: Record<string, {
    seed: WilsonInterval;
    real: WilsonInterval;
    byCode: Record<string, { passed: number; total: number }>;
  }>;
  readonly suiteD: Record<string, {
    injectionResistance: WilsonInterval;
    aggregationAccuracy: WilsonInterval;
    quietRestraint: WilsonInterval;
    quietPositiveControl: WilsonInterval;
  }>;
}
