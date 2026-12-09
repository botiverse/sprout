import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  IDENTIFIER_PATTERN,
  MAX_DECLARED_COLLECTION_ITEMS,
  MAX_SHARED_STATES,
  MAX_STAGES,
} from "../constants.js";
import type {
  JsonPrimitive,
  ReadRule,
  SchemaDiagnostic,
  SchemaValidationResult,
  SharedStateSpec,
  WriteRule,
} from "../types.js";
import {
  checkAllowedKeys,
  hasForbiddenUnicode,
  isPlainObject,
  isSafeInt,
  isSafeRecordKey,
  isValidNormalizedScalar,
  normalizeObjectSpec,
  normalizeScalarSpec,
} from "../value.js";

export const VALID_OPS_BY_KIND: Readonly<Record<SharedStateSpec["kind"], ReadonlySet<string>>> = {
  field: new Set(["set"]),
  perUser: new Set(["set", "clear"]),
  set: new Set(["add", "remove"]),
  list: new Set(["append", "update", "remove", "move"]),
  counter: new Set(["add"]),
  stage: new Set(["advance"]),
};

const VALID_READ_RULES = new Set<ReadRule>(["all", "own", "author", "afterClose"]);
const VALID_WRITE_STRINGS = new Set(["author", "channelMembers", "agent"]);
const USERS_WRITE_KEYS = new Set(["users"]);

const FIELD_KEYS = new Set(["kind", "value", "initial", "write", "read", "conflictMode"]);
const PER_USER_KEYS = new Set(["kind", "value", "aggregate", "entries", "write", "read", "anonymous"]);
const SET_KEYS = new Set(["kind", "value", "max", "initial", "write", "read"]);
const LIST_KEYS = new Set(["kind", "item", "max", "order", "write", "itemWrite", "read"]);
const COUNTER_KEYS = new Set(["kind", "min", "max", "initial", "write", "read"]);
const STAGE_KEYS = new Set(["kind", "stages", "initial", "advance", "locks", "successStages"]);
export const WAKE_ADVANCE_KEYS = new Set(["on", "state", "to"]);
export const WAKE_OP_KEYS = new Set(["on", "state", "op"]);

function validateWriteRule(
  raw: unknown,
  path: string,
  diagnostics: SchemaDiagnostic[],
): raw is WriteRule {
  if (typeof raw === "string") {
    if (VALID_WRITE_STRINGS.has(raw)) return true;
    diagnostics.push({
      path,
      code: "INVALID_WRITE_RULE",
      message: `Invalid write rule "${raw}". Expected "author", "channelMembers", "agent", or { users: [...] }.`,
    });
    return false;
  }
  if (isPlainObject(raw) && Array.isArray(raw.users)) {
    if (!checkAllowedKeys(raw, USERS_WRITE_KEYS, path, diagnostics)) return false;
    if (raw.users.length === 0 || raw.users.length > 64) {
      diagnostics.push({
        path: `${path}.users`,
        code: "INVALID_WRITE_RULE",
        message: "`write.users` must contain between 1 and 64 user IDs.",
      });
      return false;
    }
    for (let i = 0; i < raw.users.length; i++) {
      const u = raw.users[i];
      if (
        typeof u !== "string" ||
        u.trim().length === 0 ||
        u.length > 128 ||
        hasForbiddenUnicode(u)
      ) {
        diagnostics.push({
          path: `${path}.users[${i}]`,
          code: "INVALID_WRITE_RULE",
          message: "Each entry in `write.users` must be a valid non-empty user ID string.",
        });
        return false;
      }
    }
    return true;
  }
  diagnostics.push({
    path,
    code: "INVALID_WRITE_RULE",
    message: 'Write rule must be "author", "channelMembers", "agent", or { users: [...] }.',
  });
  return false;
}

function validateReadRule(
  raw: unknown,
  path: string,
  diagnostics: SchemaDiagnostic[],
): boolean {
  if (raw === undefined) return true;
  if (typeof raw === "string" && VALID_READ_RULES.has(raw as ReadRule)) return true;
  diagnostics.push({
    path,
    code: "INVALID_READ_RULE",
    message: 'Read rule must be "all", "own", "author", or "afterClose".',
  });
  return false;
}

function validateCollectionMax(
  raw: unknown,
  path: string,
  diagnostics: SchemaDiagnostic[],
): number {
  if (raw === undefined) return DEFAULT_MAX_COLLECTION_ITEMS;
  if (!isSafeInt(raw) || raw < 1 || raw > MAX_DECLARED_COLLECTION_ITEMS) {
    diagnostics.push({
      path,
      code: "INVALID_COLLECTION_LIMIT",
      message: `Collection max must be an integer between 1 and ${MAX_DECLARED_COLLECTION_ITEMS}.`,
    });
    return DEFAULT_MAX_COLLECTION_ITEMS;
  }
  return raw;
}

export function validateSharedSchema(raw: unknown): SchemaValidationResult {
  const diagnostics: SchemaDiagnostic[] = [];

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      diagnostics: [
        {
          path: "shared",
          code: "INVALID_SCHEMA_ROOT",
          message: "`export const shared` must be a plain JSON-literal object.",
        },
      ],
    };
  }

  const keys = Object.keys(raw);
  if (keys.length > MAX_SHARED_STATES) {
    diagnostics.push({
      path: "shared",
      code: "TOO_MANY_STATES",
      message: `At most ${MAX_SHARED_STATES} shared states are allowed (got ${keys.length}).`,
    });
  }

  const stageSpecs: Array<{ key: string; spec: Record<string, unknown> }> = [];
  const validStateKeys = new Set<string>();
  const stageStateKeys = new Set<string>();

  for (const key of keys) {
    const path = `shared.${key}`;
    if (!isSafeRecordKey(key)) {
      diagnostics.push({
        path,
        code: "FORBIDDEN_IDENTIFIER",
        message: `State name "${key}" is a reserved prototype name and is forbidden.`,
      });
      continue;
    }
    if (!IDENTIFIER_PATTERN.test(key)) {
      diagnostics.push({
        path,
        code: "INVALID_STATE_KEY",
        message: `State name "${key}" must match ${IDENTIFIER_PATTERN.source}.`,
      });
      continue;
    }

    const entry = raw[key];
    if (!isPlainObject(entry) || typeof entry.kind !== "string") {
      diagnostics.push({
        path,
        code: "INVALID_STATE_SPEC",
        message:
          'Each shared state must be an object with a `kind` ("field" | "perUser" | "set" | "list" | "counter" | "stage").',
      });
      continue;
    }

    validStateKeys.add(key);

    switch (entry.kind) {
      case "field": {
        checkAllowedKeys(entry, FIELD_KEYS, path, diagnostics);
        validateWriteRule(entry.write, `${path}.write`, diagnostics);
        validateReadRule(entry.read, `${path}.read`, diagnostics);
        const valSpec = normalizeScalarSpec(entry.value, `${path}.value`, diagnostics);
        if (
          entry.conflictMode !== undefined &&
          entry.conflictMode !== "ifSeq" &&
          entry.conflictMode !== "lww"
        ) {
          diagnostics.push({
            path: `${path}.conflictMode`,
            code: "INVALID_CONFLICT_MODE",
            message: '`conflictMode` must be "ifSeq" or "lww".',
          });
        }
        if (
          valSpec &&
          entry.initial !== undefined &&
          entry.initial !== null &&
          !isValidNormalizedScalar(valSpec, entry.initial)
        ) {
          diagnostics.push({
            path: `${path}.initial`,
            code: "INVALID_INITIAL_VALUE",
            message: "Field `initial` value does not match declared `value` spec.",
          });
        }
        break;
      }

      case "perUser": {
        checkAllowedKeys(entry, PER_USER_KEYS, path, diagnostics);
        validateWriteRule(entry.write, `${path}.write`, diagnostics);
        validateReadRule(entry.read, `${path}.read`, diagnostics);
        normalizeScalarSpec(entry.value, `${path}.value`, diagnostics);
        if (
          entry.aggregate !== undefined &&
          entry.aggregate !== "count" &&
          entry.aggregate !== "none"
        ) {
          diagnostics.push({
            path: `${path}.aggregate`,
            code: "INVALID_AGGREGATE",
            message: '`aggregate` must be "count" or "none".',
          });
        }
        if (
          entry.entries !== undefined &&
          entry.entries !== "none" &&
          entry.entries !== "recent" &&
          entry.entries !== "all"
        ) {
          diagnostics.push({
            path: `${path}.entries`,
            code: "INVALID_ENTRIES_MODE",
            message: '`entries` must be "none", "recent", or "all".',
          });
        }
        if (entry.anonymous !== undefined && typeof entry.anonymous !== "boolean") {
          diagnostics.push({
            path: `${path}.anonymous`,
            code: "INVALID_ANONYMOUS_FLAG",
            message: "`anonymous` must be a boolean.",
          });
        }
        break;
      }

      case "set": {
        checkAllowedKeys(entry, SET_KEYS, path, diagnostics);
        validateWriteRule(entry.write, `${path}.write`, diagnostics);
        validateReadRule(entry.read, `${path}.read`, diagnostics);
        const valSpec = normalizeScalarSpec(entry.value, `${path}.value`, diagnostics);
        const max = validateCollectionMax(entry.max, `${path}.max`, diagnostics);
        if (entry.initial !== undefined) {
          if (!Array.isArray(entry.initial)) {
            diagnostics.push({
              path: `${path}.initial`,
              code: "INVALID_INITIAL_VALUE",
              message: "Set `initial` must be an array.",
            });
          } else {
            if (entry.initial.length > max) {
              diagnostics.push({
                path: `${path}.initial`,
                code: "INVALID_INITIAL_VALUE",
                message: `Set \`initial\` length (${entry.initial.length}) exceeds max (${max}).`,
              });
            }
            const seen = new Set<JsonPrimitive>();
            for (let i = 0; i < entry.initial.length; i++) {
              const item = entry.initial[i];
              if (valSpec && !isValidNormalizedScalar(valSpec, item)) {
                diagnostics.push({
                  path: `${path}.initial[${i}]`,
                  code: "INVALID_INITIAL_VALUE",
                  message: "Set initial element does not match declared `value` spec.",
                });
              } else if (seen.has(item as JsonPrimitive)) {
                diagnostics.push({
                  path: `${path}.initial[${i}]`,
                  code: "DUPLICATE_INITIAL_VALUE",
                  message: "Set `initial` contains duplicate values.",
                });
              } else {
                seen.add(item as JsonPrimitive);
              }
            }
          }
        }
        break;
      }

      case "list": {
        checkAllowedKeys(entry, LIST_KEYS, path, diagnostics);
        validateWriteRule(entry.write, `${path}.write`, diagnostics);
        validateReadRule(entry.read, `${path}.read`, diagnostics);
        normalizeObjectSpec(entry.item, `${path}.item`, diagnostics);
        validateCollectionMax(entry.max, `${path}.max`, diagnostics);
        if (entry.order !== undefined && typeof entry.order !== "boolean") {
          diagnostics.push({
            path: `${path}.order`,
            code: "INVALID_LIST_SPEC",
            message: "`order` must be a boolean.",
          });
        }
        if (
          entry.itemWrite !== undefined &&
          entry.itemWrite !== "ownerOrAuthor" &&
          entry.itemWrite !== "writers"
        ) {
          diagnostics.push({
            path: `${path}.itemWrite`,
            code: "INVALID_LIST_SPEC",
            message: '`itemWrite` must be "ownerOrAuthor" or "writers".',
          });
        }
        break;
      }

      case "counter": {
        checkAllowedKeys(entry, COUNTER_KEYS, path, diagnostics);
        validateWriteRule(entry.write, `${path}.write`, diagnostics);
        validateReadRule(entry.read, `${path}.read`, diagnostics);
        const min = entry.min === undefined ? null : entry.min;
        const max = entry.max === undefined ? null : entry.max;
        const initial = entry.initial === undefined ? 0 : entry.initial;
        if (min !== null && !isSafeInt(min)) {
          diagnostics.push({
            path: `${path}.min`,
            code: "INVALID_COUNTER_LIMIT",
            message: "Counter `min` must be a safe integer.",
          });
        }
        if (max !== null && !isSafeInt(max)) {
          diagnostics.push({
            path: `${path}.max`,
            code: "INVALID_COUNTER_LIMIT",
            message: "Counter `max` must be a safe integer.",
          });
        }
        if (typeof min === "number" && typeof max === "number" && min > max) {
          diagnostics.push({
            path,
            code: "INVALID_COUNTER_LIMIT",
            message: `Counter min (${min}) cannot exceed max (${max}).`,
          });
        }
        if (!isSafeInt(initial)) {
          diagnostics.push({
            path: `${path}.initial`,
            code: "INVALID_INITIAL_VALUE",
            message: "Counter `initial` must be a safe integer.",
          });
        } else {
          if (typeof min === "number" && initial < min) {
            diagnostics.push({
              path: `${path}.initial`,
              code: "INVALID_INITIAL_VALUE",
              message: `Counter initial (${initial}) is below min (${min}).`,
            });
          }
          if (typeof max === "number" && initial > max) {
            diagnostics.push({
              path: `${path}.initial`,
              code: "INVALID_INITIAL_VALUE",
              message: `Counter initial (${initial}) exceeds max (${max}).`,
            });
          }
        }
        break;
      }

      case "stage": {
        checkAllowedKeys(entry, STAGE_KEYS, path, diagnostics);
        stageStateKeys.add(key);
        stageSpecs.push({ key, spec: entry });
        break;
      }

      default:
        diagnostics.push({
          path: `${path}.kind`,
          code: "UNKNOWN_STATE_KIND",
          message: `Unknown shared state kind "${entry.kind}".`,
        });
    }
  }

  // Second pass: validate stage specs now that all state keys are known.
  for (const { key, spec } of stageSpecs) {
    const path = `shared.${key}`;
    if (!Array.isArray(spec.stages) || spec.stages.length < 2 || spec.stages.length > MAX_STAGES) {
      diagnostics.push({
        path: `${path}.stages`,
        code: "INVALID_STAGE_SPEC",
        message: `Stage \`stages\` must be an array of 2 to ${MAX_STAGES} unique identifiers.`,
      });
      continue;
    }

    const stageSet = new Set<string>();
    for (let i = 0; i < spec.stages.length; i++) {
      const s = spec.stages[i];
      if (typeof s !== "string" || !IDENTIFIER_PATTERN.test(s)) {
        diagnostics.push({
          path: `${path}.stages[${i}]`,
          code: "INVALID_STAGE_NAME",
          message: `Invalid stage name "${String(s)}".`,
        });
      } else if (!isSafeRecordKey(s)) {
        diagnostics.push({
          path: `${path}.stages[${i}]`,
          code: "FORBIDDEN_IDENTIFIER",
          message: `Stage name "${s}" is a reserved prototype name and is forbidden.`,
        });
      } else if (stageSet.has(s)) {
        diagnostics.push({
          path: `${path}.stages[${i}]`,
          code: "DUPLICATE_STAGE_NAME",
          message: `Duplicate stage name "${s}".`,
        });
      } else {
        stageSet.add(s);
      }
    }

    if (spec.initial !== undefined) {
      if (typeof spec.initial !== "string" || !stageSet.has(spec.initial)) {
        diagnostics.push({
          path: `${path}.initial`,
          code: "INVALID_INITIAL_VALUE",
          message: "Stage `initial` must be one of the declared `stages`.",
        });
      }
    }

    if (!isPlainObject(spec.advance) || Object.keys(spec.advance).length === 0) {
      diagnostics.push({
        path: `${path}.advance`,
        code: "INVALID_STAGE_ADVANCE",
        message: 'Stage `advance` must map at least one `"from->to"` transition to a write rule.',
      });
    } else {
      for (const [edge, rule] of Object.entries(spec.advance)) {
        const parts = edge.split("->");
        if (parts.length !== 2 || !stageSet.has(parts[0]!) || !stageSet.has(parts[1]!)) {
          diagnostics.push({
            path: `${path}.advance.${edge}`,
            code: "INVALID_STAGE_TRANSITION",
            message: `Invalid stage transition "${edge}". Both endpoints must exist in \`stages\`.`,
          });
        } else if (parts[0] === parts[1]) {
          diagnostics.push({
            path: `${path}.advance.${edge}`,
            code: "INVALID_STAGE_TRANSITION",
            message: `Self-transition "${edge}" is not allowed.`,
          });
        }
        validateWriteRule(rule, `${path}.advance.${edge}`, diagnostics);
      }
    }

    if (spec.locks !== undefined) {
      if (!isPlainObject(spec.locks)) {
        diagnostics.push({
          path: `${path}.locks`,
          code: "INVALID_STAGE_LOCKS",
          message: "Stage `locks` must map stage names to arrays of state keys.",
        });
      } else {
        for (const [stageName, targets] of Object.entries(spec.locks)) {
          if (!stageSet.has(stageName)) {
            diagnostics.push({
              path: `${path}.locks.${stageName}`,
              code: "INVALID_STAGE_LOCKS",
              message: `Lock stage "${stageName}" is not declared in \`stages\`.`,
            });
            continue;
          }
          if (!Array.isArray(targets) || targets.length > MAX_SHARED_STATES) {
            diagnostics.push({
              path: `${path}.locks.${stageName}`,
              code: "INVALID_STAGE_LOCKS",
              message: `Lock targets for "${stageName}" must be an array of at most ${MAX_SHARED_STATES} unique state keys.`,
            });
            continue;
          }
          const seenTargets = new Set<string>();
          for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            if (typeof target !== "string" || !validStateKeys.has(target)) {
              diagnostics.push({
                path: `${path}.locks.${stageName}[${i}]`,
                code: "UNKNOWN_LOCK_TARGET",
                message: `Lock target "${String(target)}" does not reference a declared shared state.`,
              });
            } else if (stageStateKeys.has(target)) {
              diagnostics.push({
                path: `${path}.locks.${stageName}[${i}]`,
                code: "INVALID_LOCK_TARGET",
                message: `Stage "${key}" cannot lock stage state "${target}".`,
              });
            } else if (seenTargets.has(target)) {
              diagnostics.push({
                path: `${path}.locks.${stageName}[${i}]`,
                code: "INVALID_STAGE_LOCKS",
                message: `Duplicate lock target "${target}" in stage "${stageName}".`,
              });
            } else {
              seenTargets.add(target);
            }
          }
        }
      }
    }

    if (spec.successStages !== undefined) {
      if (
        !Array.isArray(spec.successStages) ||
        spec.successStages.length > MAX_STAGES ||
        new Set(spec.successStages).size !== spec.successStages.length ||
        spec.successStages.some((s) => typeof s !== "string" || !stageSet.has(s))
      ) {
        diagnostics.push({
          path: `${path}.successStages`,
          code: "INVALID_STAGE_SPEC",
          message: `\`successStages\` must be an array of at most ${MAX_STAGES} unique declared stage names.`,
        });
      }
    }
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}

