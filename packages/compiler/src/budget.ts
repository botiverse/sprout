/**
 * Strictly deterministic, counting-only compile budgets for `@sprout/compiler`.
 *
 * No wall-clock (`Date.now()` / `performance.now()`) checks are ever used, so identical
 * source always produces identical results regardless of CPU speed or host load.
 */
export const MAX_SOURCE_BYTES = 512_000;
export const MAX_OUTPUT_CHARS = 2_097_152;

export interface CompileStrictOptions {
  /** Deterministic parser backtracking limit (defaults to `max(4_000, floor(source.length / 4))`). */
  readonly maxRestores?: number;
  /** Deterministic parser token-work limit (defaults to `max(80_000, source.length * 4)`). */
  readonly maxTokens?: number;
  /** Deterministic emit/analysis work limit (defaults to `max(120_000, source.length * 4)`). */
  readonly maxTransformSteps?: number;
  /** Deterministic compiled output-size limit in chars (defaults to `min(2_097_152, max(64_000, source.length * 6))`). */
  readonly maxOutputChars?: number;
}

export interface ResolvedCompileBudget {
  readonly maxRestores: number;
  readonly maxTokens: number;
  readonly maxTransformSteps: number;
  readonly maxOutputChars: number;
}

export class SproutCompileBudgetError extends RangeError {
  readonly code = "COMPILE_BUDGET_EXCEEDED" as const;

  constructor(message: string) {
    super(message);
    this.name = "SproutCompileBudgetError";
  }
}

export function isCompileBudgetError(err: unknown): boolean {
  return (
    err instanceof RangeError &&
    (err as { code?: unknown }).code === "COMPILE_BUDGET_EXCEEDED"
  );
}

interface ActiveBudget {
  restores: number;
  tokens: number;
  transformSteps: number;
  outputChars: number;
  readonly maxRestores: number;
  readonly maxTokens: number;
  readonly maxTransformSteps: number;
  readonly maxOutputChars: number;
}

let activeBudget: ActiveBudget | null = null;

export function resolveCompileBudget(
  sourceLength: number,
  opts: CompileStrictOptions = {},
): ResolvedCompileBudget {
  const len = Math.max(0, Math.floor(sourceLength));
  const maxRestores =
    typeof opts.maxRestores === "number" &&
    Number.isFinite(opts.maxRestores) &&
    opts.maxRestores > 0
      ? Math.floor(opts.maxRestores)
      : Math.max(4_000, Math.floor(len / 4));
  const maxTokens =
    typeof opts.maxTokens === "number" &&
    Number.isFinite(opts.maxTokens) &&
    opts.maxTokens > 0
      ? Math.floor(opts.maxTokens)
      : Math.max(80_000, len * 4);
  const maxTransformSteps =
    typeof opts.maxTransformSteps === "number" &&
    Number.isFinite(opts.maxTransformSteps) &&
    opts.maxTransformSteps > 0
      ? Math.floor(opts.maxTransformSteps)
      : Math.max(120_000, len * 4);
  const maxOutputChars =
    typeof opts.maxOutputChars === "number" &&
    Number.isFinite(opts.maxOutputChars) &&
    opts.maxOutputChars > 0
      ? Math.floor(opts.maxOutputChars)
      : Math.min(MAX_OUTPUT_CHARS, Math.max(64_000, len * 6));
  return { maxRestores, maxTokens, maxTransformSteps, maxOutputChars };
}

export function checkRestore(): void {
  if (activeBudget === null) return;
  if (++activeBudget.restores > activeBudget.maxRestores) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser backtracking limit).",
    );
  }
}

export function checkToken(): void {
  if (activeBudget === null) return;
  if (++activeBudget.tokens > activeBudget.maxTokens) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser token work limit).",
    );
  }
}

export function checkTransformStep(steps = 1): void {
  if (activeBudget === null) return;
  activeBudget.transformSteps += steps;
  if (activeBudget.transformSteps > activeBudget.maxTransformSteps) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (transform work limit).",
    );
  }
}

export function checkOutput(delta: number): void {
  if (activeBudget === null || delta <= 0) return;
  activeBudget.outputChars += delta;
  if (activeBudget.outputChars > activeBudget.maxOutputChars) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (output size limit).",
    );
  }
}

export function runWithCompileBudget<T>(budget: ResolvedCompileBudget, fn: () => T): T {
  const prev = activeBudget;
  activeBudget = {
    restores: 0,
    tokens: 0,
    transformSteps: 0,
    outputChars: 0,
    maxRestores: budget.maxRestores,
    maxTokens: budget.maxTokens,
    maxTransformSteps: budget.maxTransformSteps,
    maxOutputChars: budget.maxOutputChars,
  };
  try {
    return fn();
  } finally {
    activeBudget = prev;
  }
}
