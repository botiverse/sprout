/**
 * Host-owned authoritative UX state helpers & default headless chrome
 * aligned with `raft-design` (`cards-in-messages.md`, Kirby v1).
 *
 * Security invariants:
 * - Rejection copy comes exclusively from the closed `SproutOpRejectCode` enum (never card-authored).
 * - Transparency lines come exclusively from statically extracted `SproutDeclaration` + host `anonymityMode`.
 * - Tier A (`hmac_persistent`) NEVER claims "Anonymous" / "匿名".
 * - All status/conflict/confirm/transparency chrome renders OUTSIDE `[data-sprout-content]`.
 */
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type {
  AnonymityMode,
  SproutDeclaration,
  SproutOpRejectCode,
  StageStateSpec,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout/protocol";
import type {
  HostChromeRenderProps,
  HostStageHeaderBadge,
  HostTransparencyInfo,
  HostWakeLogEntry,
  SproutLocale,
} from "./staticTypes";

const REJECT_COPY_EN: Readonly<Record<SproutOpRejectCode, string>> = {
  stage_locked: "This card is closed; your change wasn't saved.",
  not_writer: "You don't have permission to edit this.",
  over_max: "Limit reached; your change wasn't saved.",
  under_min: "Minimum limit reached; your change wasn't saved.",
  conflict: "Someone else updated this first.",
  not_found: "This item is no longer available.",
  validation_failed: "Invalid input; please check and try again.",
  rate_limited: "Too many updates; please wait a moment.",
  snapshot_too_large: "Card data limit reached.",
};

const REJECT_COPY_ZH: Readonly<Record<SproutOpRejectCode, string>> = {
  stage_locked: "已截止，你的更改没有保存。",
  not_writer: "你没有权限修改这一项。",
  over_max: "已达上限，你的更改没有保存。",
  under_min: "已达下限，你的更改没有保存。",
  conflict: "有人刚刚改了这一项。",
  not_found: "这一项已经不存在了。",
  validation_failed: "填写的内容不符合要求，请检查后重试。",
  rate_limited: "操作过于频繁，请稍后再试。",
  snapshot_too_large: "卡片数据已达容量上限。",
};

export function formatRejectCodeMessage(
  code: SproutOpRejectCode,
  locale: SproutLocale = "en",
): string {
  const table = locale === "zh" ? REJECT_COPY_ZH : REJECT_COPY_EN;
  return Object.hasOwn(table, code) ? table[code] : table.validation_failed;
}

export function formatTransportErrorMessage(locale: SproutLocale = "en"): string {
  return locale === "zh" ? "没保存上" : "Couldn't save";
}

export function formatConflictValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

export interface DeriveTransparencyOptions {
  readonly locale?: SproutLocale;
  readonly anonymityMode?: AnonymityMode;
  readonly authorName?: string;
  readonly agentName?: string;
  readonly wakeLogs?: readonly HostWakeLogEntry[];
}

export function deriveHostTransparency(
  declaration: SproutDeclaration | null | undefined,
  options: DeriveTransparencyOptions = {},
): HostTransparencyInfo {
  const locale = options.locale ?? "en";
  const anonymityMode = options.anonymityMode ?? "hmac_until_lock";
  const author = options.authorName || (locale === "zh" ? "作者" : "the author");
  const agent = options.agentName || "Agent";
  const wakeLogs = options.wakeLogs ?? [];

  if (!declaration) {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }

  const visSeen = new Set<string>();
  const visibilityLines: string[] = [];
  let hasAnonymous = false;

  for (const spec of Object.values(declaration.shared)) {
    if ("read" in spec && spec.read) {
      let line: string | null = null;
      if (spec.read === "afterClose") {
        line = locale === "zh" ? "截止后公布结果" : "Results revealed after closing";
      } else if (spec.read === "own") {
        line = locale === "zh" ? "每人只看得到自己的" : "Everyone sees only their own entry";
      } else if (spec.read === "author") {
        line =
          locale === "zh"
            ? `只有 ${author} 看得到每个人的选择`
            : `Only ${author} can see individual choices`;
      }
      if (line && !visSeen.has(line)) {
        visSeen.add(line);
        visibilityLines.push(line);
      }
    }
    if (spec.kind === "perUser" && spec.anonymous === true) {
      hasAnonymous = true;
    }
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
  for (const rule of declaration.wake ?? []) {
    const line =
      rule.on === "advance"
        ? locale === "zh"
          ? `截止时会通知 ${agent}`
          : `Notifies ${agent} when closed`
        : locale === "zh"
          ? `提交后 ${agent} 会接着处理`
          : `Notifies ${agent} on updates`;
    if (!wakeSeen.has(line)) {
      wakeSeen.add(line);
      wakeLines.push(line);
    }
  }

  return { visibilityLines, anonymityLine, wakeLines, wakeLogs };
}

export function deriveStageBadge(
  declaration: SproutDeclaration | null | undefined,
  snapshot: ViewerSnapshot | null | undefined,
): HostStageHeaderBadge | null {
  if (!declaration) return null;
  for (const [name, spec] of Object.entries(declaration.shared)) {
    if (spec.kind !== "stage") continue;
    const stageSpec = spec as StageStateSpec;
    const st = snapshot?.states[name] as ViewerStageState | undefined;
    const current = st?.current ?? stageSpec.initial ?? stageSpec.stages[0];
    if (!current) continue;
    const isSuccess = Array.isArray(stageSpec.successStages) && stageSpec.successStages.includes(current);
    return { label: current, tone: isSuccess ? "success" : "neutral" };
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
  fontSize: 12.5,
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

const TRANSPARENCY_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "4px 12px",
  padding: "6px 12px",
  fontSize: 11.5,
  lineHeight: 1.4,
  color: "var(--sprout-fg-muted, #475569)",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
};

const BTN_NEUTRAL: CSSProperties = {
  padding: "3px 10px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, inherit)",
};

const BTN_GHOST: CSSProperties = {
  padding: "3px 8px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 500,
  cursor: "pointer",
  border: "none",
  backgroundColor: "transparent",
  color: "var(--sprout-fg-muted, #475569)",
};

/**
 * Accessible zero-dependency default host chrome implementing Kirby's 7 rules:
 * - Rule rejections: neutral gray, `role="status"`, single line, no toast.
 * - Transport failures: amber/orange + Retry (same `opId`).
 * - Conflicts (`ifSeq`): neutral row, expandable long remote value, two equal buttons with no default.
 * - 5s delayed `list.remove`: inline "Removed · Undo".
 * - Irreversible `stage.advance`: neutral Confirm button (never red) + Cancel.
 * - Transparency row: read visibility, honest anonymity phrasing, and agent wake logs.
 */
export function DefaultHostChrome({
  locale,
  rejection,
  conflict,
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
  const conflictKey = conflict ? `${conflict.state}:${conflict.conflict.currentSeq}` : "";
  const [expandedKey, setExpandedKey] = useState<string>("");
  const expandedConflict = conflictKey !== "" && expandedKey === conflictKey;

  const hasTransparency =
    transparency.visibilityLines.length > 0 ||
    transparency.anonymityLine !== null ||
    transparency.wakeLines.length > 0 ||
    transparency.wakeLogs.length > 0;

  if (!rejection && !conflict && delayedRemoves.length === 0 && !pendingStageConfirm && !hasTransparency) {
    return null;
  }

  const remoteVal = conflict ? formatConflictValue(conflict.conflict.currentValue) : "";
  const isLongRemote = remoteVal.length > 80;
  const shownRemote = isLongRemote && !expandedConflict ? `${remoteVal.slice(0, 80)}…` : remoteVal;
  const otherName =
    conflict?.conflict.updatedBy || (locale === "zh" ? "他人" : "Someone");

  return (
    <>
      {pendingStageConfirm ? (
        <div data-sprout-stage-confirm="" role="status" style={NEUTRAL_ROW}>
          <span>
            {locale === "zh"
              ? `确认进入「${pendingStageConfirm.targetStage}」？${
                  pendingStageConfirm.locksStates.length > 0
                    ? `此操作不可撤销，将锁定 ${pendingStageConfirm.locksStates.join("、")}。`
                    : "此操作不可撤销。"
                }`
              : `Move to "${pendingStageConfirm.targetStage}"? ${
                  pendingStageConfirm.locksStates.length > 0
                    ? `This cannot be undone and will lock ${pendingStageConfirm.locksStates.join(", ")}.`
                    : "This cannot be undone."
                }`}
          </span>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button type="button" style={BTN_GHOST} onClick={onCancelStage}>
              {locale === "zh" ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              data-sprout-stage-confirm-btn=""
              style={BTN_NEUTRAL}
              onClick={onConfirmStage}
            >
              {locale === "zh" ? "确认" : "Confirm"}
            </button>
          </span>
        </div>
      ) : null}

      {delayedRemoves.map((item) => (
        <div
          key={item.opId}
          data-sprout-delayed-remove={item.opId}
          role="status"
          style={NEUTRAL_ROW}
        >
          <span>{locale === "zh" ? "已删除" : "Item removed"}</span>
          <button
            type="button"
            data-sprout-undo-remove={item.opId}
            style={BTN_NEUTRAL}
            onClick={() => onUndoDelayedRemove(item.opId)}
          >
            {locale === "zh" ? "撤销" : "Undo"}
          </button>
        </div>
      ))}

      {conflict ? (
        <div data-sprout-conflict="" role="status" style={NEUTRAL_ROW}>
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {locale === "zh"
              ? `${otherName} 刚把它改成了「${shownRemote}」`
              : `${otherName} just changed this to "${shownRemote}"`}
            {isLongRemote ? (
              <button
                type="button"
                style={{ ...BTN_GHOST, marginLeft: 4, textDecoration: "underline" }}
                onClick={() => setExpandedKey((k) => (k === conflictKey ? "" : conflictKey))}
              >
                {expandedConflict
                  ? locale === "zh"
                    ? "收起"
                    : "Collapse"
                  : locale === "zh"
                    ? "展开"
                    : "Expand"}
              </button>
            ) : null}
          </span>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button
              type="button"
              data-sprout-conflict-mine=""
              style={BTN_NEUTRAL}
              onClick={onConflictKeepMine}
            >
              {locale === "zh" ? "用我的" : "Keep mine"}
            </button>
            <button
              type="button"
              data-sprout-conflict-theirs=""
              style={BTN_NEUTRAL}
              onClick={onConflictUseTheirs}
            >
              {locale === "zh" ? `用 ${otherName} 的` : `Use ${otherName}'s`}
            </button>
          </span>
        </div>
      ) : null}

      {rejection ? (
        <div
          data-sprout-rejection=""
          data-rejection-kind={rejection.kind}
          data-reject-code={rejection.kind === "rule" ? rejection.code : undefined}
          role="status"
          style={rejection.kind === "transport" ? TRANSPORT_ROW : NEUTRAL_ROW}
        >
          <span>{rejection.message}</span>
          {rejection.kind === "transport" ? (
            <button
              type="button"
              data-sprout-retry=""
              style={BTN_NEUTRAL}
              onClick={onRetryTransport}
            >
              {locale === "zh" ? "重试" : "Retry"}
            </button>
          ) : null}
        </div>
      ) : null}

      {hasTransparency ? (
        <div data-sprout-transparency-list="" style={TRANSPARENCY_ROW}>
          {transparency.visibilityLines.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {transparency.anonymityLine ? (
            <span data-sprout-anonymity-line="">{transparency.anonymityLine}</span>
          ) : null}
          {transparency.wakeLines.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {transparency.wakeLogs.map((log, idx) => (
            <span key={`${log.agentName}-${log.time}-${idx}`}>
              {locale === "zh"
                ? `已通知 ${log.agentName} · ${log.time}`
                : `Notified ${log.agentName} · ${log.time}`}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}
