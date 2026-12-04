import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  MAX_ORDER_KEY_LENGTH,
  MAX_SAFE_INT,
  MAX_SNAPSHOT_BYTES,
  MIN_SAFE_INT,
  PROTOCOL_VERSION,
} from "./constants.js";
import { compareOrderKeys, generateOrderKey, validateOrderKey } from "./fractionalIndex.js";
import { getLockedStates, resolveAdvanceWakeState } from "./schema.js";
import type {
  ApplyOpResult,
  LocalPendingOp,
  SharedOpContext,
  SharedOpRequest,
  SharedSchema,
  SharedSnapshot,
  StoredCounterState,
  StoredFieldState,
  StoredListItem,
  StoredListState,
  StoredPerUserEntry,
  StoredPerUserState,
  StoredSetState,
  StoredStageState,
  StoredStateValue,
  WakeRule,
  WriteRule,
} from "./types.js";
import {
  canonicalJsonStringify,
  isSafeInt,
  isValidScalarValue,
  setOwnProp,
  utf8ByteLength,
  validateObjectValue,
} from "./value.js";

/**
 * Strips all client-local fields (`sourceNodeId`, `enqueuedAt`, `delayedRemove`,
 * `provisionalItemId`) so only the canonical wire fields leave the client.
 */
export function toWireOp(local: LocalPendingOp): SharedOpRequest {
  const wire: SharedOpRequest =
    local.ifSeq !== undefined
      ? {
          messageId: local.messageId,
          state: local.state,
          op: local.op,
          opId: local.opId,
          ifSeq: local.ifSeq,
        }
      : {
          messageId: local.messageId,
          state: local.state,
          op: local.op,
          opId: local.opId,
        };
  return wire;
}

export function canWrite(rule: WriteRule, ctx: SharedOpContext): boolean {
  if (rule === "author") return ctx.isAuthor;
  if (rule === "channelMembers") return ctx.isChannelMember;
  if (rule === "agent") return ctx.isAgent && ctx.isAuthor;
  return rule.users.includes(ctx.actorId);
}

function matchWakeRules(
  schema: SharedSchema,
  wakeRules: readonly WakeRule[] | undefined,
  stateName: string,
  opType: string,
  advancedTo?: string,
): WakeRule[] {
  if (!wakeRules || wakeRules.length === 0) return [];
  const matched: WakeRule[] = [];
  for (const rule of wakeRules) {
    if (rule.on === "advance" && advancedTo !== undefined) {
      const targetStage = resolveAdvanceWakeState(schema, rule.state);
      if (targetStage !== stateName) continue;
      const targets = Array.isArray(rule.to) ? rule.to : [rule.to];
      if (targets.includes(advancedTo)) matched.push(rule);
    } else if (rule.on === "op") {
      if (rule.state !== stateName) continue;
      if (rule.op === undefined || rule.op === opType) matched.push(rule);
    }
  }
  return matched;
}

export type OrderKeyResolution =
  | { readonly ok: true; readonly orderKey: string }
  | {
      readonly ok: false;
      readonly code: "not_found" | "validation_failed" | "order_key_overflow";
      readonly message: string;
    };

/**
 * Computes a strictly unique fractional-index order key for `list.append` / `list.move`.
 *
 * Concurrency & safety invariants:
 * - Never throws on any input (validates neighbor keys & catches edge cases cleanly).
 * - When both `afterId` and `beforeId` are provided but are no longer adjacent (due to a
 *   concurrent insertion between them), uses `(afterId, actualNextOf(afterId))` so the new
 *   key NEVER duplicates an intervening item's key.
 * - Rejects keys exceeding `MAX_ORDER_KEY_LENGTH` (128 ASCII chars) with `order_key_overflow`.
 */
export function resolveListInsertOrderKey(
  items: readonly StoredListItem[],
  afterId: string | null | undefined,
  beforeId: string | null | undefined,
  excludeId?: string,
): OrderKeyResolution {
  const others = (excludeId ? items.filter((item) => item.id !== excludeId) : items)
    .slice()
    .sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""));

  if (others.length === 0) {
    if (typeof afterId === "string" || typeof beforeId === "string") {
      return { ok: false, code: "not_found", message: "Anchor item not found." };
    }
    return { ok: true, orderKey: generateOrderKey(null, null) };
  }

  let beforeKey: string | null = null;
  let afterKey: string | null = null;

  if (typeof afterId === "string" && typeof beforeId === "string") {
    const afterIdx = others.findIndex((it) => it.id === afterId);
    const beforeIdx = others.findIndex((it) => it.id === beforeId);
    if (afterIdx === -1 || beforeIdx === -1) {
      return { ok: false, code: "not_found", message: "Anchor item not found." };
    }
    if (afterIdx >= beforeIdx) {
      return {
        ok: false,
        code: "validation_failed",
        message: "Invalid anchor order: afterId must precede beforeId.",
      };
    }
    // Always bound by `afterId`'s actual immediate neighbor so stale non-adjacent
    // anchors can never produce a key colliding with an item inserted in between.
    beforeKey = others[afterIdx]!.orderKey ?? null;
    afterKey = others[afterIdx + 1]!.orderKey ?? null;
  } else if (typeof afterId === "string") {
    const idx = others.findIndex((it) => it.id === afterId);
    if (idx === -1) {
      return { ok: false, code: "not_found", message: `Item "${afterId}" not found.` };
    }
    beforeKey = others[idx]!.orderKey ?? null;
    afterKey = others[idx + 1]?.orderKey ?? null;
  } else if (typeof beforeId === "string") {
    const idx = others.findIndex((it) => it.id === beforeId);
    if (idx === -1) {
      return { ok: false, code: "not_found", message: `Item "${beforeId}" not found.` };
    }
    beforeKey = others[idx - 1]?.orderKey ?? null;
    afterKey = others[idx]!.orderKey ?? null;
  } else if (afterId === null) {
    beforeKey = null;
    afterKey = others[0]!.orderKey ?? null;
  } else {
    beforeKey = others[others.length - 1]!.orderKey ?? null;
    afterKey = null;
  }

  if (beforeKey !== null && !validateOrderKey(beforeKey)) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order key." };
  }
  if (afterKey !== null && !validateOrderKey(afterKey)) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order key." };
  }
  if (beforeKey !== null && afterKey !== null && beforeKey >= afterKey) {
    return { ok: false, code: "validation_failed", message: "Corrupt neighbor order bounds." };
  }

  let orderKey: string;
  try {
    orderKey = generateOrderKey(beforeKey, afterKey);
  } catch {
    return { ok: false, code: "order_key_overflow", message: "Failed to allocate order key within bounds." };
  }

  if (orderKey.length > MAX_ORDER_KEY_LENGTH) {
    return {
      ok: false,
      code: "order_key_overflow",
      message: `Order key length (${orderKey.length}) exceeds limit (${MAX_ORDER_KEY_LENGTH}).`,
    };
  }

  return { ok: true, orderKey };
}

function normalizeZero<T>(v: T): T {
  return (typeof v === "number" && Object.is(v, -0) ? 0 : v) as T;
}

/**
 * Pure, deterministic, never-throwing authoritative reducer for Sprout V2 shared state.
 *
 * Validation order is fixed across all implementations (Web, Server, Android, iOS):
 * 1. `opId` idempotency check
 * 2. State existence
 * 3. Stage lock check (`stage_locked`)
 * 4. Permission check (`not_writer`)
 * 5. Kind-specific op, value, bounds, item existence, `ifSeq` `conflict`, `order_key_overflow`
 * 6. Canonical UTF-8 snapshot byte-budget check (`snapshot_too_large` <= 64 KiB)
 */
export function applySharedOp(
  schema: SharedSchema,
  snapshot: SharedSnapshot,
  request: SharedOpRequest,
  ctx: SharedOpContext,
): ApplyOpResult {
  if (ctx.seenOpIds?.has(request.opId)) {
    return {
      ok: true,
      snapshot,
      seq: snapshot.seq,
      idempotent: true,
      newlyLockedStates: [],
      destroyAnonymousKeysFor: [],
      triggeredWakes: [],
    };
  }

  if (!Object.hasOwn(schema, request.state)) {
    return {
      ok: false,
      code: "validation_failed",
      message: `Unknown shared state "${request.state}".`,
    };
  }

  const spec = schema[request.state]!;
  const prevLocked = new Set(getLockedStates(schema, snapshot));
  if (prevLocked.has(request.state)) {
    return {
      ok: false,
      code: "stage_locked",
      message: `State "${request.state}" is locked by the current stage.`,
    };
  }

  const currentStored = Object.hasOwn(snapshot.states, request.state)
    ? snapshot.states[request.state]
    : undefined;
  if (!currentStored || currentStored.kind !== spec.kind) {
    return {
      ok: false,
      code: "validation_failed",
      message: `Snapshot state "${request.state}" does not match schema kind "${spec.kind}".`,
    };
  }

  const nextSeq = snapshot.seq + 1;
  let nextStateValue: StoredStateValue;
  let advancedTo: string | undefined;
  let generatedItemId: string | undefined;
  let anonymousTarget = false;

  switch (spec.kind) {
    case "field": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to write this field." };
      }
      if (request.op.type !== "set") {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${request.op.type}" for field.` };
      }
      const prev = currentStored as StoredFieldState;
      if (request.ifSeq !== undefined && request.ifSeq !== prev.seq) {
        return {
          ok: false,
          code: "conflict",
          message: `Field "${request.state}" was modified at seq ${prev.seq} (expected ${request.ifSeq}).`,
          conflict: {
            currentSeq: prev.seq,
            currentValue: prev.value,
            updatedBy: prev.updatedBy,
          },
        };
      }
      if (request.op.value !== null && !isValidScalarValue(spec.value, request.op.value)) {
        return { ok: false, code: "validation_failed", message: "Field value fails schema validation." };
      }
      nextStateValue = {
        kind: "field",
        value: normalizeZero(request.op.value),
        seq: nextSeq,
        updatedBy: ctx.actorId,
      };
      break;
    }

    case "perUser": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to write this perUser state." };
      }
      anonymousTarget = spec.anonymous === true;
      const entryKey = anonymousTarget ? ctx.actorKey : ctx.actorId;
      if (!entryKey) {
        return {
          ok: false,
          code: "validation_failed",
          message: "Anonymous perUser op requires server-derived `actorKey`.",
        };
      }
      const prev = currentStored as StoredPerUserState;
      const entries: Record<string, StoredPerUserEntry> = {};
      for (const [k, v] of Object.entries(prev.entries)) {
        setOwnProp(entries, k, v);
      }

      if (request.op.type === "set") {
        if (!isValidScalarValue(spec.value, request.op.value)) {
          return { ok: false, code: "validation_failed", message: "perUser value fails schema validation." };
        }
        setOwnProp(entries, entryKey, {
          value: normalizeZero(request.op.value),
          seq: nextSeq,
          updatedAt: ctx.timestamp,
        });
      } else if (request.op.type === "clear") {
        delete entries[entryKey];
      } else {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${request.op.type}" for perUser.` };
      }

      nextStateValue = {
        kind: "perUser",
        entries,
        seq: nextSeq,
      };
      break;
    }

    case "set": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to modify this set." };
      }
      const prev = currentStored as StoredSetState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
      if (request.op.type === "add" && "value" in request.op) {
        const val = normalizeZero(request.op.value);
        if (!isValidScalarValue(spec.value, val)) {
          return { ok: false, code: "validation_failed", message: "Set element fails schema validation." };
        }
        if (prev.items.includes(val)) {
          nextStateValue = { kind: "set", items: [...prev.items], seq: nextSeq };
        } else {
          if (prev.items.length >= max) {
            return { ok: false, code: "over_max", message: `Set "${request.state}" reached max size ${max}.` };
          }
          nextStateValue = { kind: "set", items: [...prev.items, val], seq: nextSeq };
        }
      } else if (request.op.type === "remove" && "value" in request.op) {
        const removeVal = normalizeZero(request.op.value);
        if (!isValidScalarValue(spec.value, removeVal)) {
          return { ok: false, code: "validation_failed", message: "Set element fails schema validation." };
        }
        nextStateValue = {
          kind: "set",
          items: prev.items.filter((item) => item !== removeVal),
          seq: nextSeq,
        };
      } else {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${request.op.type}" for set.` };
      }
      break;
    }

    case "list": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to modify this list." };
      }
      const prev = currentStored as StoredListState;
      const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;

      if (request.op.type === "append") {
        if (prev.items.length >= max) {
          return { ok: false, code: "over_max", message: `List "${request.state}" reached max length ${max}.` };
        }
        const validatedItem = validateObjectValue(spec.item, request.op.item);
        if (!validatedItem) {
          return { ok: false, code: "validation_failed", message: "List item fails schema validation." };
        }
        const itemId = ctx.generatedItemId ?? `item_${nextSeq}`;
        generatedItemId = itemId;

        if (spec.order) {
          const pos = resolveListInsertOrderKey(prev.items, request.op.afterId, request.op.beforeId);
          if (!pos.ok) {
            return { ok: false, code: pos.code, message: pos.message };
          }
          const newItem: StoredListItem = {
            id: itemId,
            value: validatedItem,
            owner: ctx.actorId,
            seq: nextSeq,
            updatedBy: ctx.actorId,
            orderKey: pos.orderKey,
          };
          const items = [...prev.items, newItem].sort((a, b) =>
            compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""),
          );
          nextStateValue = { kind: "list", items, seq: nextSeq };
        } else {
          if (request.op.afterId !== undefined || request.op.beforeId !== undefined) {
            return {
              ok: false,
              code: "validation_failed",
              message: `List "${request.state}" does not enable ordering; positional anchors are not allowed.`,
            };
          }
          const newItem: StoredListItem = {
            id: itemId,
            value: validatedItem,
            owner: ctx.actorId,
            seq: nextSeq,
            updatedBy: ctx.actorId,
          };
          nextStateValue = { kind: "list", items: [...prev.items, newItem], seq: nextSeq };
        }
      } else if (request.op.type === "update") {
        const targetId = request.op.id;
        const idx = prev.items.findIndex((it) => it.id === targetId);
        if (idx === -1) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
        }
        const existing = prev.items[idx]!;
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: "not_writer",
            message: "Only the item creator or message author can update this item.",
          };
        }
        if (request.ifSeq !== undefined && request.ifSeq !== existing.seq) {
          return {
            ok: false,
            code: "conflict",
            message: `List item "${existing.id}" was modified at seq ${existing.seq} (expected ${request.ifSeq}).`,
            conflict: {
              currentSeq: existing.seq,
              currentValue: existing.value,
              updatedBy: existing.updatedBy,
            },
          };
        }
        const validatedItem = validateObjectValue(spec.item, request.op.item);
        if (!validatedItem) {
          return { ok: false, code: "validation_failed", message: "List item update fails schema validation." };
        }
        const items = prev.items.slice();
        items[idx] = {
          ...existing,
          value: validatedItem,
          seq: nextSeq,
          updatedBy: ctx.actorId,
        };
        nextStateValue = { kind: "list", items, seq: nextSeq };
      } else if (request.op.type === "remove" && "id" in request.op) {
        const targetId = request.op.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
        }
        if (
          spec.itemWrite !== "writers" &&
          existing.owner !== ctx.actorId &&
          !ctx.isAuthor
        ) {
          return {
            ok: false,
            code: "not_writer",
            message: "Only the item creator or message author can remove this item.",
          };
        }
        nextStateValue = {
          kind: "list",
          items: prev.items.filter((it) => it.id !== targetId),
          seq: nextSeq,
        };
      } else if (request.op.type === "move") {
        if (!spec.order) {
          return { ok: false, code: "validation_failed", message: `List "${request.state}" does not enable ordering.` };
        }
        const targetId = request.op.id;
        const existing = prev.items.find((it) => it.id === targetId);
        if (!existing) {
          return { ok: false, code: "not_found", message: `List item "${targetId}" not found.` };
        }
        const pos = resolveListInsertOrderKey(
          prev.items,
          request.op.afterId,
          request.op.beforeId,
          existing.id,
        );
        if (!pos.ok) {
          return { ok: false, code: pos.code, message: pos.message };
        }
        const items = prev.items
          .map((it) =>
            it.id === existing.id
              ? { ...it, orderKey: pos.orderKey, seq: nextSeq, updatedBy: ctx.actorId }
              : it,
          )
          .sort((a, b) => compareOrderKeys(a.orderKey ?? "", b.orderKey ?? ""));
        nextStateValue = { kind: "list", items, seq: nextSeq };
      } else {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${request.op.type}" for list.` };
      }
      break;
    }

    case "counter": {
      if (!canWrite(spec.write, ctx)) {
        return { ok: false, code: "not_writer", message: "Actor is not permitted to update this counter." };
      }
      if (request.op.type !== "add" || !("delta" in request.op) || !isSafeInt(request.op.delta)) {
        return { ok: false, code: "validation_failed", message: "Counter `add` requires a safe integer `delta`." };
      }
      const prev = currentStored as StoredCounterState;
      const nextValue = prev.value + request.op.delta;
      const effectiveMax = spec.max !== undefined ? Math.min(spec.max, MAX_SAFE_INT) : MAX_SAFE_INT;
      const effectiveMin = spec.min !== undefined ? Math.max(spec.min, MIN_SAFE_INT) : MIN_SAFE_INT;
      if (nextValue > effectiveMax) {
        return { ok: false, code: "over_max", message: `Counter "${request.state}" would exceed max ${effectiveMax}.` };
      }
      if (nextValue < effectiveMin) {
        return { ok: false, code: "under_min", message: `Counter "${request.state}" would drop below min ${effectiveMin}.` };
      }
      nextStateValue = { kind: "counter", value: normalizeZero(nextValue), seq: nextSeq };
      break;
    }

    case "stage": {
      if (request.op.type !== "advance") {
        return { ok: false, code: "validation_failed", message: `Unsupported op "${request.op.type}" for stage.` };
      }
      const prev = currentStored as StoredStageState;
      const edge = `${prev.current}->${request.op.to}`;
      if (!Object.hasOwn(spec.advance, edge)) {
        return {
          ok: false,
          code: "validation_failed",
          message: `Stage transition "${edge}" is not declared.`,
        };
      }
      const edgeRule = spec.advance[edge]!;
      if (!canWrite(edgeRule, ctx)) {
        return {
          ok: false,
          code: "not_writer",
          message: `Actor is not permitted to advance stage "${request.state}" along "${edge}".`,
        };
      }
      advancedTo = request.op.to;
      nextStateValue = {
        kind: "stage",
        current: request.op.to,
        seq: nextSeq,
        updatedBy: ctx.actorId,
      };
      break;
    }
  }

  const nextStates: Record<string, StoredStateValue> = {};
  for (const [k, v] of Object.entries(snapshot.states)) {
    setOwnProp(nextStates, k, v);
  }
  setOwnProp(nextStates, request.state, nextStateValue);

  const nextSnapshot: SharedSnapshot = {
    protocolVersion: PROTOCOL_VERSION,
    seq: nextSeq,
    states: nextStates,
  };

  if (utf8ByteLength(canonicalJsonStringify(nextSnapshot)) > MAX_SNAPSHOT_BYTES) {
    return {
      ok: false,
      code: "snapshot_too_large",
      message: `Canonical snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes.`,
    };
  }

  const nextLocked = getLockedStates(schema, nextSnapshot);
  const newlyLockedStates = nextLocked.filter((k) => !prevLocked.has(k));
  const anonymityMode = ctx.anonymityMode ?? "hmac_until_lock";
  const destroyAnonymousKeysFor =
    anonymityMode === "hmac_until_lock"
      ? newlyLockedStates.filter((k) => {
          const target = Object.hasOwn(schema, k) ? schema[k] : undefined;
          return target?.kind === "perUser" && target.anonymous === true;
        })
      : [];

  const triggeredWakes = matchWakeRules(
    schema,
    ctx.wakeRules,
    request.state,
    request.op.type,
    advancedTo,
  );

  return {
    ok: true,
    snapshot: nextSnapshot,
    seq: nextSeq,
    idempotent: false,
    event: {
      seq: nextSeq,
      opId: request.opId,
      timestamp: ctx.timestamp,
      actorId: anonymousTarget ? null : ctx.actorId,
      state: request.state,
      op: request.op,
      ...(generatedItemId !== undefined ? { generatedItemId } : {}),
    },
    newlyLockedStates,
    destroyAnonymousKeysFor,
    triggeredWakes,
  };
}
