import { DEFAULT_MAX_COLLECTION_ITEMS } from "./constants.js";
import { validateSharedSchema } from "./schema.js";
import type {
  CounterStateSpec,
  FieldStateSpec,
  ListStateSpec,
  PerUserStateSpec,
  SchemaDiagnostic,
  SchemaValidationResult,
  SetStateSpec,
  SharedSchema,
  StageStateSpec,
} from "./types.js";
import {
  isScalarSpecCompatibleUpgrade,
  normalizeObjectSpec,
  normalizeScalarSpec,
} from "./value.js";

/**
 * Verifies Tenny's message-edit compatibility rule: an updated Sprout declaration
 * may only add new states or relax limits; it may never drop existing states,
 * change their kind, flip anonymity, or tighten constraints on existing persisted state.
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
        if (prevSpec.order && !n.order) {
          diagnostics.push({
            path: `${path}.order`,
            code: "INCOMPATIBLE_ORDER_DISABLED",
            message: `List "${key}" cannot disable \`order\` once enabled.`,
          });
        }
        const pObj = normalizeObjectSpec(prevSpec.item, `${path}.item`, []);
        const nObj = normalizeObjectSpec(n.item, `${path}.item`, []);
        if (pObj && nObj) {
          for (const [fKey, pf] of Object.entries(pObj)) {
            const nf = nObj[fKey];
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
          for (const [fKey, nf] of Object.entries(nObj)) {
            if (!Object.hasOwn(pObj, fKey) && !nf.optional) {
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
        break;
      }
    }
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}
