import { MAX_STAGES } from "../constants.js";
import type { SchemaDiagnostic, SchemaValidationResult, SharedSchema, StageStateSpec } from "../types.js";
import { checkAllowedKeys, hasForbiddenUnicode, isPlainObject } from "../value.js";
import { VALID_OPS_BY_KIND, WAKE_ADVANCE_KEYS, WAKE_OP_KEYS } from "./validateShared.js";

/**
 * Resolves the target stage state key for an `on: "advance"` wake rule.
 * When `rule.state` is omitted, succeeds only if the schema has exactly one `stage` state.
 */
export function resolveAdvanceWakeState(schema: SharedSchema, explicitState?: string): string | null {
  if (explicitState !== undefined) {
    if (!Object.hasOwn(schema, explicitState)) return null;
    return schema[explicitState]!.kind === "stage" ? explicitState : null;
  }
  const stageKeys = Object.entries(schema)
    .filter(([, spec]) => spec.kind === "stage")
    .map(([k]) => k);
  return stageKeys.length === 1 ? stageKeys[0]! : null;
}

export function validateWakeRules(
  schema: SharedSchema,
  rawWake: unknown,
): SchemaValidationResult {
  if (rawWake === undefined) {
    return { ok: true, diagnostics: [] };
  }
  const diagnostics: SchemaDiagnostic[] = [];
  if (!isPlainObject(schema)) {
    return {
      ok: false,
      diagnostics: [
        { path: "shared", code: "INVALID_SCHEMA_ROOT", message: "Schema must be a plain object." },
      ],
    };
  }
  if (!Array.isArray(rawWake)) {
    return {
      ok: false,
      diagnostics: [
        { path: "wake", code: "INVALID_WAKE_RULES", message: "`wake` must be an array of wake rules." },
      ],
    };
  }
  if (rawWake.length > 16) {
    diagnostics.push({
      path: "wake",
      code: "TOO_MANY_WAKE_RULES",
      message: "At most 16 wake rules are allowed.",
    });
  }

  for (let i = 0; i < rawWake.length; i++) {
    const rule = rawWake[i];
    const path = `wake[${i}]`;
    if (!isPlainObject(rule)) {
      diagnostics.push({
        path,
        code: "INVALID_WAKE_RULE",
        message: "Wake rule must be a plain object.",
      });
      continue;
    }

    if (rule.on === "advance") {
      checkAllowedKeys(rule, WAKE_ADVANCE_KEYS, path, diagnostics);
      if (rule.state !== undefined && typeof rule.state !== "string") {
        diagnostics.push({
          path: `${path}.state`,
          code: "INVALID_WAKE_RULE",
          message: "Wake rule `state` must be a string when specified.",
        });
        continue;
      }
      const stageKey = resolveAdvanceWakeState(schema, rule.state as string | undefined);
      if (!stageKey) {
        diagnostics.push({
          path,
          code: "INVALID_WAKE_RULE",
          message:
            rule.state !== undefined
              ? `Wake rule \`on: "advance"\` requires "${String(rule.state)}" to be a declared stage state.`
              : 'Wake rule `on: "advance"` without `state` requires exactly one declared stage state.',
        });
        continue;
      }
      const targetSpec = schema[stageKey] as StageStateSpec;
      const targets = Array.isArray(rule.to)
        ? rule.to
        : typeof rule.to === "string"
          ? [rule.to]
          : null;
      if (
        !targets ||
        targets.length === 0 ||
        targets.length > MAX_STAGES ||
        new Set(targets).size !== targets.length ||
        targets.some((t) => typeof t !== "string" || !targetSpec.stages.includes(t))
      ) {
        diagnostics.push({
          path: `${path}.to`,
          code: "INVALID_WAKE_RULE",
          message: "Wake rule `to` must reference unique declared stage name(s).",
        });
      }
    } else if (rule.on === "op") {
      checkAllowedKeys(rule, WAKE_OP_KEYS, path, diagnostics);
      if (typeof rule.state !== "string" || !Object.hasOwn(schema, rule.state)) {
        diagnostics.push({
          path: `${path}.state`,
          code: "INVALID_WAKE_RULE",
          message: 'Wake rule `on: "op"` must reference a declared shared state.',
        });
        continue;
      }
      if (rule.op !== undefined) {
        const stateSpec = schema[rule.state]!;
        const validOps = VALID_OPS_BY_KIND[stateSpec.kind];
        if (typeof rule.op !== "string" || hasForbiddenUnicode(rule.op) || !validOps.has(rule.op)) {
          diagnostics.push({
            path: `${path}.op`,
            code: "INVALID_WAKE_RULE",
            message: `Wake rule \`op\` "${String(rule.op)}" is not valid for state kind "${stateSpec.kind}".`,
          });
        }
      }
    } else {
      diagnostics.push({
        path: `${path}.on`,
        code: "INVALID_WAKE_RULE",
        message: 'Wake rule `on` must be "advance" or "op".',
      });
    }
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

