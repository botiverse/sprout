import { MAX_ORDER_KEY_LENGTH, SPROUT_OP_REJECT_CODE } from "../constants.js";
import {
  compareOrderKeys,
  generateOrderKey,
  generateSequentialOrderKeys,
  validateOrderKey,
} from "../fractionalIndex.js";
import type { StoredListItem } from "../types.js";
import { compareCodePoints } from "../value.js";

export type OrderedListPlacement =
  | {
      readonly ok: true;
      readonly items: readonly StoredListItem[];
      readonly rebalanced: boolean;
    }
  | {
      readonly ok: false;
      readonly code: typeof SPROUT_OP_REJECT_CODE.NOT_FOUND | typeof SPROUT_OP_REJECT_CODE.VALIDATION_FAILED;
      readonly message: string;
    };

/**
 * Deterministic ordered-list insertion/move with automatic key rebalancing.
 *
 * Concurrency & DoS-resistance invariants:
 * - Never throws on any input.
 * - Stale non-adjacent `(afterId, beforeId)` anchors use `(afterId, actualNextOf(afterId))`
 *   so keys NEVER collide with concurrently inserted intervening items.
 * - When a generated fractional key exceeds `MAX_ORDER_KEY_LENGTH` (128 ASCII chars) or
 *   hits fractional bounds overflow/underflow (e.g. repeated alternating moves by a malicious
 *   member), deterministically rebalances ALL items in the list to minimal sequential keys
 *   (`a0`, `a1`, `a2`, ...) while preserving sibling items' `seq`/`owner`/`updatedBy`.
 */
export function applyOrderedListPlacement(
  items: readonly StoredListItem[],
  buildTargetItem: (orderKey: string) => StoredListItem,
  afterId: string | null | undefined,
  beforeId: string | null | undefined,
  excludeId?: string,
): OrderedListPlacement {
  const others = (excludeId ? items.filter((item) => item.id !== excludeId) : items)
    .slice()
    .sort(
      (a, b) =>
        compareOrderKeys(a.orderKey ?? "", b.orderKey ?? "") || compareCodePoints(a.id, b.id),
    );

  let insertIndex = 0;
  let beforeKey: string | null = null;
  let afterKey: string | null = null;

  if (others.length === 0) {
    if (typeof afterId === "string" || typeof beforeId === "string") {
      return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: "Anchor item not found." };
    }
    insertIndex = 0;
    beforeKey = null;
    afterKey = null;
  } else if (typeof afterId === "string" && typeof beforeId === "string") {
    const afterIdx = others.findIndex((it) => it.id === afterId);
    const beforeIdx = others.findIndex((it) => it.id === beforeId);
    if (afterIdx === -1 || beforeIdx === -1) {
      return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: "Anchor item not found." };
    }
    if (afterIdx >= beforeIdx) {
      return {
        ok: false,
        code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED,
        message: "Invalid anchor order: afterId must precede beforeId.",
      };
    }
    insertIndex = afterIdx + 1;
    beforeKey = others[afterIdx]!.orderKey ?? null;
    afterKey = others[afterIdx + 1]!.orderKey ?? null;
  } else if (typeof afterId === "string") {
    const idx = others.findIndex((it) => it.id === afterId);
    if (idx === -1) {
      return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: `Item "${afterId}" not found.` };
    }
    insertIndex = idx + 1;
    beforeKey = others[idx]!.orderKey ?? null;
    afterKey = others[idx + 1]?.orderKey ?? null;
  } else if (typeof beforeId === "string") {
    const idx = others.findIndex((it) => it.id === beforeId);
    if (idx === -1) {
      return { ok: false, code: SPROUT_OP_REJECT_CODE.NOT_FOUND, message: `Item "${beforeId}" not found.` };
    }
    insertIndex = idx;
    beforeKey = others[idx - 1]?.orderKey ?? null;
    afterKey = others[idx]!.orderKey ?? null;
  } else if (afterId === null) {
    insertIndex = 0;
    beforeKey = null;
    afterKey = others[0]!.orderKey ?? null;
  } else {
    insertIndex = others.length;
    beforeKey = others[others.length - 1]!.orderKey ?? null;
    afterKey = null;
  }

  if (beforeKey !== null && !validateOrderKey(beforeKey)) {
    return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Corrupt neighbor order key." };
  }
  if (afterKey !== null && !validateOrderKey(afterKey)) {
    return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Corrupt neighbor order key." };
  }
  if (beforeKey !== null && afterKey !== null && beforeKey >= afterKey) {
    return { ok: false, code: SPROUT_OP_REJECT_CODE.VALIDATION_FAILED, message: "Corrupt neighbor order bounds." };
  }

  let orderKey: string | null = null;
  try {
    const candidate = generateOrderKey(beforeKey, afterKey);
    if (candidate.length <= MAX_ORDER_KEY_LENGTH) {
      orderKey = candidate;
    }
  } catch {
    orderKey = null;
  }

  if (orderKey !== null) {
    const nextItems = [
      ...others.slice(0, insertIndex),
      buildTargetItem(orderKey),
      ...others.slice(insertIndex),
    ];
    return { ok: true, items: nextItems, rebalanced: false };
  }

  // Deterministic rebalance: compact all keys to `a0`, `a1`, ... without touching sibling seq/updatedBy.
  const ordered = [
    ...others.slice(0, insertIndex),
    buildTargetItem("a0"),
    ...others.slice(insertIndex),
  ];
  const freshKeys = generateSequentialOrderKeys(ordered.length);
  const rebalancedItems = ordered.map((it, idx) => ({
    ...it,
    orderKey: freshKeys[idx]!,
  }));
  return { ok: true, items: rebalancedItems, rebalanced: true };
}

