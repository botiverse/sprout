import { IDENTIFIER_PATTERN } from "../constants.js";
import { resolveAdvanceWakeState } from "../schema.js";
import {
  LOCAL_PENDING_OP_KEYS,
  WIRE_REQUEST_KEYS,
  hasOnlyAllowedKeys,
  isNonEmptyId,
} from "../state/opKeys.js";
import type {
  ActorIdentity,
  LocalPendingOp,
  SharedSchema,
  SharedOpRequest,
  WakeRule,
  WriteRule,
} from "../types.js";
import { hasForbiddenUnicode, isPlainObject, isSafeInt, isSafeRecordKey } from "../value.js";

export { hasOnlyAllowedKeys };

export type EnvelopeValidationResult =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly state: string;
      readonly opId: string;
      readonly ifSeq: number | undefined;
      readonly rawOp: Record<string, unknown>;
      readonly opType: string;
      readonly sourceNodeId: string | undefined;
      readonly provisionalItemId: string | undefined;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

/**
 * Strictly validates the wire (or local pending) request envelope before any state lookup.
 * Prevents type-coercion attacks (e.g. `state: ["vote"]` bypassing `Set.has` stage locks),
 * null/missing `op` crashes, invalid `ifSeq`, and oversized unknown top-level fields.
 */
export function validateRequestEnvelope(
  raw: unknown,
  allowLocalFields: boolean,
): EnvelopeValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, message: "Operation request must be a plain object." };
  }
  const allowed = allowLocalFields ? LOCAL_PENDING_OP_KEYS : WIRE_REQUEST_KEYS;
  if (!hasOnlyAllowedKeys(raw, allowed)) {
    return { ok: false, message: "Operation request contains unknown properties." };
  }
  if (!isNonEmptyId(raw.messageId)) {
    return { ok: false, message: "`messageId` must be a valid non-empty string (<= 128 chars)." };
  }
  if (!isNonEmptyId(raw.opId)) {
    return { ok: false, message: "`opId` must be a valid non-empty string (<= 128 chars)." };
  }
  if (
    typeof raw.state !== "string" ||
    !IDENTIFIER_PATTERN.test(raw.state) ||
    !isSafeRecordKey(raw.state)
  ) {
    return { ok: false, message: "`state` must be a valid state identifier (<= 48 ASCII identifier chars)." };
  }
  if (raw.ifSeq !== undefined && (!isSafeInt(raw.ifSeq) || raw.ifSeq < 0)) {
    return { ok: false, message: "`ifSeq` must be a non-negative safe integer when provided." };
  }
  if (
    !isPlainObject(raw.op) ||
    typeof raw.op.type !== "string" ||
    raw.op.type.length === 0 ||
    raw.op.type.length > 32 ||
    hasForbiddenUnicode(raw.op.type)
  ) {
    return { ok: false, message: "`op` must be a plain object with a valid string `type`." };
  }
  if (allowLocalFields) {
    if (
      raw.sourceNodeId !== undefined &&
      (typeof raw.sourceNodeId !== "string" ||
        raw.sourceNodeId.length > 128 ||
        hasForbiddenUnicode(raw.sourceNodeId))
    ) {
      return { ok: false, message: "`sourceNodeId` must be a valid string when provided." };
    }
    if (raw.enqueuedAt !== undefined && (!isSafeInt(raw.enqueuedAt) || raw.enqueuedAt < 0)) {
      return { ok: false, message: "`enqueuedAt` must be a non-negative safe integer." };
    }
    if (raw.delayedRemove !== undefined && typeof raw.delayedRemove !== "boolean") {
      return { ok: false, message: "`delayedRemove` must be a boolean when provided." };
    }
    if (raw.delayedRemove === true && raw.op.type !== "remove") {
      return { ok: false, message: "`delayedRemove` may only be set on `list.remove` operations." };
    }
    if (raw.provisionalItemId !== undefined && !isNonEmptyId(raw.provisionalItemId)) {
      return { ok: false, message: "`provisionalItemId` must be a non-empty string when provided." };
    }
  }

  return {
    ok: true,
    messageId: raw.messageId,
    state: raw.state,
    opId: raw.opId,
    ifSeq: raw.ifSeq as number | undefined,
    rawOp: raw.op,
    opType: raw.op.type,
    sourceNodeId: allowLocalFields ? (raw.sourceNodeId as string | undefined) : undefined,
    provisionalItemId: allowLocalFields ? (raw.provisionalItemId as string | undefined) : undefined,
  };
}

/**
 * Strips all client-local fields (`sourceNodeId`, `enqueuedAt`, `delayedRemove`,
 * `provisionalItemId`) so only the canonical wire fields leave the client.
 */
export function toWireOp(local: LocalPendingOp): SharedOpRequest {
  return local.ifSeq !== undefined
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
}

export function canWrite(rule: WriteRule, actor: ActorIdentity): boolean {
  if (rule === "author") return actor.isAuthor === true;
  if (rule === "channelMembers") return actor.isChannelMember === true;
  if (rule === "agent") return actor.isAgent === true && actor.isAuthor === true;
  return isPlainObject(rule) && Array.isArray(rule.users) && rule.users.includes(actor.actorId);
}

export function matchWakeRules(
  schema: SharedSchema,
  wakeRules: readonly WakeRule[] | undefined,
  stateName: string,
  opType: string,
  advancedTo?: string,
): WakeRule[] {
  if (!Array.isArray(wakeRules) || wakeRules.length === 0) return [];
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

