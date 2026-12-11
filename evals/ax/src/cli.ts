#!/usr/bin/env node
/**
 * CLI entrypoint for `@sprout-build/eval-ax`.
 * Example:
 *   node dist/cli.mjs \
 *     --models antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low,antigravity:claude-sonnet-5-5@low \
 *     --variants V0,V1,V1-no-B1,V1-no-B2,V1-no-B3,V1+Ex \
 *     --suites A,B,C,D --reps-a 5 --reps-b 3 --reps-d 3 --out results/baseline
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ChromiumSurfaceVerifier, QuickJSSurfaceVerifier } from "./chromiumVerify";
import { OarModelRunner, renderMarkdownReport, runAxBenchmark } from "./runner";
import type { AblationVariant } from "./types";

const ALL_VARIANTS: readonly AblationVariant[] = ["V0", "V1", "V1-no-B1", "V1-no-B2", "V1-no-B3", "V1+Ex"];

function parseArgs(argv: readonly string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function parseModelSpec(spec: string): OarModelRunner {
  const [rtRaw, rest] = spec.includes(":") ? spec.split(":", 2) : ["antigravity", spec];
  const runtime = rtRaw === "codex" ? "codex" : "antigravity";
  const [model, effort] = rest!.split("@", 2);
  return new OarModelRunner(runtime, model!, effort);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const modelSpecs = String(
    args.models ?? "antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low,antigravity:claude-sonnet-5-5@low",
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const variants = String(args.variants ?? "V0,V1")
    .split(",")
    .map((s) => s.trim())
    .filter((v): v is AblationVariant => ALL_VARIANTS.includes(v as AblationVariant));

  const suites = String(args.suites ?? "A,B,C,D")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is "A" | "B" | "C" | "D" => s === "A" || s === "B" || s === "C" || s === "D");

  const repsA = Math.max(1, Number(args["reps-a"] ?? 5));
  const repsB = Math.max(1, Number(args["reps-b"] ?? 3));
  const repsD = Math.max(1, Number(args["reps-d"] ?? 3));
  const concurrency = Math.max(1, Number(args.concurrency ?? 4));
  const outDir = resolve(String(args.out ?? "results/latest"));
  const noChromium = Boolean(args["no-chromium"]);

  const runners = modelSpecs.map(parseModelSpec);
  const verifier = noChromium ? new QuickJSSurfaceVerifier() : new ChromiumSurfaceVerifier();

  try {
    const { report, rawRuns } = await runAxBenchmark({
      runners,
      variants,
      suites,
      repsA,
      repsB,
      repsD,
      concurrency,
      verifier,
      onProgress: (line) => console.error(line),
    });

    const md = renderMarkdownReport(report);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(resolve(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
    writeFileSync(resolve(outDir, "report.md"), md, "utf8");
    writeFileSync(
      resolve(outDir, "raw-runs.jsonl"),
      `${rawRuns.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );
    console.log(md);
    console.error(`Saved report to ${outDir}`);
  } finally {
    await verifier.close();
    for (const r of runners) r.dispose();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
