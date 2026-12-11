/**
 * Pure headless host chrome model (`buildHostChromeModel`) and zero-dependency
 * default host chrome component (`DefaultHostChrome`).
 */
import { useState } from "react";
import type { ReactNode } from "react";
import { MAX_VISIBLE_HOST_ROWS } from "../constants.js";
import {
  MAX_HOST_NAME_CHARS,
  MAX_STAGE_NAME_CHARS,
  formatHostToken,
  formatStageConfirmTitle,
  sanitizeHostDisplayText,
} from "../hostText.js";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
} from "../staticTypes.js";
import { DefaultInlineConflict, DefaultInlineRemoved } from "./inlineControls.js";
import { DefaultStageConfirmDialog } from "./stageConfirmDialog.js";
import {
  BTN_GHOST,
  BTN_NEUTRAL,
  BTN_STAGE_BDI_STYLE,
  HostTokenChip,
  NEUTRAL_ROW,
  TRANSPARENCY_ROW,
  TRANSPORT_ROW,
} from "./styles.js";

export interface HostChromeModel {
  readonly ruleRejection: HostChromeRenderProps["ruleRejection"];
  readonly transportFailures: readonly NonNullable<HostChromeRenderProps["transportFailures"]>[number][];
  readonly conflicts: readonly HostConflictNotice[];
  readonly delayedRemoves: readonly HostDelayedRemoveItem[];
  readonly activeStageConfirm: HostChromeRenderProps["pendingStageConfirm"];
  readonly hasTransparency: boolean;
  readonly isEmpty: boolean;
  readonly dialogSourceLabel: string;
  readonly confirmTitleText: string;
  readonly confirmStageToken: string;
  readonly maxVisibleRows: number;
}

/**
 * Pure headless model shared by `DefaultHostChrome` and custom DS host chrome.
 * Single source of truth for resolving rule vs transport rejections, conflicts, stage confirm tokens,
 * transparency visibility, and >3 row folding thresholds.
 */
export function buildHostChromeModel(props: HostChromeRenderProps): HostChromeModel {
  const {
    locale,
    readOnly = false,
    sourceName,
    rejection,
    ruleRejection,
    transportFailures,
    conflict,
    conflicts,
    delayedRemoves,
    pendingStageConfirm,
    transparency,
  } = props;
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

  const isEmpty =
    !resolvedRule &&
    resolvedTransports.length === 0 &&
    resolvedConflicts.length === 0 &&
    delayedRemoves.length === 0 &&
    !activeStageConfirm &&
    !hasTransparency;

  const dialogSourceLabel =
    formatHostToken(sourceName, MAX_HOST_NAME_CHARS, true) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");
  const confirmTitleText = activeStageConfirm
    ? formatStageConfirmTitle(activeStageConfirm.targetStage, locale)
    : "";
  const confirmStageToken = activeStageConfirm
    ? formatHostToken(activeStageConfirm.targetStage, MAX_STAGE_NAME_CHARS, true)
    : "";

  return {
    ruleRejection: resolvedRule,
    transportFailures: resolvedTransports,
    conflicts: resolvedConflicts,
    delayedRemoves,
    activeStageConfirm,
    hasTransparency,
    isEmpty,
    dialogSourceLabel,
    confirmTitleText,
    confirmStageToken,
    maxVisibleRows: MAX_VISIBLE_HOST_ROWS,
  };
}

/**
 * Accessible zero-dependency default host chrome implementing `raft-design#1616`:
 * - ALL host status/action rows render strictly outside `[data-sprout-content]` on full-bleed
 *   `--sprout-bg-raised` strips, one item per row, with item/actor/value sanitized & quoted.
 * - When more than 3 status/action rows are active simultaneously, rows past the first 3 fold
 *   behind a clickable `"还有 N 项"` / `"N more"` row.
 */
export function DefaultHostChrome(props: HostChromeRenderProps): ReactNode {
  const {
    locale,
    readOnly = false,
    sourceIcon,
    delayedRemoves,
    transparency,
    onRetryTransport,
    onConflictKeepMine,
    onConflictUseTheirs,
    onUndoDelayedRemove,
    onConfirmStage,
    onCancelStage,
  } = props;
  const [showAllRows, setShowAllRows] = useState(false);
  const model = buildHostChromeModel(props);
  if (model.isEmpty) return null;

  const {
    ruleRejection: resolvedRule,
    transportFailures: resolvedTransports,
    conflicts: resolvedConflicts,
    activeStageConfirm,
    hasTransparency,
    dialogSourceLabel,
    confirmTitleText,
    confirmStageToken,
  } = model;
  const confirmTitleNode: ReactNode = activeStageConfirm ? (
    confirmStageToken ? (
      locale === "zh" ? (
        <>
          进入 <HostTokenChip>{confirmStageToken}</HostTokenChip>？
        </>
      ) : (
        <>
          Move to <HostTokenChip>{confirmStageToken}</HostTokenChip>?
        </>
      )
    ) : locale === "zh" ? (
      "进入下一阶段？"
    ) : (
      "Move to next stage?"
    )
  ) : null;
  const confirmActionNode: ReactNode = activeStageConfirm ? (
    confirmStageToken ? (
      locale === "zh" ? (
        <>
          进入 <bdi style={BTN_STAGE_BDI_STYLE}>{confirmStageToken}</bdi>
        </>
      ) : (
        <>
          Move to <bdi style={BTN_STAGE_BDI_STYLE}>{confirmStageToken}</bdi>
        </>
      )
    ) : locale === "zh" ? (
      "进入下一阶段"
    ) : (
      "Move to next stage"
    )
  ) : null;

  const statusRows: ReactNode[] = [];
  for (const item of delayedRemoves) {
    statusRows.push(
      <DefaultInlineRemoved
        key={`rm_${item.opId}`}
        item={item}
        locale={locale}
        readOnly={readOnly}
        onUndo={onUndoDelayedRemove}
      />,
    );
  }
  for (const c of resolvedConflicts) {
    statusRows.push(
      <DefaultInlineConflict
        key={`cf_${c.state}`}
        conflict={c}
        locale={locale}
        readOnly={readOnly}
        onUseMine={() => onConflictKeepMine(c.state)}
        onUseTheirs={() => onConflictUseTheirs(c.state)}
      />,
    );
  }
  if (resolvedRule) {
    const itemText = formatHostToken(
      resolvedRule.itemLabel || resolvedRule.state,
      MAX_STAGE_NAME_CHARS,
      true,
    );
    const closedByText =
      resolvedRule.code === "stage_locked"
        ? formatHostToken(resolvedRule.closedBy, MAX_HOST_NAME_CHARS, true)
        : "";
    const ruleMsgNode: ReactNode = closedByText ? (
      locale === "zh" ? (
        <>
          <HostTokenChip>{closedByText}</HostTokenChip>
          {resolvedRule.isPoll ? " 截止了投票，你的选择没有计入。" : " 已截止，你的更改没有计入。"}
        </>
      ) : (
        <>
          <HostTokenChip>{closedByText}</HostTokenChip>
          {resolvedRule.isPoll
            ? " closed the poll; your choice wasn't counted."
            : " closed this; your change wasn't saved."}
        </>
      )
    ) : (
      resolvedRule.message
    );
    const ruleNode: ReactNode = itemText ? (
      locale === "zh" ? (
        <>
          <HostTokenChip>{itemText}</HostTokenChip>：{ruleMsgNode}
        </>
      ) : (
        <>
          <HostTokenChip>{itemText}</HostTokenChip>: {ruleMsgNode}
        </>
      )
    ) : (
      ruleMsgNode
    );
    statusRows.push(
      <div
        key={`rule_${resolvedRule.code}_${resolvedRule.state}`}
        data-sprout-rejection=""
        data-rejection-kind="rule"
        data-reject-code={resolvedRule.code}
        role="status"
        style={{ ...NEUTRAL_ROW, borderTop: "none" }}
      >
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ruleNode}</span>
      </div>,
    );
  }
  for (const item of resolvedTransports) {
    const itemText = formatHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, true);
    const transportNode: ReactNode = itemText ? (
      locale === "zh" ? (
        <>
          <HostTokenChip>{itemText}</HostTokenChip>：{item.message}
        </>
      ) : (
        <>
          <HostTokenChip>{itemText}</HostTokenChip>: {item.message}
        </>
      )
    ) : (
      item.message
    );
    statusRows.push(
      <div
        key={`tr_${item.retryOp.opId}`}
        data-sprout-rejection=""
        data-rejection-kind="transport"
        data-op-id={item.retryOp.opId}
        role="status"
        style={{ ...TRANSPORT_ROW, borderTop: "none" }}
      >
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{transportNode}</span>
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
      </div>,
    );
  }

  const needsFold = statusRows.length > MAX_VISIBLE_HOST_ROWS;
  const expanded = showAllRows && needsFold;
  const visibleRows = needsFold && !expanded ? statusRows.slice(0, MAX_VISIBLE_HOST_ROWS) : statusRows;
  const hiddenCount = statusRows.length - visibleRows.length;

  return (
    <>
      {activeStageConfirm ? (
        <DefaultStageConfirmDialog
          locale={locale}
          confirmTitleText={confirmTitleText}
          confirmTitleNode={confirmTitleNode}
          confirmActionNode={confirmActionNode}
          consequence={activeStageConfirm.consequence}
          sourceIcon={sourceIcon}
          dialogSourceLabel={dialogSourceLabel}
          onConfirmStage={onConfirmStage}
          onCancelStage={onCancelStage}
        />
      ) : null}

      {visibleRows}

      {needsFold ? (
        <div style={{ ...NEUTRAL_ROW, borderTop: "none", justifyContent: "flex-start" }}>
          <button
            type="button"
            data-sprout-host-more=""
            aria-expanded={expanded}
            style={{ ...BTN_GHOST, padding: 0, fontWeight: 600, color: "var(--sprout-fg, inherit)" }}
            onClick={() => setShowAllRows((v) => !v)}
          >
            {expanded
              ? locale === "zh"
                ? "收起"
                : "Show less"
              : locale === "zh"
                ? `还有 ${hiddenCount} 项`
                : `${hiddenCount} more`}
          </button>
        </div>
      ) : null}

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
            const cleanName = formatHostToken(log.agentName, MAX_HOST_NAME_CHARS, true);
            const cleanTime = sanitizeHostDisplayText(log.time, 24);
            const timeSuffix = cleanTime ? ` · ${cleanTime}` : "";
            const label: ReactNode = cleanName ? (
              locale === "zh" ? (
                <>
                  已告诉 <HostTokenChip>{cleanName}</HostTokenChip>
                  {timeSuffix}
                </>
              ) : (
                <>
                  Told <HostTokenChip>{cleanName}</HostTokenChip>
                  {timeSuffix}
                </>
              )
            ) : locale === "zh" ? (
              `已告诉 agent${timeSuffix}`
            ) : (
              `Told the agent${timeSuffix}`
            );
            return <span key={`${cleanName}-${cleanTime}-${idx}`}>{label}</span>;
          })}
        </div>
      ) : null}
    </>
  );
}
