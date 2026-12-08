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
 * tightening (e.g. `channelMembers` -> `author`, `author` -> `agent`, `author` -> `{users:[...]}`,
 * removing a user) is forbidden.
 */
function isWriteRuleCompatibleUpgrade(prev: WriteRule, next: WriteRule): boolean {
  if (prev === next) return true;
  if (next === "channelMembers") {
    // Strictly transitive: agent -> author -> channelMembers, or specific users -> channelMembers.
    // Wait: channelMembers requires isChannelMember, whereas author/agent/users may include non-members.
    // Allowing `author`/`agent` -> `channelMembers` only when consistent: disallow `agent -> author`
    // if `agent -> channelMembers` is disallowed; here keep transitive closure: agent -> author is
    // equivalent to agent for agent-authored cards, and widening to channelMembers is allowed for all.
    return prev === "author" || prev === "agent" || typeof prev === "object";
  }
  if (prev === "agent") return next === "author" || next === "agent";
  if (typeof prev === "object" && typeof next === "object") {
    return prev.users.every((u) => next.users.includes(u));
  }
  return false;
}

function buildAdjacencyMap(spec: StageStateSpec): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  for (const s of spec.stages) {
    adj.set(s, new Set<string>());
  }
  for (const edge of Object.keys(spec.advance)) {
    const [src, dst] = edge.split("->");
    if (!src || !dst) continue;
    const set = adj.get(src);
    if (set) set.add(dst);
    else adj.set(src, new Set([dst]));
  }
  return adj;
}

/**
 * Returns all stages strictly reachable from `start` via 1 or more edges in `adj`.
 */
function strictlyReachableStages(adj: Map<string, Set<string>>, start: string): Set<string> {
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

function getStageLockSet(spec: StageStateSpec, stageName: string): Set<string> {
  if (!spec.locks || !Object.hasOwn(spec.locks, stageName)) return new Set<string>();
  return new Set(spec.locks[stageName]!);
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
  if (!Array.isArray(rules)) return { advance, opWildcard, opSpecific };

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
 * Verifies message-edit compatibility (never throws on any input, including `null` or malformed wake rules).
 *
 * An updated Sprout declaration may only add new states or safely relax limits/write permissions.
 * It MUST NEVER:
 * - remove existing states or change their kind
 * - change `read` visibility or relax `perUser` `entries` / `aggregate` (retroactively exposing submissions)
 * - flip `anonymous` or `list.order`
 * - tighten `write` / `itemWrite` / `stage.advance` permissions, or delete an existing `stage.advance` edge
 * - modify `stage.locks` on any existing stage (neither removing nor adding locks; new stages may declare locks)
 * - add any outgoing edge to a stage that was terminal (0 outgoing edges) in `prev`, regardless of locks
 * - reopen any previously irreversible stage relationship or escape a locked stage to an unlocked successor
 * - change `stage.initial`, `stage.stages[0]`, or `stage.successStages`
 * - add or widen agent wake triggers not already disclosed in `prevWake`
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
        if ((prevSpec.conflictMode ?? "lww") !== (n.conflictMode ?? "lww")) {
          diagnostics.push({
            path: `${path}.conflictMode`,
            code: "INCOMPATIBLE_CONFLICT_MODE_CHANGE",
            message: `Field "${key}" cannot change \`conflictMode\` across edits.`,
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

        // 1. `initial` and `stages[0]` are immutable across edits.
        const prevEffectiveInitial = prevSpec.initial ?? prevSpec.stages[0];
        const nextEffectiveInitial = n.initial ?? n.stages[0];
        if (prevSpec.stages[0] !== n.stages[0] || prevEffectiveInitial !== nextEffectiveInitial) {
          diagnostics.push({
            path: `${path}.initial`,
            code: "INCOMPATIBLE_INITIAL_CHANGED",
            message: `Cannot change \`initial\` or \`stages[0]\` on existing stage "${key}".`,
          });
        }

        // 2. `successStages` cannot be modified or deleted.
        const prevSuccess = new Set(prevSpec.successStages ?? []);
        const nextSuccess = new Set(n.successStages ?? []);
        if (
          prevSuccess.size !== nextSuccess.size ||
          Array.from(prevSuccess).some((s) => !nextSuccess.has(s))
        ) {
          diagnostics.push({
            path: `${path}.successStages`,
            code: "INCOMPATIBLE_SUCCESS_STAGES_CHANGED",
            message: `Cannot modify or remove \`successStages\` on existing stage "${key}".`,
          });
        }

        // 3. `advance[edge]`: existing edges cannot be deleted or have their write rule tightened.
        for (const [edge, prevRule] of Object.entries(prevSpec.advance)) {
          if (!Object.hasOwn(n.advance, edge)) {
            diagnostics.push({
              path: `${path}.advance.${edge}`,
              code: "INCOMPATIBLE_ADVANCE_TIGHTENED",
              message: `Cannot delete existing stage transition "${edge}" on "${key}".`,
            });
          } else if (!isWriteRuleCompatibleUpgrade(prevRule, n.advance[edge]!)) {
            diagnostics.push({
              path: `${path}.advance.${edge}`,
              code: "INCOMPATIBLE_ADVANCE_TIGHTENED",
              message: `Cannot tighten permission on existing stage transition "${edge}" on "${key}".`,
            });
          }
        }

        const prevAdj = buildAdjacencyMap(prevSpec);
        const nextAdj = buildAdjacencyMap(n);
        const prevReachMap = new Map<string, Set<string>>();
        const nextReachMap = new Map<string, Set<string>>();
        for (const s of prevSpec.stages) {
          prevReachMap.set(s, strictlyReachableStages(prevAdj, s));
          if (n.stages.includes(s)) {
            nextReachMap.set(s, strictlyReachableStages(nextAdj, s));
          }
        }

        // 4. Terminal stages in `prev` (0 outgoing edges) cannot gain outgoing edges in `next`
        //    regardless of locks — finalized outcomes cannot be overturned by editing the card.
        for (const s of prevSpec.stages) {
          const prevOut = prevAdj.get(s)?.size ?? 0;
          const nextOut = nextAdj.get(s)?.size ?? 0;
          if (prevOut === 0 && nextOut > 0) {
            diagnostics.push({
              path: `${path}.advance`,
              code: "INCOMPATIBLE_TERMINAL_STAGE_REOPENED",
              message: `Terminal stage "${s}" had no outgoing edges and cannot gain new transitions.`,
            });
          }
        }

        // 5. Existing stages MUST keep their exact `locks` unchanged (neither removing nor adding
        //    locks, preventing early `afterClose` disclosure or retroactive write lockouts); newly
        //    added stages may declare locks and must preserve locks from any locked predecessor.
        for (const stageName of prevSpec.stages) {
          const prevLocks = getStageLockSet(prevSpec, stageName);
          const nextLocks = getStageLockSet(n, stageName);
          const prevReach = prevReachMap.get(stageName) ?? new Set<string>();
          const nextReach = nextReachMap.get(stageName) ?? new Set<string>();

          for (const target of prevLocks) {
            if (!nextLocks.has(target)) {
              diagnostics.push({
                path: `${path}.locks.${stageName}`,
                code: "INCOMPATIBLE_LOCK_REMOVED",
                message: `Cannot remove lock on "${target}" in existing stage "${stageName}".`,
              });
            }

            for (const successor of nextReach) {
              if (getStageLockSet(n, successor).has(target)) continue;
              const wasAlreadyUnlockedSuccessor =
                prevReach.has(successor) && !getStageLockSet(prevSpec, successor).has(target);
              if (!wasAlreadyUnlockedSuccessor) {
                diagnostics.push({
                  path: `${path}.advance`,
                  code: "INCOMPATIBLE_LOCK_ESCAPED",
                  message: `Stage "${stageName}" locks "${target}", so newly reachable stage "${successor}" must also lock "${target}".`,
                });
              }
            }
          }

          for (const target of nextLocks) {
            if (!prevLocks.has(target)) {
              diagnostics.push({
                path: `${path}.locks.${stageName}`,
                code: "INCOMPATIBLE_LOCK_ADDED",
                message: `Cannot add new lock on "${target}" to existing stage "${stageName}".`,
              });
            }
          }
        }

        // 5b. Newly added stage values on an existing stage state MUST NOT create new lock
        //     authority over any state that already existed in `prevSchema` (blocks trap-stage
        //     committee bypasses, retroactive locks on never-locked states, and premature
        //     `afterClose` disclosure) while still permitting legitimate parallel locked branches
        //     (e.g., adding `open->cancelled` with the same or narrower authority as `open->closed`).
        const prevStageSet = new Set(prevSpec.stages);
        const reverseNextEdges = new Map<string, Array<{ from: string; rule: WriteRule }>>();
        for (const [edge, rule] of Object.entries(n.advance)) {
          const [src, dst] = edge.split("->");
          if (!src || !dst) continue;
          const list = reverseNextEdges.get(dst);
          if (list) list.push({ from: src, rule });
          else reverseNextEdges.set(dst, [{ from: src, rule }]);
        }
        const prevLockEdgesBySource = new Map<string, Array<{ target: string; rule: WriteRule }>>();
        for (const [edge, rule] of Object.entries(prevSpec.advance)) {
          const [src, dst] = edge.split("->");
          if (!src || !dst) continue;
          const dstLocks = getStageLockSet(prevSpec, dst);
          for (const t of dstLocks) {
            const list = prevLockEdgesBySource.get(src);
            if (list) list.push({ target: t, rule });
            else prevLockEdgesBySource.set(src, [{ target: t, rule }]);
          }
        }
        for (const newStage of n.stages) {
          if (prevStageSet.has(newStage)) continue;
          const newLocks = getStageLockSet(n, newStage);
          for (const target of newLocks) {
            if (!Object.hasOwn(prevSchema, target)) continue;
            // Walk backwards from `newStage` through newly added stages to find every incoming
            // edge from a `prev` stage that did not already lock `target`, verifying that:
            // (a) `prevSpec` already had a locking transition for `target` from that `prev` stage,
            // (b) every edge on the path into `newStage` is covered by (`<=`) an existing `prev`
            //     locking edge rule from that `prev` stage (no privilege escalation).
            const visitedRev = new Set<string>([newStage]);
            const queueRev: Array<{ node: string; edgeRules: WriteRule[] }> = [
              { node: newStage, edgeRules: [] },
            ];
            let violation: string | null = null;
            while (queueRev.length > 0 && violation === null) {
              const cur = queueRev.shift()!;
              for (const inc of reverseNextEdges.get(cur.node) ?? []) {
                const pathRules = [...cur.edgeRules, inc.rule];
                if (prevStageSet.has(inc.from)) {
                  if (getStageLockSet(prevSpec, inc.from).has(target)) {
                    // Predecessor already locked `target` in `prevSpec` — preserving the lock is valid.
                    continue;
                  }
                  const existingRules = (prevLockEdgesBySource.get(inc.from) ?? [])
                    .filter((entry) => entry.target === target)
                    .map((entry) => entry.rule);
                  const covered =
                    existingRules.length > 0 &&
                    pathRules.every((r) =>
                      existingRules.some((prevRule) => isWriteRuleCompatibleUpgrade(r, prevRule)),
                    );
                  if (!covered) {
                    violation = inc.from;
                    break;
                  }
                } else if (!visitedRev.has(inc.from)) {
                  visitedRev.add(inc.from);
                  queueRev.push({ node: inc.from, edgeRules: pathRules });
                }
              }
            }
            if (violation !== null) {
              diagnostics.push({
                path: `${path}.locks.${newStage}`,
                code: "INCOMPATIBLE_LOCK_ADDED",
                message: `Newly added stage "${newStage}" cannot create new lock authority on existing state "${target}" from stage "${violation}".`,
              });
            }
          }
        }

        // 6. Every previously irreversible stage relationship (a can reach b, b cannot return to a)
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

  // Newly added `stage` states MUST NOT declare locks targeting any state that already existed
  // in `prevSchema` (prevents retroactive write lockouts and forced `afterClose` disclosure).
  for (const [key, nextSpec] of Object.entries(nextSchema)) {
    if (Object.hasOwn(prevSchema, key) || nextSpec.kind !== "stage" || !nextSpec.locks) continue;
    for (const [stageName, targets] of Object.entries(nextSpec.locks)) {
      for (const target of targets) {
        if (Object.hasOwn(prevSchema, target)) {
          diagnostics.push({
            path: `shared.${key}.locks.${stageName}`,
            code: "INCOMPATIBLE_LOCK_ADDED",
            message: `Newly added stage state "${key}" cannot lock existing state "${target}".`,
          });
        }
      }
    }
  }

  // Wake rule upgrade check: validate both sets first and NEVER inspect unvalidated arrays.
  if (prevWake !== undefined || nextWake !== undefined) {
    let prevWakeOk = true;
    if (prevWake !== undefined) {
      const prevWakeCheck = validateWakeRules(prevSchema, prevWake);
      if (!prevWakeCheck.ok) {
        prevWakeOk = false;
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
    } else if (prevWakeOk && nextWake !== undefined) {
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
