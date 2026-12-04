/**
 * Host-owned authoritative UX state helpers & default headless chrome
 * aligned with `raft-design` (`cards-in-messages.md`, Kirby v1).
 *
 * Security & UX invariants:
 * - Rejection copy comes exclusively from the closed `SproutOpRejectCode` enum (never card-authored).
 * - `conflict` NEVER renders in the rejection row; it renders inline under the conflicting input.
 * - Delayed `list.remove` renders `"Removed · Undo"` / `"已移除 · 撤销"` in place inside the list.
 * - Irreversible `stage.advance` confirmation renders as a modal dialog with human consequence text
 *   (zero raw schema keys) and the exact action label on a neutral primary button (never red).
 * - Transparency lines come exclusively from statically extracted `SproutDeclaration` + host `anonymityMode`;
 *   Tier A (`hmac_persistent`) NEVER claims "Anonymous" / "匿名", and missing names are never faked as "Agent"/"作者".
 */
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type {
  AnonymityMode,
  SharedStateSpec,
  SproutDeclaration,
  SproutOpRejectCode,
  ViewerSnapshot,
} from "@sprout/protocol";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostStageHeaderBadge,
  HostTransparencyInfo,
  HostWakeLogEntry,
  SproutLocale,
} from "./staticTypes";
import {
  MAX_HOST_NAME_CHARS,
  MAX_HOST_VALUE_CHARS,
  MAX_STAGE_NAME_CHARS,
  formatStageConfirmTitle,
  formatStageFallbackAction,
  sanitizeHostDisplayText,
} from "./hostText";

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  } catch {
    return false;
  }
}

function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

function readSafeProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    return desc && "value" in desc ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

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
    const who = sanitizeHostDisplayText(ctx.closedBy, MAX_HOST_NAME_CHARS);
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
  return sanitizeHostDisplayText(raw, MAX_HOST_VALUE_CHARS);
}

export interface DeriveTransparencyOptions {
  readonly locale?: SproutLocale;
  readonly anonymityMode?: AnonymityMode;
  readonly authorName?: string;
  readonly agentName?: string;
  /** Fallback card sender/source display name when `authorName` or `agentName` is not supplied separately. */
  readonly sourceName?: string;
  readonly wakeLogs?: readonly HostWakeLogEntry[];
}

export function deriveHostTransparency(
  declaration: SproutDeclaration | null | undefined,
  options: DeriveTransparencyOptions = {},
): HostTransparencyInfo {
  const safeOpts = isPlainRecord(options) ? options : {};
  const rawLocale = readSafeProp(safeOpts, "locale");
  const locale: SproutLocale = rawLocale === "zh" ? "zh" : "en";
  // Conservative default (weakest claim): never claim "Anonymous / untraceable" unless host explicitly sets it.
  const anonymityMode = readSafeProp(safeOpts, "anonymityMode") ?? "hmac_persistent";
  const safeSource = sanitizeHostDisplayText(
    readSafeProp(safeOpts, "sourceName") as string | undefined,
    MAX_HOST_NAME_CHARS,
  );
  const author =
    sanitizeHostDisplayText(
      readSafeProp(safeOpts, "authorName") as string | undefined,
      MAX_HOST_NAME_CHARS,
    ) || safeSource;
  const agent =
    sanitizeHostDisplayText(
      readSafeProp(safeOpts, "agentName") as string | undefined,
      MAX_HOST_NAME_CHARS,
    ) || safeSource;

  const wakeLogs: HostWakeLogEntry[] = [];
  const rawWakeLogs = readSafeProp(safeOpts, "wakeLogs");
  if (safeIsArray(rawWakeLogs)) {
    try {
      const lim = Math.min(rawWakeLogs.length, 64);
      for (let i = 0; i < lim; i++) {
        const d = Object.getOwnPropertyDescriptor(rawWakeLogs, i);
        const log = d && "value" in d ? d.value : undefined;
        if (!isPlainRecord(log)) continue;
        wakeLogs.push({
          agentName: sanitizeHostDisplayText(
            readSafeProp(log, "agentName") as string | undefined,
            MAX_HOST_NAME_CHARS,
          ),
          time: sanitizeHostDisplayText(readSafeProp(log, "time") as string | undefined, 24),
        });
      }
    } catch {
      // Ignore hostile proxy traps on wakeLogs.
    }
  }

  if (!isPlainRecord(declaration)) {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }
  const sharedObj = readSafeProp(declaration, "shared");
  if (!isPlainRecord(sharedObj)) {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }

  const visSeen = new Set<string>();
  const visibilityLines: string[] = [];
  let hasAnonymous = false;

  try {
    for (const key of Object.keys(sharedObj)) {
      const spec = readSafeProp(sharedObj, key);
      if (!isPlainRecord(spec)) continue;
      const specRead = readSafeProp(spec, "read");
      if (typeof specRead === "string") {
        let line: string | null = null;
        if (specRead === "afterClose") {
          line = locale === "zh" ? "截止后公布结果" : "Results are shown after the poll closes";
        } else if (specRead === "own") {
          line = locale === "zh" ? "每人只看得到自己的" : "Everyone sees only their own entry";
        } else if (specRead === "author") {
          line = author
            ? locale === "zh"
              ? `只有 ${author} 看得到每个人的选择`
              : `Only ${author} can see individual choices`
            : locale === "zh"
              ? "发这张卡片的人能看到每个人的选择"
              : "Whoever sent this card sees each person's choice";
        }
        if (line && !visSeen.has(line)) {
          visSeen.add(line);
          visibilityLines.push(line);
        }
      }
      if (readSafeProp(spec, "kind") === "perUser" && readSafeProp(spec, "anonymous") === true) {
        hasAnonymous = true;
      }
    }
  } catch {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }

  let anonymityLine: string | null = null;
  if (hasAnonymous) {
    if (anonymityMode === "hmac_until_lock") {
      anonymityLine =
        locale === "zh"
          ? "匿名：截止后谁也查不出谁投了什么"
          : "Anonymous: identities cannot be traced after closing";
    } else if (anonymityMode === "one_way") {
      anonymityLine =
        locale === "zh"
          ? "匿名：不记录谁投了什么，投了不能改"
          : "Anonymous: identities are not recorded; choices cannot be changed";
    } else {
      // Tier A (`hmac_persistent`): NEVER claim "Anonymous" / "匿名" when keys are not destroyed.
      anonymityLine = locale === "zh" ? "投票人不公开" : "Voters are not shown publicly";
    }
  }

  const wakeSeen = new Set<string>();
  const wakeLines: string[] = [];
  const rawWake = readSafeProp(declaration, "wake");
  if (safeIsArray(rawWake)) {
    try {
      const lim = Math.min(rawWake.length, 64);
      for (let i = 0; i < lim; i++) {
        const d = Object.getOwnPropertyDescriptor(rawWake, i);
        const rule = d && "value" in d ? d.value : undefined;
        if (!isPlainRecord(rule)) continue;
        const line =
          readSafeProp(rule, "on") === "advance"
            ? agent
              ? locale === "zh"
                ? `截止时会通知 ${agent}`
                : `Notifies ${agent} when closed`
              : locale === "zh"
                ? "截止时会通知发这张卡片的 agent"
                : "Notifies the agent that sent this card when closed"
            : agent
              ? locale === "zh"
                ? `你提交后 ${agent} 会接着处理`
                : `${agent} continues once you submit`
              : locale === "zh"
                ? "你提交后，发这张卡片的 agent 会接着处理"
                : "The agent that sent this card continues once you submit";
        if (!wakeSeen.has(line)) {
          wakeSeen.add(line);
          wakeLines.push(line);
        }
      }
    } catch {
      // Ignore hostile proxy traps on wake rules.
    }
  }

  return { visibilityLines, anonymityLine, wakeLines, wakeLogs };
}

function readStringArraySafe(raw: unknown): string[] | null {
  if (!safeIsArray(raw)) return null;
  try {
    const lim = Math.min(raw.length, 64);
    const out: string[] = [];
    for (let i = 0; i < lim; i++) {
      const d = Object.getOwnPropertyDescriptor(raw, i);
      if (d && "value" in d && typeof d.value === "string") {
        out.push(d.value);
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function deriveStageBadge(
  declaration: SproutDeclaration | null | undefined,
  snapshot: ViewerSnapshot | null | undefined,
): HostStageHeaderBadge | null {
  if (!isPlainRecord(declaration)) return null;
  const sharedObj = readSafeProp(declaration, "shared");
  if (!isPlainRecord(sharedObj)) return null;
  const statesRaw = isPlainRecord(snapshot) ? readSafeProp(snapshot, "states") : null;
  const statesMap = isPlainRecord(statesRaw) ? statesRaw : null;

  try {
    for (const name of Object.keys(sharedObj)) {
      const spec = readSafeProp(sharedObj, name);
      if (!isPlainRecord(spec) || readSafeProp(spec, "kind") !== "stage") continue;
      const declaredStages = readStringArraySafe(readSafeProp(spec, "stages"));
      const rawSt = statesMap ? readSafeProp(statesMap, name) : undefined;
      const stCurrent =
        isPlainRecord(rawSt) && typeof readSafeProp(rawSt, "current") === "string"
          ? (readSafeProp(rawSt, "current") as string)
          : undefined;
      const validStCurrent =
        stCurrent !== undefined &&
        (!declaredStages || declaredStages.length === 0 || declaredStages.includes(stCurrent))
          ? stCurrent
          : undefined;
      const specInitial = readSafeProp(spec, "initial");
      const rawCurrent =
        validStCurrent ??
        (typeof specInitial === "string" ? specInitial : undefined) ??
        declaredStages?.[0];
      const current = sanitizeHostDisplayText(rawCurrent, MAX_STAGE_NAME_CHARS);
      if (!current) continue;
      const successStages = readStringArraySafe(readSafeProp(spec, "successStages"));
      const isSuccess =
        successStages !== null &&
        rawCurrent !== undefined &&
        successStages.includes(rawCurrent);
      return { label: current, tone: isSuccess ? "success" : "neutral" };
    }
  } catch {
    return null;
  }
  return null;
}

const ROW_BASE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "8px 12px",
  fontSize: 12,
  lineHeight: 1.4,
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
};

const NEUTRAL_ROW: CSSProperties = {
  ...ROW_BASE,
  color: "var(--sprout-fg-muted, #475569)",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
};

const TRANSPORT_ROW: CSSProperties = {
  ...ROW_BASE,
  color: "var(--sprout-warning, #b45309)",
  backgroundColor: "var(--sprout-bg-raised, rgba(180,83,9,0.06))",
};

const INLINE_REMOVED_ROW: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "6px 8px",
  fontSize: 12,
  lineHeight: 1.4,
  borderRadius: 6,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
};

const INLINE_CONFLICT_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  marginTop: 6,
  padding: "6px 10px",
  fontSize: 12,
  lineHeight: 1.4,
  borderRadius: 6,
  color: "var(--sprout-fg-muted, #475569)",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
};

const TRANSPARENCY_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "4px 12px",
  padding: "6px 12px",
  fontSize: 12,
  lineHeight: 1.4,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
};

const BTN_NEUTRAL: CSSProperties = {
  padding: "4px 10px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, inherit)",
};

const BTN_PRIMARY: CSSProperties = {
  padding: "6px 12px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid transparent",
  backgroundColor: "var(--sprout-accent, #2563eb)",
  color: "var(--sprout-accent-fg, #ffffff)",
};

const BTN_GHOST: CSSProperties = {
  padding: "4px 8px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 500,
  cursor: "pointer",
  border: "none",
  backgroundColor: "transparent",
  color: "var(--sprout-fg-muted, #475569)",
};

const DIALOG_BACKDROP: CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 50,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
  backgroundColor: "rgba(15, 23, 42, 0.45)",
};

const DIALOG_PANEL: CSSProperties = {
  width: "100%",
  maxWidth: 400,
  borderRadius: 12,
  padding: 16,
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, #0f172a)",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.28))",
  boxShadow: "0 12px 32px rgba(0,0,0,0.2)",
};

/** Inline host placeholder spliced into the removed item's exact list position (`Removed · Undo`). */
export function DefaultInlineRemoved({
  item,
  locale,
  readOnly = false,
  onUndo,
}: {
  readonly item: HostDelayedRemoveItem;
  readonly locale: SproutLocale;
  readonly readOnly?: boolean;
  readonly onUndo: (opId: string) => void;
}): ReactNode {
  return (
    <div
      key={`rm_${item.opId}`}
      data-sprout-delayed-remove={item.opId}
      data-sprout-inline-remove=""
      role="status"
      style={INLINE_REMOVED_ROW}
      onClick={(e) => e.stopPropagation()}
    >
      <span>{locale === "zh" ? "已移除" : "Removed"}</span>
      {!readOnly ? (
        <>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            data-sprout-undo-remove={item.opId}
            style={{ ...BTN_GHOST, padding: "0 4px", fontWeight: 600, color: "var(--sprout-fg, inherit)" }}
            onClick={(e) => {
              e.stopPropagation();
              onUndo(item.opId);
            }}
          >
            {locale === "zh" ? "撤销" : "Undo"}
          </button>
        </>
      ) : null}
    </div>
  );
}

/**
 * Inline host conflict row rendered directly beneath the conflicting input control.
 * Truncates long remote values to a single line via CSS ellipsis (click to toggle full text)
 * with two equal neutral buttons (`Use mine` / `用我的` and `Use {name}'s` / `用 {name} 的`
 * or `Use the new one` / `用新的` when unnamed). In read-only mode, buttons are omitted.
 */
export function DefaultInlineConflict({
  conflict,
  locale,
  readOnly = false,
  onUseMine,
  onUseTheirs,
}: {
  readonly conflict: HostConflictNotice;
  readonly locale: SproutLocale;
  readonly readOnly?: boolean;
  readonly onUseMine: () => void;
  readonly onUseTheirs: () => void;
}): ReactNode {
  const conflictKey = `${conflict.state}:${conflict.conflict.currentSeq}`;
  const [expandedKey, setExpandedKey] = useState("");
  const expanded = expandedKey === conflictKey;
  const remoteVal = formatConflictValue(conflict.conflict.currentValue);
  const otherName = sanitizeHostDisplayText(conflict.conflict.updatedBy, MAX_HOST_NAME_CHARS);

  const summary = otherName
    ? locale === "zh"
      ? `${otherName} 刚把它改成了「${remoteVal}」`
      : `${otherName} just changed this to "${remoteVal}"`
    : locale === "zh"
      ? `刚被改成了「${remoteVal}」`
      : `Just changed to "${remoteVal}"`;

  const theirsLabel = otherName
    ? locale === "zh"
      ? `用 ${otherName} 的`
      : `Use ${otherName}'s`
    : locale === "zh"
      ? "用新的"
      : "Use the new one";

  return (
    <div
      data-sprout-conflict=""
      data-sprout-inline-conflict=""
      data-conflict-state={conflict.state}
      role="status"
      style={INLINE_CONFLICT_ROW}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        data-sprout-conflict-value=""
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation();
          setExpandedKey((k) => (k === conflictKey ? "" : conflictKey));
        }}
        style={{
          flex: "1 1 180px",
          minWidth: 0,
          textAlign: "left",
          padding: 0,
          border: "none",
          background: "transparent",
          color: "inherit",
          font: "inherit",
          cursor: "pointer",
          ...(expanded
            ? { whiteSpace: "normal", overflowWrap: "anywhere" }
            : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
        }}
      >
        {summary}
      </button>
      {!readOnly ? (
        <span style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            data-sprout-conflict-mine=""
            style={BTN_NEUTRAL}
            onClick={(e) => {
              e.stopPropagation();
              onUseMine();
            }}
          >
            {locale === "zh" ? "用我的" : "Use mine"}
          </button>
          <button
            type="button"
            data-sprout-conflict-theirs=""
            style={BTN_NEUTRAL}
            onClick={(e) => {
              e.stopPropagation();
              onUseTheirs();
            }}
          >
            {theirsLabel}
          </button>
        </span>
      ) : null}
    </div>
  );
}

/**
 * Accessible zero-dependency default host chrome implementing Kirby's `raft-design#1608` rules:
 * - Irreversible `stage.advance`: modal dialog (`role="alertdialog"`) with question-form 2-line title,
 *   plain consequence, action-named primary button, and host `sourceFooter` attribution (closed when read-only).
 * - Rule rejections: neutral gray, `role="status"`, single line, no toast (`conflict` never routed here).
 * - Transport failures: amber/orange + per-op Retry (same `opId`); Retry omitted while read-only.
 * - Fallback conflict / delayed-remove rows ONLY when unanchored (same styling as inline rows).
 * - Transparency row: read visibility, honest anonymity phrasing, and agent wake logs (`foreground-hint`).
 */
export function DefaultHostChrome({
  locale,
  readOnly = false,
  sourceName,
  sourceIcon,
  rejection,
  ruleRejection,
  transportFailures,
  conflict,
  conflicts,
  delayedRemoves,
  pendingStageConfirm,
  transparency,
  onRetryTransport,
  onConflictKeepMine,
  onConflictUseTheirs,
  onUndoDelayedRemove,
  onConfirmStage,
  onCancelStage,
}: HostChromeRenderProps): ReactNode {
  const resolvedRule =
    ruleRejection !== undefined
      ? ruleRejection
      : rejection?.kind === "rule"
        ? rejection
        : null;
  const resolvedTransports =
    transportFailures !== undefined
      ? transportFailures
      : rejection?.kind === "transport"
        ? [rejection]
        : [];
  const resolvedConflicts =
    conflicts !== undefined ? conflicts : conflict ? [conflict] : [];
  const activeStageConfirm = readOnly ? null : pendingStageConfirm;

  const hasTransparency =
    transparency.visibilityLines.length > 0 ||
    transparency.anonymityLine !== null ||
    transparency.wakeLines.length > 0 ||
    transparency.wakeLogs.length > 0;

  if (
    !resolvedRule &&
    resolvedTransports.length === 0 &&
    resolvedConflicts.length === 0 &&
    delayedRemoves.length === 0 &&
    !activeStageConfirm &&
    !hasTransparency
  ) {
    return null;
  }

  const dialogSourceLabel =
    sanitizeHostDisplayText(sourceName, MAX_HOST_NAME_CHARS) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");
  const confirmTitle = activeStageConfirm
    ? formatStageConfirmTitle(activeStageConfirm.targetStage, locale)
    : "";
  const confirmActionLabel = activeStageConfirm
    ? formatStageFallbackAction(activeStageConfirm.targetStage, locale)
    : "";

  return (
    <>
      {activeStageConfirm ? (
        <div
          data-sprout-stage-confirm=""
          role="alertdialog"
          aria-modal="true"
          aria-label={confirmTitle}
          style={DIALOG_BACKDROP}
        >
          <div style={{ ...DIALOG_PANEL, padding: 0, overflow: "hidden" }}>
            <div style={{ padding: 16 }}>
              <div
                style={{
                  fontSize: 14,
                  fontWeight: 700,
                  marginBottom: 6,
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {confirmTitle}
              </div>
              <div style={{ fontSize: 14, lineHeight: 1.5, color: "var(--sprout-fg-muted, #475569)" }}>
                {activeStageConfirm.consequence}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
                <button type="button" style={BTN_GHOST} onClick={onCancelStage}>
                  {locale === "zh" ? "取消" : "Cancel"}
                </button>
                <button
                  type="button"
                  data-sprout-stage-confirm-btn=""
                  style={BTN_PRIMARY}
                  onClick={onConfirmStage}
                >
                  {confirmActionLabel}
                </button>
              </div>
            </div>
            <div
              data-sprout-source-footer=""
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "8px 16px",
                fontSize: 12,
                color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
                borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.22))",
              }}
            >
              {sourceIcon ? <span style={{ display: "inline-flex", width: 16, height: 16 }}>{sourceIcon}</span> : null}
              <span style={{ fontWeight: 600 }}>{dialogSourceLabel}</span>
            </div>
          </div>
        </div>
      ) : null}

      {delayedRemoves.map((item) => (
        <div key={item.opId} style={{ padding: "4px 12px" }}>
          <DefaultInlineRemoved
            item={item}
            locale={locale}
            readOnly={readOnly}
            onUndo={onUndoDelayedRemove}
          />
        </div>
      ))}

      {resolvedConflicts.map((c) => (
        <div key={c.state} style={{ padding: "4px 12px" }}>
          <DefaultInlineConflict
            conflict={c}
            locale={locale}
            readOnly={readOnly}
            onUseMine={() => onConflictKeepMine(c.state)}
            onUseTheirs={() => onConflictUseTheirs(c.state)}
          />
        </div>
      ))}

      {resolvedRule ? (
        <div
          data-sprout-rejection=""
          data-rejection-kind="rule"
          data-reject-code={resolvedRule.code}
          role="status"
          style={{ ...NEUTRAL_ROW, borderTop: "none" }}
        >
          <span>{resolvedRule.message}</span>
        </div>
      ) : null}

      {resolvedTransports.map((item) => (
        <div
          key={item.retryOp.opId}
          data-sprout-rejection=""
          data-rejection-kind="transport"
          data-op-id={item.retryOp.opId}
          role="status"
          style={{ ...TRANSPORT_ROW, borderTop: "none" }}
        >
          <span>{item.message}</span>
          {!readOnly ? (
            <button
              type="button"
              data-sprout-retry={item.retryOp.opId}
              style={BTN_NEUTRAL}
              onClick={() => onRetryTransport(item.retryOp.opId)}
            >
              {locale === "zh" ? "重试" : "Retry"}
            </button>
          ) : null}
        </div>
      ))}

      {hasTransparency ? (
        <div data-sprout-transparency-list="" style={{ ...TRANSPARENCY_ROW, borderTop: "none" }}>
          {transparency.visibilityLines.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {transparency.anonymityLine ? (
            <span data-sprout-anonymity-line="">{transparency.anonymityLine}</span>
          ) : null}
          {transparency.wakeLines.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {transparency.wakeLogs.map((log, idx) => {
            const cleanName = sanitizeHostDisplayText(log.agentName, MAX_HOST_NAME_CHARS);
            const cleanTime = sanitizeHostDisplayText(log.time, 24);
            const label = cleanName
              ? locale === "zh"
                ? `已告诉 ${cleanName} · ${cleanTime}`
                : `Told ${cleanName} · ${cleanTime}`
              : locale === "zh"
                ? `已告诉 agent · ${cleanTime}`
                : `Told the agent · ${cleanTime}`;
            return <span key={`${cleanName}-${cleanTime}-${idx}`}>{label}</span>;
          })}
        </div>
      ) : null}
    </>
  );
}
