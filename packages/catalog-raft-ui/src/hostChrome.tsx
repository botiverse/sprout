/**
 * Host-authoritative Sprout card chrome built with `@botiverse/raft-ui`
 * (`AlertDialog`, `MessageActionCardActionsNote`, `Button`, `messageCard()` recipe & tokens),
 * implementing `raft-design#1616` (`cards-in-messages.md`) with zero hardcoded px/hex styles.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  MessageActionCardActionsNote,
  cn,
  messageCard,
} from "@botiverse/raft-ui";
import {
  MAX_HOST_BUTTON_NAME_CHARS,
  MAX_HOST_NAME_CHARS,
  MAX_HOST_VALUE_CHARS,
  MAX_STAGE_NAME_CHARS,
  formatStageConfirmTitle,
  formatStageFallbackAction,
  quoteHostToken,
  sanitizeHostDisplayText,
} from "@sprout/react/host-text";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  SproutLocale,
} from "@sprout/react/static";

const cardRecipe = messageCard();
const MAX_VISIBLE_HOST_ROWS = 3;

function formatRemoteValue(value: unknown): string {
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

/**
 * Full-bleed out-of-box host row for delayed `list.remove` (`已移除「项名」· 撤销`),
 * rendered strictly outside `[data-sprout-content]` inside `[data-sprout-frame-footer]`.
 */
export function RaftUiInlineRemoved({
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
  const itemQ = quoteHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, locale);
  const label = itemQ
    ? locale === "zh"
      ? `已移除${itemQ}`
      : `Removed ${itemQ}`
    : locale === "zh"
      ? "已移除一项"
      : "Removed an item";

  return (
    <div
      key={`rm_${item.opId}`}
      data-sprout-delayed-remove={item.opId}
      role="status"
      className={cn(cardRecipe.actions(), "justify-between")}
      onClick={(e) => e.stopPropagation()}
    >
      <MessageActionCardActionsNote className="basis-auto flex-1">
        {label}
      </MessageActionCardActionsNote>
      {!readOnly ? (
        <div className={cardRecipe.actionGroup()}>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-sprout-undo-remove={item.opId}
            onClick={(e) => {
              e.stopPropagation();
              onUndo(item.opId);
            }}
          >
            {locale === "zh" ? "撤销" : "Undo"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Full-bleed out-of-box `ifSeq` conflict row rendered strictly outside `[data-sprout-content]`
 * inside `[data-sprout-frame-footer]`. Sanitizes, truncates, and quotes item name (<= 48),
 * other person's name (<= 40), and remote value (<= 200).
 */
export function RaftUiInlineConflict({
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
  const itemQ = quoteHostToken(conflict.itemLabel || conflict.state, MAX_STAGE_NAME_CHARS, locale);
  const remoteClean = formatRemoteValue(conflict.conflict.currentValue);
  const remoteQ =
    quoteHostToken(remoteClean, MAX_HOST_VALUE_CHARS, locale) ||
    (locale === "zh" ? "「」" : '""');
  const otherQ = quoteHostToken(conflict.conflict.updatedBy, MAX_HOST_NAME_CHARS, locale);
  const otherBtnQ = quoteHostToken(
    conflict.conflict.updatedBy,
    MAX_HOST_BUTTON_NAME_CHARS,
    locale,
    true,
  );

  const changePhrase = otherQ
    ? locale === "zh"
      ? `${otherQ}刚改成${remoteQ}`
      : `${otherQ} just changed this to ${remoteQ}`
    : locale === "zh"
      ? `刚被改成${remoteQ}`
      : `Just changed to ${remoteQ}`;
  const summary = itemQ
    ? locale === "zh"
      ? `${itemQ}：${changePhrase}`
      : `${itemQ}: ${changePhrase}`
    : changePhrase;

  const theirsLabel = otherBtnQ
    ? locale === "zh"
      ? `用${otherBtnQ}的`
      : `Use ${otherBtnQ}'s`
    : locale === "zh"
      ? "用新的"
      : "Use the new one";

  return (
    <div
      data-sprout-conflict=""
      data-conflict-state={conflict.state}
      role="status"
      className={cn(cardRecipe.actions(), "items-center justify-between")}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        id={conflict.descriptionId}
        type="button"
        data-sprout-conflict-value=""
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation();
          setExpandedKey((k) => (k === conflictKey ? "" : conflictKey));
        }}
        className="flex-1 cursor-pointer border-0 bg-transparent p-0 text-left font-inherit text-foreground-muted"
      >
        <span
          data-label-value=""
          title={summary}
          className={cn(
            "block",
            expanded ? "whitespace-normal break-words" : "truncate",
          )}
        >
          {summary}
        </span>
      </button>
      {!readOnly ? (
        <div className={cardRecipe.actionGroup()}>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-sprout-conflict-mine=""
            onClick={(e) => {
              e.stopPropagation();
              onUseMine();
            }}
          >
            {locale === "zh" ? "用我的" : "Use mine"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-sprout-conflict-theirs=""
            onClick={(e) => {
              e.stopPropagation();
              onUseTheirs();
            }}
          >
            {theirsLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Pass as `renderHostChrome={(p) => <RaftUiHostChrome {...p} />}` on `<SproutView>`
 * to render modal irreversible-stage confirmations (`AlertDialog`), full-bleed out-of-box
 * conflict / undo / rejection / retry rows (folding past 3 rows into `"还有 N 项"` / `"N more"`),
 * and transparency declarations using native `@botiverse/raft-ui` recipes.
 */
export function RaftUiHostChrome({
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
  const [showAllRows, setShowAllRows] = useState(false);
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

  const statusRows: ReactNode[] = [];
  for (const item of delayedRemoves) {
    statusRows.push(
      <RaftUiInlineRemoved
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
      <RaftUiInlineConflict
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
    const itemQ = quoteHostToken(resolvedRule.itemLabel || resolvedRule.state, MAX_STAGE_NAME_CHARS, locale);
    const ruleText = itemQ
      ? locale === "zh"
        ? `${itemQ}：${resolvedRule.message}`
        : `${itemQ}: ${resolvedRule.message}`
      : resolvedRule.message;
    statusRows.push(
      <div
        key={`rule_${resolvedRule.code}_${resolvedRule.state}`}
        data-sprout-rejection=""
        data-rejection-kind="rule"
        data-reject-code={resolvedRule.code}
        role="status"
        className={cn(cardRecipe.actions(), "justify-between")}
      >
        <MessageActionCardActionsNote className="basis-auto flex-1">
          {ruleText}
        </MessageActionCardActionsNote>
      </div>,
    );
  }
  for (const item of resolvedTransports) {
    const itemQ = quoteHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, locale);
    const transportText = itemQ
      ? locale === "zh"
        ? `${itemQ}：${item.message}`
        : `${itemQ}: ${item.message}`
      : item.message;
    statusRows.push(
      <div
        key={`tr_${item.retryOp.opId}`}
        data-sprout-rejection=""
        data-rejection-kind="transport"
        data-op-id={item.retryOp.opId}
        role="status"
        className={cn(cardRecipe.actions(), "justify-between")}
      >
        <MessageActionCardActionsNote className="basis-auto flex-1 text-warning-strong">
          {transportText}
        </MessageActionCardActionsNote>
        {!readOnly ? (
          <div className={cardRecipe.actionGroup()}>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-sprout-retry={item.retryOp.opId}
              onClick={() => onRetryTransport(item.retryOp.opId)}
            >
              {locale === "zh" ? "重试" : "Retry"}
            </Button>
          </div>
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
      <AlertDialog
        open={Boolean(activeStageConfirm)}
        onOpenChange={(open) => {
          if (!open) onCancelStage();
        }}
      >
        {activeStageConfirm ? (
          <AlertDialogContent data-sprout-stage-confirm="">
            <AlertDialogHeader>
              <AlertDialogTitle className="line-clamp-2">{confirmTitle}</AlertDialogTitle>
              <AlertDialogDescription>{activeStageConfirm.consequence}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={onCancelStage}>
                {locale === "zh" ? "取消" : "Cancel"}
              </AlertDialogCancel>
              <AlertDialogAction
                variant="primary"
                data-sprout-stage-confirm-btn=""
                onClick={onConfirmStage}
              >
                {confirmActionLabel}
              </AlertDialogAction>
            </AlertDialogFooter>
            <div
              data-sprout-source-footer=""
              className={cn(cardRecipe.sourceFooter(), "flex items-center gap-1.5")}
            >
              {sourceIcon ? <span className={cardRecipe.sourceIcon()}>{sourceIcon}</span> : null}
              <span className={cardRecipe.sourceName()}>{dialogSourceLabel}</span>
            </div>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>

      {visibleRows}

      {needsFold ? (
        <div className={cn(cardRecipe.actions(), "justify-start")}>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-sprout-host-more=""
            aria-expanded={expanded}
            onClick={() => setShowAllRows((v) => !v)}
          >
            {expanded
              ? locale === "zh"
                ? "收起"
                : "Show less"
              : locale === "zh"
                ? `还有 ${hiddenCount} 项`
                : `${hiddenCount} more`}
          </Button>
        </div>
      ) : null}

      {hasTransparency ? (
        <div
          data-sprout-transparency-list=""
          className={cn(cardRecipe.meta(), cardRecipe.inset(), "text-foreground-hint")}
        >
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
