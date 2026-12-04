import { DEFAULT_MAX_COLLECTION_ITEMS } from "./constants.js";
import {
  resolveAdvanceWakeState,
  validateSharedSchema,
  validateWakeRules,
} from "./schema.js";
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
  WakeRule,
  WriteRule,
} from "./types.js";
import {
  isScalarSpecCompatibleUpgrade,
  normalizeObjectSpec,
  normalizeScalarSpec,
} from "./value.js";

const ENTRIES_VISIBILITY_RANK: Readonly<Record<"none" | "recent" | "all", number>> = {
  none: 0,
  recent: 1,
  all: 2,
};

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
 * Returns all stages strictly reachable from `start` via 1 or more edges in `spec.advance`.
 */
function strictlyReachableStages(spec: StageStateSpec, start: string): Set<string> {
  const adj = new Map<string, string[]>();
  for (const edge of Object.keys(spec.advance)) {
    const [src, dst] = edge.split("->");
    if (!src || !dst) continue;
    const list = adj.get(src);
    if (list) list.push(dst);
    else adj.set(src, [dst]);
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const first of adj.get(start) ?? []) {
    if (!visited.has(first)) {
      visited.add(first);
      queue.push(first);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return visited;
}

function isTargetLockedInStage(spec: StageStateSpec, stageName: string, target: string): boolean {
  if (!spec.locks || !Object.hasOwn(spec.locks, stageName)) return false;
  return spec.locks[stageName]!.includes(target);
}

interface NormalizedWakeTriggers {
  readonly advance: Set<string>;
  readonly opWildcard: Set<string>;
  readonly opSpecific: Set<string>;
}

function collectWakeTriggers(
  schema: SharedSchema,
  rules: readonly WakeRule[] | undefined,
): NormalizedWakeTriggers {
  const advance = new Set<string>();
  const opWildcard = new Set<string>();
  const opSpecific = new Set<string>();
  if (!rules) return { advance, opWildcard, opSpecific };

  for (const rule of rules) {
    if (rule.on === "advance") {
      const stageKey = resolveAdvanceWakeState(schema, rule.state);
      if (!stageKey) continue;
      const targets = Array.isArray(rule.to) ? rule.to : [rule.to];
      for (const t of targets) {
        advance.add(`${stageKey}:${t}`);
      }
    } else if (rule.on === "op") {
      if (rule.op === undefined) {
        opWildcard.add(rule.state);
      } else {
        opSpecific.add(`${rule.state}:${rule.op}`);
      }
    }
  }
  return { advance, opWildcard, opSpecific };
}

/**
 * Verifies message-edit compatibility (never throws on any input, including `null`).
 *
 * An updated Sprout declaration may only add new states or safely relax limits/write permissions.
 * It MUST NEVER:
 * - remove existing states or change their kind
 * - change `read` visibility or relax `perUser` `entries` / `aggregate` (retroactively exposing submissions)
 * - flip `anonymous` or `list.order`
 * - tighten `write` / `itemWrite` permissions or value/size limits
 * - remove `stage.locks` targets, introduce an unlocked successor escaping a locked stage
 *   (e.g. `closed->reopened` without preserving locks), or reopen any previously irreversible
 *   stage relationship (even if the original forward edge was deleted)
 * - add new agent wake triggers not already disclosed in `prevWake`
 */
export function validateSchemaUpgrade(
  prev: unknown,
  next: unknown,
  prevWake?: unknown,
  nextWake?: unknown,
): SchemaValidationResult {
  const prevCheck = validateSharedSchema(prev);
  if (!prevCheck.ok) {
    return {
      ok: false,
      diagnostics: prevCheck.diagnostics.map((d) => ({
        path: `prev.${d.path}`,
        code: d.code,
        message: d.message,
      })),
    };
  }

  const nextCheck = validateSharedSchema(next);
  if (!nextCheck.ok) return nextCheck;

  const prevSchema = prev as SharedSchema;
  const nextSchema = next as SharedSchema;
  const diagnostics: SchemaDiagnostic[] = [];

  for (const [key, prevSpec] of Object.entries(prevSchema)) {
    const path = `shared.${key}`;
    if (!Object.hasOwn(nextSchema, key)) {
      diagnostics.push({
        path,
        code: "INCOMPATIBLE_STATE_REMOVED",
        message: `Cannot remove existing shared state "${key}" when editing a Sprout.`,
      });
      continue;
    }

    const nextSpec = nextSchema[key]!;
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
        const prevEntries = prevSpec.entries ?? "none";
        const nextEntries = n.entries ?? "none";
        if (ENTRIES_VISIBILITY_RANK[nextEntries] > ENTRIES_VISIBILITY_RANK[prevEntries]) {
          diagnostics.push({
            path: `${path}.entries`,
            code: "INCOMPATIBLE_VISIBILITY_RELAXED",
            message: `Cannot relax perUser "${key}" \`entries\` from "${prevEntries}" to "${nextEntries}".`,
          });
        }
        const prevAgg = prevSpec.aggregate ?? "none";
        const nextAgg = n.aggregate ?? "none";
        if (prevAgg === "none" && nextAgg === "count") {
          diagnostics.push({
            path: `${path}.aggregate`,
            code: "INCOMPATIBLE_VISIBILITY_RELAXED",
            message: `Cannot relax perUser "${key}" \`aggregate\` from "none" to "count".`,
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
        if (
          (prevSpec.itemWrite ?? "ownerOrAuthor") === "writers" &&
          (n.itemWrite ?? "ownerOrAuthor") !== "writers"
        ) {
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

        // Precompute reachability maps for prev and next.
        const prevReachMap = new Map<string, Set<string>>();
        const nextReachMap = new Map<string, Set<string>>();
        for (const s of prevSpec.stages) {
          prevReachMap.set(s, strictlyReachableStages(prevSpec, s));
          if (n.stages.includes(s)) {
            nextReachMap.set(s, strictlyReachableStages(n, s));
          }
        }

        // 1. Existing locks must stay locked in the stage AND in every newly reachable successor stage.
        //    Blocks removing locks, deleting `open->closed` + adding `closed->open`, AND adding an
        //    unlocked successor `closed->reopened` after anonymous keys may already have been destroyed.
        if (prevSpec.locks) {
          for (const [stageName, prevLockedTargets] of Object.entries(prevSpec.locks)) {
            const prevReach = prevReachMap.get(stageName) ?? new Set<string>();
            const nextReach = nextReachMap.get(stageName) ?? new Set<string>();

            for (const target of prevLockedTargets) {
              if (!isTargetLockedInStage(n, stageName, target)) {
                diagnostics.push({
                  path: `${path}.locks.${stageName}`,
                  code: "INCOMPATIBLE_LOCK_REMOVED",
                  message: `Cannot remove lock on "${target}" in stage "${stageName}".`,
                });
              }

              for (const successor of nextReach) {
                if (isTargetLockedInStage(n, successor, target)) continue;
                const wasAlreadyUnlockedSuccessor =
                  prevReach.has(successor) && !isTargetLockedInStage(prevSpec, successor, target);
                if (!wasAlreadyUnlockedSuccessor) {
                  diagnostics.push({
                    path: `${path}.advance`,
                    code: "INCOMPATIBLE_LOCK_ESCAPED",
                    message: `Stage "${stageName}" locks "${target}", so newly reachable stage "${successor}" must also lock "${target}".`,
                  });
                }
              }
            }
          }
        }

        // 2. Every previously irreversible stage relationship (a can reach b, b cannot return to a)
        //    must stay non-returnable in `next` — even if `next` deleted the original `a->b` edge.
        for (const a of prevSpec.stages) {
          const prevReachA = prevReachMap.get(a)!;
          for (const b of prevReachA) {
            const prevReachB = prevReachMap.get(b);
            const nextReachB = nextReachMap.get(b);
            if (prevReachB && !prevReachB.has(a) && nextReachB && nextReachB.has(a)) {
              diagnostics.push({
                path: `${path}.advance`,
                code: "INCOMPATIBLE_IRREVERSIBLE_REOPENED",
                message: `Cannot reopen previously irreversible stage transition from "${a}" to "${b}".`,
              });
            }
          }
        }
        break;
      }
    }
  }

  // Wake rule upgrade check: validate both sets and forbid adding new wake triggers on edit.
  if (prevWake !== undefined || nextWake !== undefined) {
    if (prevWake !== undefined) {
      const prevWakeCheck = validateWakeRules(prevSchema, prevWake);
      if (!prevWakeCheck.ok) {
        for (const d of prevWakeCheck.diagnostics) {
          diagnostics.push({
            path: `prev.${d.path}`,
            code: d.code,
            message: d.message,
          });
        }
      }
    }
    const nextWakeCheck = validateWakeRules(nextSchema, nextWake);
    if (!nextWakeCheck.ok) {
      for (const d of nextWakeCheck.diagnostics) {
        diagnostics.push(d);
      }
    } else if (nextWake !== undefined) {
      const prevTriggers = collectWakeTriggers(
        prevSchema,
        prevWake as readonly WakeRule[] | undefined,
      );
      const nextTriggers = collectWakeTriggers(nextSchema, nextWake as readonly WakeRule[]);

      for (const adv of nextTriggers.advance) {
        if (!prevTriggers.advance.has(adv)) {
          diagnostics.push({
            path: "wake",
            code: "INCOMPATIBLE_WAKE_ADDED",
            message: `Cannot add new advance wake trigger "${adv}" when editing an existing Sprout.`,
          });
        }
      }
      for (const state of nextTriggers.opWildcard) {
        if (!prevTriggers.opWildcard.has(state)) {
          diagnostics.push({
            path: "wake",
            code: "INCOMPATIBLE_WAKE_ADDED",
            message: `Cannot add or widen op wake trigger on state "${state}" when editing an existing Sprout.`,
          });
        }
      }
      for (const specKey of nextTriggers.opSpecific) {
        const state = specKey.slice(0, specKey.indexOf(":"));
        if (!prevTriggers.opWildcard.has(state) && !prevTriggers.opSpecific.has(specKey)) {
          diagnostics.push({
            path: "wake",
            code: "INCOMPATIBLE_WAKE_ADDED",
            message: `Cannot add new op wake trigger "${specKey}" when editing an existing Sprout.`,
          });
        }
      }
    }
  }

  return diagnostics.length === 0
    ? { ok: true, diagnostics: [] }
    : { ok: false, diagnostics };
}
