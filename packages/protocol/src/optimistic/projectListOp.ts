import {
  DEFAULT_MAX_COLLECTION_ITEMS,
  SPROUT_OP_REJECT_CODE,
} from "../constants.js";
import { applyOrderedListPlacement } from "../reducer.js";
import {
  OP_KEYS_LIST_APPEND,
  OP_KEYS_LIST_MOVE,
  OP_KEYS_LIST_REMOVE,
  OP_KEYS_LIST_UPDATE,
  hasOnlyAllowedKeys,
  isNonEmptyId,
  isValidAnchor,
} from "../state/opKeys.js";
import type {
  ActorIdentity,
  ListStateSpec,
  LocalPendingOp,
  StoredListItem,
  ViewerListState,
  ViewerStateValue,
} from "../types.js";
import { setOwnProp, validateObjectValue } from "../value.js";
import type { RejectedLocalOp } from "./validateRedacted.js";

export interface ProjectListOpContext {
  readonly spec: ListStateSpec;
  readonly env: {
    readonly opId: string;
    readonly state: string;
    readonly opType: string;
    readonly rawOp: Record<string, unknown>;
    readonly ifSeq?: number;
    readonly provisionalItemId?: string;
  };
  readonly rawOpEntry: LocalPendingOp;
  readonly actor: ActorIdentity;
  readonly current: ViewerListState;
  readonly states: Record<string, ViewerStateValue>;
  readonly rejectedLocalOps: RejectedLocalOp[];
  readonly localItemSeq: Map<string, number>;
  localGlobalSeq: number;
}

/** Applies a single optimistic `list` op; returns `true` if accepted, `false` if rejected. */
export function projectListOp(ctx: ProjectListOpContext): boolean {
  const { spec, env, actor, current, states, rejectedLocalOps, localItemSeq } = ctx;
  let localGlobalSeq = ctx.localGlobalSeq;
  const finish = (accepted: boolean): boolean => {
    ctx.localGlobalSeq = localGlobalSeq;
    return accepted;
  };
  try {
        const prev = current as ViewerListState;
        const max = spec.max ?? DEFAULT_MAX_COLLECTION_ITEMS;
        if (env.opType === "append") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_APPEND) ||
            !isValidAnchor(env.rawOp.afterId) ||
            !isValidAnchor(env.rawOp.beforeId)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "Invalid list `append` shape or anchor.",
            });
            return finish(false);
          }
          if (prev.items.length >= max) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.OVER_MAX,
              message: `List "${env.state}" reached max length ${max}.`,
            });
            return finish(false);
          }
          const validated = validateObjectValue(spec.item, env.rawOp.item);
          if (!validated) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "List item fails schema validation.",
            });
            return finish(false);
          }
          const id = env.provisionalItemId ?? `pending_${env.opId}`;
          if (prev.items.some((it) => it.id === id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: `Duplicate provisional list item id "${id}".`,
            });
            return finish(false);
          }
          const afterId = env.rawOp.afterId;
          const beforeId = env.rawOp.beforeId;
          const nextItemSeq = localGlobalSeq + 1;

          if (spec.order) {
            const placed = applyOrderedListPlacement(
              prev.items,
              (orderKey): StoredListItem => ({
                id,
                value: validated,
                owner: actor.actorId,
                seq: nextItemSeq,
                updatedBy: actor.actorId,
                orderKey,
              }),
              afterId,
              beforeId,
            );
            if (!placed.ok) {
              rejectedLocalOps.push({
                opId: env.opId,
                state: env.state,
                code: placed.code,
                message: placed.message,
              });
              return finish(false);
            }
            localItemSeq.set(`${env.state}\0${id}`, nextItemSeq);
            setOwnProp(states, env.state, { ...prev, items: placed.items });
          } else {
            if (afterId !== undefined || beforeId !== undefined) {
              rejectedLocalOps.push({
                opId: env.opId,
                state: env.state,
                code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
                message: "Anchors require order: true.",
              });
              return finish(false);
            }
            const newItem: StoredListItem = {
              id,
              value: validated,
              owner: actor.actorId,
              seq: nextItemSeq,
              updatedBy: actor.actorId,
            };
            localItemSeq.set(`${env.state}\0${id}`, nextItemSeq);
            setOwnProp(states, env.state, { ...prev, items: [...prev.items, newItem] });
          }
        } else if (env.opType === "update") {
          if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_UPDATE) || !isNonEmptyId(env.rawOp.id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "Invalid list `update` shape.",
            });
            return finish(false);
          }
          const targetId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === targetId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.NOT_FOUND,
              message: `List item "${targetId}" not found.`,
            });
            return finish(false);
          }
          if (
            spec.itemWrite !== "writers" &&
            existing.owner !== actor.actorId &&
            !actor.isAuthor
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
              message: "Only the item creator or message author can update this item.",
            });
            return finish(false);
          }
          const itemSeqKey = `${env.state}\0${existing.id}`;
          const effectiveItemSeq = localItemSeq.get(itemSeqKey) ?? existing.seq;
          if (env.ifSeq !== undefined && env.ifSeq !== effectiveItemSeq) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.CONFLICT,
              message: `List item "${existing.id}" is at seq ${effectiveItemSeq} (expected ${env.ifSeq}).`,
            });
            return finish(false);
          }
          const validated = validateObjectValue(spec.item, env.rawOp.item);
          if (!validated) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "List item update fails schema validation.",
            });
            return finish(false);
          }
          localGlobalSeq += 1;
          localItemSeq.set(itemSeqKey, localGlobalSeq);
          setOwnProp(states, env.state, {
            ...prev,
            items: prev.items.map((it) =>
              it.id === targetId ? { ...it, value: validated, updatedBy: actor.actorId } : it,
            ),
          });
        } else if (env.opType === "remove") {
          if (!hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_REMOVE) || !isNonEmptyId(env.rawOp.id)) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "Invalid list `remove` shape.",
            });
            return finish(false);
          }
          const removeId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === removeId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.NOT_FOUND,
              message: `List item "${removeId}" not found.`,
            });
            return finish(false);
          }
          if (
            spec.itemWrite !== "writers" &&
            existing.owner !== actor.actorId &&
            !actor.isAuthor
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.NOT_WRITER,
              message: "Only the item creator or message author can remove this item.",
            });
            return finish(false);
          }
          setOwnProp(states, env.state, {
            ...prev,
            items: prev.items.filter((it) => it.id !== removeId),
          });
        } else if (env.opType === "move") {
          if (
            !hasOnlyAllowedKeys(env.rawOp, OP_KEYS_LIST_MOVE) ||
            !isNonEmptyId(env.rawOp.id) ||
            !isValidAnchor(env.rawOp.afterId) ||
            !isValidAnchor(env.rawOp.beforeId)
          ) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "Invalid list `move` shape or anchor.",
            });
            return finish(false);
          }
          if (!spec.order) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
              message: "List does not enable ordering.",
            });
            return finish(false);
          }
          const moveId = env.rawOp.id;
          const existing = prev.items.find((it) => it.id === moveId);
          if (!existing) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: SPROUT_OP_REJECT_CODE.NOT_FOUND,
              message: `List item "${moveId}" not found.`,
            });
            return finish(false);
          }
          // Issue #31: `list.move` updates ONLY `orderKey` (preserving content `seq` and `updatedBy`).
          const placed = applyOrderedListPlacement(
            prev.items,
            (orderKey): StoredListItem => ({
              ...existing,
              orderKey,
            }),
            env.rawOp.afterId,
            env.rawOp.beforeId,
            moveId,
          );
          if (!placed.ok) {
            rejectedLocalOps.push({
              opId: env.opId,
              state: env.state,
              code: placed.code,
              message: placed.message,
            });
            return finish(false);
          }
          localGlobalSeq += 1;
          setOwnProp(states, env.state, { ...prev, items: placed.items });
        } else {
          rejectedLocalOps.push({
            opId: env.opId,
            state: env.state,
            code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
            message: "Unsupported list op.",
          });
          return finish(false);
        }
        return finish(true);
  } finally {
    ctx.localGlobalSeq = localGlobalSeq;
  }
}
