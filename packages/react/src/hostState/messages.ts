/**
 * Host-owned authoritative rejection, transport error, stage consequence, and conflict value copy.
 */
import type { SharedStateSpec, SproutOpRejectCode } from "@sprout-build/protocol";
import type { SproutLocale } from "../staticTypes.js";
import { MAX_HOST_NAME_CHARS, MAX_HOST_VALUE_CHARS, formatHostToken } from "../hostText.js";

export interface RejectMessageContext {
  readonly closedBy?: string | null;
  readonly isPoll?: boolean;
}

const REJECT_COPY_EN: Readonly<Record<SproutOpRejectCode, string>> = {
  stage_locked: "This card is closed; your change wasn't saved.",
  not_writer: "You don't have permission to edit this.",
  over_max: "Limit reached; your change wasn't saved.",
  under_min: "Minimum limit reached; your change wasn't saved.",
  conflict: "Someone else updated this first.",
  not_found: "This item is no longer available.",
  validation_failed: "This can't be saved as entered; adjust it and try again.",
  rate_limited: "Too many updates; please wait a moment.",
  snapshot_too_large: "Card data limit reached.",
};

const REJECT_COPY_ZH: Readonly<Record<SproutOpRejectCode, string>> = {
  stage_locked: "已截止，你的更改没有计入。",
  not_writer: "你没有权限修改这一项。",
  over_max: "已达上限，你的更改没有保存。",
  under_min: "已达下限，你的更改没有保存。",
  conflict: "有人刚刚改了这一项。",
  not_found: "这一项已经不存在了。",
  validation_failed: "这样填保存不了，改一下再试。",
  rate_limited: "操作过于频繁，请稍后再试。",
  snapshot_too_large: "卡片数据已达容量上限。",
};

export function formatRejectCodeMessage(
  code: SproutOpRejectCode,
  locale: SproutLocale = "en",
  ctx: RejectMessageContext = {},
): string {
  if (code === "stage_locked") {
    const who = formatHostToken(ctx.closedBy, MAX_HOST_NAME_CHARS, true);
    if (locale === "zh") {
      if (who) {
        return ctx.isPoll
          ? `${who} 截止了投票，你的选择没有计入。`
          : `${who} 已截止，你的更改没有计入。`;
      }
      return ctx.isPoll ? "投票已截止，你的选择没有计入。" : "已截止，你的更改没有计入。";
    }
    if (who) {
      return ctx.isPoll
        ? `${who} closed the poll; your choice wasn't counted.`
        : `${who} closed this; your change wasn't saved.`;
    }
    return ctx.isPoll
      ? "The poll is closed; your choice wasn't counted."
      : "This card is closed; your change wasn't saved.";
  }
  const table = locale === "zh" ? REJECT_COPY_ZH : REJECT_COPY_EN;
  return Object.hasOwn(table, code) ? table[code] : table.validation_failed;
}

export function formatTransportErrorMessage(locale: SproutLocale = "en"): string {
  return locale === "zh" ? "没保存上" : "Couldn't save";
}

export function formatStageConsequence(
  lockedKinds: readonly SharedStateSpec["kind"][],
  locale: SproutLocale = "en",
): string {
  if (lockedKinds.length === 0) {
    return locale === "zh" ? "确认后无法撤销。" : "This action cannot be undone.";
  }
  const hasPoll = lockedKinds.includes("perUser");
  const hasOther = lockedKinds.some((k) => k !== "perUser");
  if (hasPoll && !hasOther) {
    return locale === "zh"
      ? "截止后，大家就不能再投票了。"
      : "Once closed, members will no longer be able to vote.";
  }
  if (hasPoll && hasOther) {
    return locale === "zh"
      ? "截止后，大家就不能再投票或修改内容了。"
      : "Once closed, members will no longer be able to vote or make changes.";
  }
  return locale === "zh"
    ? "确认后无法撤销，大家将不能再修改内容。"
    : "This cannot be undone, and members will no longer be able to make changes.";
}

export function formatConflictValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  let raw = "";
  if (typeof value === "string") raw = value;
  else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    raw = String(value);
  } else {
    try {
      raw = JSON.stringify(value) ?? "";
    } catch {
      return "";
    }
  }
  return formatHostToken(raw, MAX_HOST_VALUE_CHARS, true);
}
