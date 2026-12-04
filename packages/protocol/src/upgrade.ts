import { DEFAULT_MAX_COLLECTION_ITEMS } from "./constants.js";
import { isTransitionIrreversible, validateSharedSchema } from "./schema.js";
import type {
  CounterStateSpec,
  FieldStateSpec,
  ListStateSpec,
  PerUserStateSpec,
  ReadRule,
  SchemaDiagnostic,
  SchemaValidationResult,
  SetStateSpec,
  SharedSchema,
  StageStateSpec,
  WriteRule,
} from "./types.js";
import {
  isScalarSpecCompatibleUpgrade,
  normalizeObjectSpec,
  normalizeScalarSpec,
} from "./value.js";

/**
 * Checks whether `next` permits at least every actor permitted by `prev`.
 * Widening (e.g. `author` -> `channelMembers`, `users:[a]` -> `users:[a,b]`) is allowed;
 * tightening (e.g. `channelMembers` -> `author`, removing a user) is forbidden.
 */
function isWriteRuleCompatibleUpgrade(prev: WriteRule, next: WriteRule): boolean {
  if (prev === next) return true;
  if (next === "channelMembers") {
    // Channel members covers any human/author/specific-user cohort except agent-only.
    return prev !== "agent";
  }
  if (prev === "agent") return next === "author" || next === "agent";
  if (typeof prev === "object" && typeof next === "object") {
    return prev.users.every((u) => next.users.includes(u));
  }
  return false;
}

/**
 * Verifies message-edit compatibility: an updated Sprout declaration may only
 * add new states or safely relax limits/write permissions. It MUST NEVER:
 * - remove existing states or change their kind
 * - relax `read` visibility (retroactively exposing previously private submissions)
 * - flip `anonymous` or `list.order`
 * - tighten `write` / `itemWrite` permissions or value/size limits
 * - remove `stage.locks` targets or reopen a previously irreversible stage transition
 */
export function validateSchemaUpgrade(
  prev: SharedSchema,
  next: SharedSchema,
): SchemaValidationResult {
  const nextCheck = validateSharedSchema(next);
  if (!nextCheck.ok) return nextCheck;

  const diagnostics: SchemaDiagnostic[] = [];

  for (const [key, prevSpec] of Object.entries(prev)) {
    const path = `shared.${key}`;
    if (!Object.hasOwn(next, key)) {
      diagnostics.push({
        path,
        code: "INCOMPATIBLE_STATE_REMOVED",
        message: `Cannot remove existing shared state "${key}" when editing a Sprout.`,
      });
      continue;
    }

    const nextSpec = next[key]!;
    if (prevSpec.kind !== nextSpec.kind) {
      diagnostics.push({
        path: `${path}.kind`,
        code: "INCOMPATIBLE_KIND_CHANGE",
        message: `Cannot change kind of "${key}" from "${prevSpec.kind}" to "${nextSpec.kind}".`,
      });
      continue;
    }

    if (prevSpec.kind !== "stage" && nextSpec.kind !== "stage") {
      const prevRead: ReadRule = prevSpec.read ?? "all";
      const nextRead: ReadRule = nextSpec.read ?? "all";
      if (prevRead !== nextRead) {
        diagnostics.push({
          path: `${path}.read`,
          code: "INCOMPATIBLE_READ_CHANGE",
          message: `Cannot change \`read\` visibility of "${key}" from "${prevRead}" to "${nextRead}".`,
        });
      }

      if (!isWriteRuleCompatibleUpgrade(prevSpec.write, nextSpec.write)) {
        diagnostics.push({
          path: `${path}.write`,
          code: "INCOMPATIBLE_WRITE_TIGHTENED",
          message: `Cannot tighten \`write\` permission on existing state "${key}".`,
        });
      }
    }

    switch (prevSpec.kind) {
      case "field": {
        const n = nextSpec as FieldStateSpec;
        const pNorm = normalizeScalarSpec(prevSpec.value, path, []);
        const nNorm = normalizeScalarSpec(n.value, path, []);
        if (!pNorm || !nNorm || !isScalarSpecCompatibleUpgrade(pNorm, nNorm)) {
          diagnostics.push({
            path: `${path}.value`,
            code: "INCOMPATIBLE_VALUE_TIGHTENED",
            message: `Field "${key}" value schema cannot be tightened.`,
          });
        }
        break;
      }

      case "perUser": {
        const n = nextSpec as PerUserStateSpec;
        if (Boolean(prevSpec.anonymous) !== Boolean(n.anonymous)) {
          diagnostics.push({
            path: `${path}.anonymous`,
            code: "INCOMPATIBLE_ANONYMITY_CHANGE",
            message: `Cannot change \`anonymous\` flag on existing state "${key}".`,
          });
        }
        const pNorm = normalizeScalarSpec(prevSpec.value, path, []);
        const nNorm = normalizeScalarSpec(n.value, path, []);
        if (!pNorm || !nNorm || !isScalarSpecCompatibleUpgrade(pNorm, nNorm)) {
          diagnostics.push({
            path: `${path}.value`,
            code: "INCOMPATIBLE_VALUE_TIGHTENED",
            message: `perUser "${key}" value schema cannot be tightened.`,
          });
        }
        break;
      }

      case "set": {
        const n = nextSpec as SetStateSpec;
        const pNorm = normalizeScalarSpec(prevSpec.value, path, []);
        const nNorm = normalizeScalarSpec(n.value, path, []);
        if (!pNorm || !nNorm || !isScalarSpecCompatibleUpgrade(pNorm, nNorm)) {
          diagnostics.push({
            path: `${path}.value`,
            code: "INCOMPATIBLE_VALUE_TIGHTENED",
            message: `Set "${key}" value schema cannot be tightened.`,
          });
        }
        const pMax = prevSpec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        const nMax = n.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (nMax < pMax) {
          diagnostics.push({
            path: `${path}.max`,
            code: "INCOMPATIBLE_LIMIT_TIGHTENED",
            message: `Set "${key}" max cannot decrease (${pMax} -> ${nMax}).`,
          });
        }
        break;
      }

      case "list": {
        const n = nextSpec as ListStateSpec;
        const pMax = prevSpec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        const nMax = n.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (nMax < pMax) {
          diagnostics.push({
            path: `${path}.max`,
            code: "INCOMPATIBLE_LIMIT_TIGHTENED",
            message: `List "${key}" max cannot decrease (${pMax} -> ${nMax}).`,
          });
        }
        if (Boolean(prevSpec.order) !== Boolean(n.order)) {
          diagnostics.push({
            path: `${path}.order`,
            code: "INCOMPATIBLE_ORDER_CHANGE",
            message: `List "${key}" cannot toggle \`order\` on an existing Sprout.`,
          });
        }
        if ((prevSpec.itemWrite ?? "ownerOrAuthor") === "writers" && (n.itemWrite ?? "ownerOrAuthor") !== "writers") {
          diagnostics.push({
            path: `${path}.itemWrite`,
            code: "INCOMPATIBLE_WRITE_TIGHTENED",
            message: `List "${key}" cannot tighten \`itemWrite\` from "writers" to "ownerOrAuthor".`,
          });
        }
        const pObj = normalizeObjectSpec(prevSpec.item, `${path}.item`, []);
        const nObj = normalizeObjectSpec(n.item, `${path}.item`, []);
        if (pObj && nObj) {
          for (const [fKey, pf] of pObj.entries()) {
            const nf = nObj.get(fKey);
            if (!nf) {
              diagnostics.push({
                path: `${path}.item.${fKey}`,
                code: "INCOMPATIBLE_FIELD_REMOVED",
                message: `Cannot remove existing list item field "${fKey}".`,
              });
            } else if (!isScalarSpecCompatibleUpgrade(pf, nf)) {
              diagnostics.push({
                path: `${path}.item.${fKey}`,
                code: "INCOMPATIBLE_VALUE_TIGHTENED",
                message: `Cannot tighten existing list item field "${fKey}".`,
              });
            }
          }
          for (const [fKey, nf] of nObj.entries()) {
            if (!pObj.has(fKey) && !nf.optional) {
              diagnostics.push({
                path: `${path}.item.${fKey}`,
                code: "INCOMPATIBLE_REQUIRED_FIELD_ADDED",
                message: `Newly added list item field "${fKey}" must be optional.`,
              });
            }
          }
        }
        break;
      }

      case "counter": {
        const n = nextSpec as CounterStateSpec;
        if (n.min !== undefined && (prevSpec.min === undefined || n.min > prevSpec.min)) {
          diagnostics.push({
            path: `${path}.min`,
            code: "INCOMPATIBLE_LIMIT_TIGHTENED",
            message: `Counter "${key}" min cannot increase.`,
          });
        }
        if (n.max !== undefined && (prevSpec.max === undefined || n.max < prevSpec.max)) {
          diagnostics.push({
            path: `${path}.max`,
            code: "INCOMPATIBLE_LIMIT_TIGHTENED",
            message: `Counter "${key}" max cannot decrease.`,
          });
        }
        break;
      }

      case "stage": {
        const n = nextSpec as StageStateSpec;
        for (const s of prevSpec.stages) {
          if (!n.stages.includes(s)) {
            diagnostics.push({
              path: `${path}.stages`,
              code: "INCOMPATIBLE_STAGE_REMOVED",
              message: `Cannot remove existing stage "${s}" from "${key}".`,
            });
          }
        }
        // Existing locks must never be loosened or removed.
        if (prevSpec.locks) {
          for (const [stageName, prevLockedTargets] of Object.entries(prevSpec.locks)) {
            const nextLockedTargets =
              n.locks && Object.hasOwn(n.locks, stageName) ? n.locks[stageName]! : [];
            for (const target of prevLockedTargets) {
              if (!nextLockedTargets.includes(target)) {
                diagnostics.push({
                  path: `${path}.locks.${stageName}`,
                  code: "INCOMPATIBLE_LOCK_REMOVED",
                  message: `Cannot remove lock on "${target}" in stage "${stageName}".`,
                });
              }
            }
          }
        }
        // Any previously irreversible transition must stay irreversible (prevents reopening locked/destroyed-key stages).
        for (const edge of Object.keys(prevSpec.advance)) {
          const [from, to] = edge.split("->");
          if (!from || !to) continue;
          if (isTransitionIrreversible(prevSpec, from, to)) {
            const stillHasEdge = Object.hasOwn(n.advance, edge);
            if (stillHasEdge && !isTransitionIrreversible(n, from, to)) {
              diagnostics.push({
                path: `${path}.advance`,
                code: "INCOMPATIBLE_IRREVERSIBLE_REOPENED",
                message: `Cannot make previously irreversible transition "${edge}" reversible.`,
              });
            }
          }
        }
        break;
      }
    }
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}
