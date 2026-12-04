declare module "#sucrase-budget" {
  export interface CompileBudget {
    readonly maxRestores: number;
    readonly maxTokens: number;
    readonly maxTransformSteps: number;
    readonly maxOutputChars: number;
  }

  export class SproutCompileBudgetError extends RangeError {
    readonly code: "COMPILE_BUDGET_EXCEEDED";
  }

  export function transformWithBudget(
    source: string,
    options: {
      transforms: ("typescript" | "jsx" | "imports")[];
      jsxRuntime?: "classic" | "automatic" | "preserve";
      jsxPragma?: string;
      jsxFragmentPragma?: string;
      production?: boolean;
      disableESTransforms?: boolean;
      keepUnusedImports?: boolean;
    },
    budget: CompileBudget,
  ): { code: string };
}
