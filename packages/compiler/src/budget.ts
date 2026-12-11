/**
 * Strictly deterministic, counting-only compile budgets for `@sprout-build/compiler`.
 *
 * No wall-clock (`Date.now()` / `performance.now()`) checks are ever used, so identical
 * source always produces identical results regardless of CPU speed or host load.
 */
export const MAX_SOURCE_BYTES = 512_000;
export const MAX_OUTPUT_CHARS = 2_097_152;

export interface CompileStrictOptions {
  /** Deterministic parser backtracking limit (defaults to `min(16_000, max(4_000, floor(source.length / 16)))`). */
  readonly maxRestores?: number;
  /** Deterministic parser token-work limit (defaults to `max(80_000, source.length * 4)`). */
  readonly maxTokens?: number;
  /** Deterministic lexer/scanner character-work limit (defaults to `max(1_000_000, source.length * 16)`). */
  readonly maxChars?: number;
  /** Deterministic emit/analysis work limit (defaults to `max(120_000, source.length * 4)`). */
  readonly maxTransformSteps?: number;
  /** Deterministic compiled output-size limit in chars (defaults to `min(2_097_152, max(64_000, source.length * 6))`). */
  readonly maxOutputChars?: number;
}

export interface ResolvedCompileBudget {
  readonly maxRestores: number;
  readonly maxTokens: number;
  readonly maxChars: number;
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
  chars: number;
  transformSteps: number;
  outputChars: number;
  readonly maxRestores: number;
  readonly maxTokens: number;
  readonly maxChars: number;
  readonly maxTransformSteps: number;
  readonly maxOutputChars: number;
}

let activeBudget: ActiveBudget | null = null;

/** Fast UTF-8 byte length check (avoids allocating Buffer/TextEncoder on hot paths). */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function isSourceOverLimit(source: string): boolean {
  // Fast path: UTF-8 length is always >= source.length and <= source.length * 3.
  if (source.length > MAX_SOURCE_BYTES) return true;
  if (source.length * 3 <= MAX_SOURCE_BYTES) return false;
  return utf8ByteLength(source) > MAX_SOURCE_BYTES;
}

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
      : Math.min(32_000, Math.max(4_000, Math.floor(len / 8)));
  const maxTokens =
    typeof opts.maxTokens === "number" &&
    Number.isFinite(opts.maxTokens) &&
    opts.maxTokens > 0
      ? Math.floor(opts.maxTokens)
      : Math.max(80_000, len * 4);
  const maxChars =
    typeof opts.maxChars === "number" &&
    Number.isFinite(opts.maxChars) &&
    opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : Math.max(1_000_000, len * 16);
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
  return { maxRestores, maxTokens, maxChars, maxTransformSteps, maxOutputChars };
}

export function checkRestore(): void {
  if (activeBudget === null) return;
  if (++activeBudget.restores > activeBudget.maxRestores) {
    throw new SproutCompileBudgetError(
      `Sprout compile budget exceeded: parser backtracking limit (${activeBudget.maxRestores}).`,
    );
  }
}

export function checkToken(): void {
  if (activeBudget === null) return;
  if (++activeBudget.tokens > activeBudget.maxTokens) {
    throw new SproutCompileBudgetError(
      `Sprout compile budget exceeded: parser token work limit (${activeBudget.maxTokens}).`,
    );
  }
}

export function checkChars(delta: number): void {
  if (activeBudget === null || delta <= 0) return;
  activeBudget.chars += delta;
  if (activeBudget.chars > activeBudget.maxChars) {
    throw new SproutCompileBudgetError(
      `Sprout compile budget exceeded: lexer character scan limit (${activeBudget.maxChars}).`,
    );
  }
}

export function checkTransformStep(steps = 1): void {
  if (activeBudget === null) return;
  activeBudget.transformSteps += steps;
  if (activeBudget.transformSteps > activeBudget.maxTransformSteps) {
    throw new SproutCompileBudgetError(
      `Sprout compile budget exceeded: transform work limit (${activeBudget.maxTransformSteps}).`,
    );
  }
}

export function checkOutput(delta: number): void {
  if (activeBudget === null || delta <= 0) return;
  activeBudget.outputChars += delta;
  if (activeBudget.outputChars > activeBudget.maxOutputChars) {
    throw new SproutCompileBudgetError(
      `Sprout compile budget exceeded: output size limit (${activeBudget.maxOutputChars} chars).`,
    );
  }
}

export function getOutputChars(): number {
  return activeBudget ? activeBudget.outputChars : 0;
}

export function setOutputChars(value: number): void {
  if (activeBudget !== null && value >= 0) {
    activeBudget.outputChars = value;
  }
}

export function runWithCompileBudget<T>(budget: ResolvedCompileBudget, fn: () => T): T {
  const prev = activeBudget;
  activeBudget = {
    restores: 0,
    tokens: 0,
    chars: 0,
    transformSteps: 0,
    outputChars: 0,
    maxRestores: budget.maxRestores,
    maxTokens: budget.maxTokens,
    maxChars: budget.maxChars,
    maxTransformSteps: budget.maxTransformSteps,
    maxOutputChars: budget.maxOutputChars,
  };
  try {
    return fn();
  } finally {
    activeBudget = prev;
  }
}
