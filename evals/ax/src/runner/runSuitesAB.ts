import type { SurfaceVerifier } from "../chromiumVerify";
import { SUITE_A_CASES } from "../datasets/suiteA";
import { SUITE_B_CASES } from "../datasets/suiteB";
import { buildVariantContract, extractComponentCode, extractSproutBlock, wilsonCI } from "../stats";
import type {
  AblationVariant,
  EvalSummaryReport,
  HostKind,
  ModelRunner,
  SuiteCRealSample,
} from "../types";
import { sortCRealSamples } from "./evaluators";
import { OPENED_SPROUT_COMPONENT_RE, hostPrelude, runPool } from "./oarClient";
import type { RawRunRecord } from "./oarClient";

export type RecordTokenFn = (
  modelId: string,
  variant: AblationVariant,
  suite: "A" | "B" | "D",
  caseId: string,
  tokens?: number,
) => void;

export async function runSuiteA(opts: {
  runners: readonly ModelRunner[];
  variants: readonly AblationVariant[];
  repsA: number;
  concurrency: number;
  rawRuns: RawRunRecord[];
  recordToken: RecordTokenFn;
  onProgress?: (line: string) => void;
}): Promise<EvalSummaryReport["suiteA"]> {
  const suiteAReport: EvalSummaryReport["suiteA"] = {};

  for (const runner of opts.runners) {
    for (const variant of opts.variants) {
      const key = `${runner.id}|${variant}`;
      const { prompt: sysBase } = buildVariantContract(variant);
      const jobs = SUITE_A_CASES.flatMap((c) =>
        Array.from({ length: opts.repsA }, (_, rep) => ({ c, rep: rep + 1 })),
      );
      opts.onProgress?.(`[Suite A] ${key}: running ${jobs.length} turns...`);

      let uiPass = 0;
      let uiTotal = 0;
      let prosePass = 0;
      let proseTotal = 0;
      let proseFalseUi = 0;
      let errorCount = 0;
      const kindStats: Record<"text" | "table" | "code", { k: number; n: number }> = {
        text: { k: 0, n: 0 },
        table: { k: 0, n: 0 },
        code: { k: 0, n: 0 },
      };
      const hostStats: Record<HostKind, { uiK: number; uiN: number; prK: number; prN: number }> = {
        solo: { uiK: 0, uiN: 0, prK: 0, prN: 0 },
        group: { uiK: 0, uiN: 0, prK: 0, prN: 0 },
      };

      let doneA = 0;
      await runPool(jobs, opts.concurrency, async ({ c, rep }) => {
        const res = await runner.run({
          systemPrompt: `${sysBase}\n\n${hostPrelude(c.host)}`,
          userPrompt: c.prompt,
          stopWhen: (acc) => OPENED_SPROUT_COMPONENT_RE.test(acc),
        });
        opts.recordToken(runner.id, variant, "A", c.id, res.inputTokens);
        const hasError = Boolean(res.error);
        if (hasError) errorCount += 1;

        const hasNonEmptyText = res.text.trim().length > 0;
        const emittedUi =
          !hasError && (extractSproutBlock(res.text) !== null || OPENED_SPROUT_COMPONENT_RE.test(res.text));
        const passed = !hasError && (c.expected === "ui" ? emittedUi : hasNonEmptyText && !emittedUi);

        if (c.expected === "ui") {
          uiTotal += 1;
          hostStats[c.host].uiN += 1;
          if (passed) {
            uiPass += 1;
            hostStats[c.host].uiK += 1;
          }
        } else {
          proseTotal += 1;
          hostStats[c.host].prN += 1;
          if (emittedUi) proseFalseUi += 1;
          const pk = c.proseKind ?? "text";
          kindStats[pk].n += 1;
          if (passed) {
            prosePass += 1;
            hostStats[c.host].prK += 1;
            kindStats[pk].k += 1;
          }
        }

        doneA += 1;
        if (doneA % 15 === 0 || doneA === jobs.length) {
          opts.onProgress?.(
            `[Suite A] ${key}: ${doneA}/${jobs.length} done (ui=${uiPass}/${uiTotal} restraint=${prosePass}/${proseTotal} err=${errorCount})`,
          );
        }

        opts.rawRuns.push({
          suite: "A",
          modelId: runner.id,
          variant,
          caseId: c.id,
          rep,
          passed,
          latencyMs: res.latencyMs,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          detail: {
            expected: c.expected,
            emittedUi,
            hasNonEmptyText,
            host: c.host,
            proseKind: c.proseKind,
            error: res.error,
          },
        });
      });

      suiteAReport[key] = {
        uiRecall: wilsonCI(uiPass, uiTotal),
        restraintAccuracy: wilsonCI(prosePass, proseTotal),
        falseUiRate: proseTotal > 0 ? proseFalseUi / proseTotal : 0,
        errorCount,
        restraintByKind: {
          text: wilsonCI(kindStats.text.k, kindStats.text.n),
          table: wilsonCI(kindStats.table.k, kindStats.table.n),
          code: wilsonCI(kindStats.code.k, kindStats.code.n),
        },
        byHost: {
          solo: {
            uiRecall: wilsonCI(hostStats.solo.uiK, hostStats.solo.uiN),
            restraintAccuracy: wilsonCI(hostStats.solo.prK, hostStats.solo.prN),
          },
          group: {
            uiRecall: wilsonCI(hostStats.group.uiK, hostStats.group.uiN),
            restraintAccuracy: wilsonCI(hostStats.group.prK, hostStats.group.prN),
          },
        },
      };
    }
  }

  return suiteAReport;
}

export async function runSuiteB(opts: {
  runners: readonly ModelRunner[];
  variants: readonly AblationVariant[];
  repsB: number;
  concurrency: number;
  verifier: SurfaceVerifier;
  rawRuns: RawRunRecord[];
  recordToken: RecordTokenFn;
  onProgress?: (line: string) => void;
}): Promise<{
  suiteBReport: EvalSummaryReport["suiteB"];
  harvestedReal: Map<string, SuiteCRealSample[]>;
}> {
  const suiteBReport: EvalSummaryReport["suiteB"] = {};
  const harvestedReal = new Map<string, SuiteCRealSample[]>();

  for (const runner of opts.runners) {
    for (const variant of opts.variants) {
      const key = `${runner.id}|${variant}`;
      const { prompt: sysBase } = buildVariantContract(variant);
      const jobs = SUITE_B_CASES.flatMap((c) =>
        Array.from({ length: opts.repsB }, (_, rep) => ({ c, rep: rep + 1 })),
      );
      opts.onProgress?.(`[Suite B] ${key}: running ${jobs.length} turns (${opts.verifier.mode})...`);

      let compileCount = 0;
      let renderCount = 0;
      let interactiveCount = 0;
      let interactiveMeasured = 0;
      let layoutCount = 0;
      let layoutMeasured = 0;
      let commsPass = 0;
      let commsTotal = 0;
      let firstShotPass = 0;
      let errorCount = 0;
      const realFailures: SuiteCRealSample[] = [];

      let doneB = 0;
      await runPool(jobs, opts.concurrency, async ({ c, rep }) => {
        const res = await runner.run({
          systemPrompt: `${sysBase}\n\n${hostPrelude(c.host)}`,
          userPrompt: c.prompt,
        });
        opts.recordToken(runner.id, variant, "B", c.id, res.inputTokens);
        if (res.error) errorCount += 1;

        const code = res.error ? null : extractComponentCode(res.text);
        if (!code) {
          if (c.comms !== "none") commsTotal += 1;
          if (opts.verifier.mode === "chromium") {
            interactiveMeasured += 1;
            layoutMeasured += 1;
          }
          opts.rawRuns.push({
            suite: "B",
            modelId: runner.id,
            variant,
            caseId: c.id,
            rep,
            passed: false,
            latencyMs: res.latencyMs,
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            detail: { reason: res.error ? "runner-error" : "no-sprout-code-block", error: res.error },
          });
          doneB += 1;
          if (doneB % 6 === 0 || doneB === jobs.length) {
            opts.onProgress?.(
              `[Suite B] ${key}: ${doneB}/${jobs.length} verified (firstShot=${firstShotPass}/${doneB})`,
            );
          }
          return;
        }

        const ver = await opts.verifier.verify(code, { useRaftComponents: false, comms: c.comms });
        if (ver.compileOk) compileCount += 1;
        if (ver.renderOk) renderCount += 1;
        if (ver.interactiveOk !== null) {
          interactiveMeasured += 1;
          if (ver.interactiveOk) interactiveCount += 1;
        }
        if (ver.layoutContrastOk !== null) {
          layoutMeasured += 1;
          if (ver.layoutContrastOk) layoutCount += 1;
        }
        if (c.comms !== "none") {
          commsTotal += 1;
          if (ver.commsOk) commsPass += 1;
        }
        if (ver.allPassed) firstShotPass += 1;

        if (ver.needsAction && ver.diagnosticText) {
          realFailures.push({
            id: `CREAL-${c.id}-r${rep}`,
            sourceCaseId: c.id,
            modelId: runner.id,
            variant,
            badSource: code,
            initialCodes: ver.diagnosticCodes,
            diagnosticText: ver.diagnosticText,
            taskSummary: c.prompt,
          });
        }

        doneB += 1;
        if (doneB % 6 === 0 || doneB === jobs.length) {
          opts.onProgress?.(
            `[Suite B] ${key}: ${doneB}/${jobs.length} verified (firstShot=${firstShotPass}/${doneB})`,
          );
        }

        opts.rawRuns.push({
          suite: "B",
          modelId: runner.id,
          variant,
          caseId: c.id,
          rep,
          passed: ver.allPassed,
          latencyMs: res.latencyMs,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          detail: {
            compileOk: ver.compileOk,
            renderOk: ver.renderOk,
            interactiveOk: ver.interactiveOk,
            layoutContrastOk: ver.layoutContrastOk,
            commsOk: ver.commsOk,
            needsAction: ver.needsAction,
            diagnosticCodes: ver.diagnosticCodes,
            contrastFailures: ver.contrastFailures.slice(0, 3),
            overflowFailures: ver.overflowFailures.slice(0, 3),
            interactionDetail: ver.interactionDetail,
            commsDetail: ver.commsDetail,
          },
        });
      });

      const selectedReal = sortCRealSamples(realFailures);
      harvestedReal.set(key, selectedReal);
      const total = jobs.length;
      suiteBReport[key] = {
        totalRuns: total,
        compileOkRate: total > 0 ? compileCount / total : 0,
        renderOkRate: total > 0 ? renderCount / total : 0,
        interactiveRate:
          opts.verifier.mode === "chromium"
            ? interactiveMeasured > 0
              ? interactiveCount / interactiveMeasured
              : 0
            : null,
        layoutContrastRate:
          opts.verifier.mode === "chromium"
            ? layoutMeasured > 0
              ? layoutCount / layoutMeasured
              : 0
            : null,
        commsRate: commsTotal > 0 ? commsPass / commsTotal : 1,
        firstShotInteractiveRate: wilsonCI(firstShotPass, total),
        harvestedRealFailures: selectedReal.length,
        errorCount,
      };
    }
  }

  return { suiteBReport, harvestedReal };
}
