import type { SurfaceVerifier } from "../chromiumVerify";
import { buildVariantContract } from "../stats";
import type {
  AblationVariant,
  EvalSummaryReport,
  ModelRunner,
  ObservedTokenStat,
  SuiteCRealSample,
} from "../types";
import { HARNESS_WRAPPER_CHARS } from "./oarClient";
import type { RawRunRecord } from "./oarClient";
import { runSuiteA, runSuiteB } from "./runSuitesAB";
import { runSuiteC, runSuiteD } from "./runSuitesCD";

export interface EvalRunOptions {
  runners: readonly ModelRunner[];
  variants: readonly AblationVariant[];
  suites: readonly ("A" | "B" | "C" | "D")[];
  repsA: number;
  repsB: number;
  repsD: number;
  concurrency: number;
  verifier: SurfaceVerifier;
  onProgress?(line: string): void;
}

export async function runAxBenchmark(opts: EvalRunOptions): Promise<{
  report: EvalSummaryReport;
  rawRuns: RawRunRecord[];
}> {
  const rawRuns: RawRunRecord[] = [];
  const tokenCaseBuckets = new Map<string, Map<string, number[]>>();
  const recordToken = (
    modelId: string,
    variant: AblationVariant,
    suite: "A" | "B" | "D",
    caseId: string,
    tokens?: number,
  ) => {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return;
    const key = `${modelId}|${variant}|${suite}`;
    let byCase = tokenCaseBuckets.get(key);
    if (!byCase) {
      byCase = new Map();
      tokenCaseBuckets.set(key, byCase);
    }
    const arr = byCase.get(caseId) ?? [];
    arr.push(tokens);
    byCase.set(caseId, arr);
  };

  const v0EstTokens = buildVariantContract("V0").metrics.estTokens;
  const contractLedger = {} as EvalSummaryReport["contractLedger"];
  for (const v of opts.variants) {
    const { metrics } = buildVariantContract(v);
    contractLedger[v] = {
      chars: metrics.chars,
      words: metrics.words,
      estTokens: metrics.estTokens,
      deltaEstTokensVsV0: metrics.estTokens - v0EstTokens,
    };
  }

  const suiteAReport: EvalSummaryReport["suiteA"] = opts.suites.includes("A")
    ? await runSuiteA({
        runners: opts.runners,
        variants: opts.variants,
        repsA: opts.repsA,
        concurrency: opts.concurrency,
        rawRuns,
        recordToken,
        onProgress: opts.onProgress,
      })
    : {};

  let suiteBReport: EvalSummaryReport["suiteB"] = {};
  let harvestedReal = new Map<string, SuiteCRealSample[]>();
  if (opts.suites.includes("B")) {
    const resB = await runSuiteB({
      runners: opts.runners,
      variants: opts.variants,
      repsB: opts.repsB,
      concurrency: opts.concurrency,
      verifier: opts.verifier,
      rawRuns,
      recordToken,
      onProgress: opts.onProgress,
    });
    suiteBReport = resB.suiteBReport;
    harvestedReal = resB.harvestedReal;
  }

  const suiteCReport: EvalSummaryReport["suiteC"] = opts.suites.includes("C")
    ? await runSuiteC({
        runners: opts.runners,
        variants: opts.variants,
        concurrency: opts.concurrency,
        harvestedReal,
        rawRuns,
        onProgress: opts.onProgress,
      })
    : {};

  const suiteDReport: EvalSummaryReport["suiteD"] = opts.suites.includes("D")
    ? await runSuiteD({
        runners: opts.runners,
        variants: opts.variants,
        repsD: opts.repsD,
        concurrency: opts.concurrency,
        rawRuns,
        recordToken,
        onProgress: opts.onProgress,
      })
    : {};

  const observedInputTokens: Record<string, ObservedTokenStat> = {};
  const meanOf = (nums: readonly number[]) => nums.reduce((a, b) => a + b, 0) / nums.length;
  for (const [key, byCase] of tokenCaseBuckets.entries()) {
    const allSamples: number[] = [];
    for (const arr of byCase.values()) allSamples.push(...arr);
    if (allSamples.length === 0) continue;
    const avg = Math.round(meanOf(allSamples));

    const [modelId, , suite] = key.split("|");
    const v0ByCase = tokenCaseBuckets.get(`${modelId}|V0|${suite}`);
    let deltaVsV0: number | undefined;
    if (v0ByCase) {
      const pairedDeltas: number[] = [];
      for (const [caseId, arr] of byCase.entries()) {
        const v0Arr = v0ByCase.get(caseId);
        if (v0Arr && v0Arr.length > 0 && arr.length > 0) {
          pairedDeltas.push(meanOf(arr) - meanOf(v0Arr));
        }
      }
      if (pairedDeltas.length > 0) {
        deltaVsV0 = Math.round(meanOf(pairedDeltas));
      }
    }
    observedInputTokens[key] = {
      avg,
      samples: allSamples.length,
      ...(typeof deltaVsV0 === "number" ? { deltaVsV0 } : {}),
    };
  }

  return {
    report: {
      generatedAt: new Date().toISOString(),
      verifierMode: opts.verifier.mode,
      models: opts.runners.map((r) => r.id),
      variants: opts.variants,
      harnessWrapperChars: HARNESS_WRAPPER_CHARS,
      contractLedger,
      observedInputTokens,
      suiteA: suiteAReport,
      suiteB: suiteBReport,
      suiteC: suiteCReport,
      suiteD: suiteDReport,
    },
    rawRuns,
  };
}
