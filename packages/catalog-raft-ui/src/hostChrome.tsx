/**
 * Host-authoritative Sprout card chrome built with `@botiverse/raft-ui`
 * (`AlertDialog`, `MessageActionCardActionsNote`, `Button`, `messageCard()` recipe & tokens),
 * implementing `raft-design#1608` (`cards-in-messages.md`) with zero hardcoded px/hex styles.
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
  MAX_HOST_NAME_CHARS,
  MAX_HOST_VALUE_CHARS,
  formatStageConfirmTitle,
  formatStageFallbackAction,
  sanitizeHostDisplayText,
} from "@sprout/react/host-text";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  SproutLocale,
} from "@sprout/react/static";

const cardRecipe = messageCard();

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
 * In-place `"Removed · Undo"` / `"已移除 · 撤销"` placeholder spliced into the removed item's
 * original list position via `<SproutView renderInlineRemoved={...} />`.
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
  return (
    <div
      key={`rm_${item.opId}`}
      data-sprout-delayed-remove={item.opId}
      data-sprout-inline-remove=""
      role="status"
      className={cn(cardRecipe.meta(), "text-foreground-hint")}
      onClick={(e) => e.stopPropagation()}
    >
      <span>{locale === "zh" ? "已移除" : "Removed"}</span>
      {!readOnly ? (
        <>
          <span aria-hidden="true">·</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-sprout-undo-remove={item.opId}
            onClick={(e) => {
              e.stopPropagation();
              onUndo(item.opId);
            }}
          >
            {locale === "zh" ? "撤销" : "Undo"}
          </Button>
        </>
      ) : null}
    </div>
  );
}

/**
 * Inline `ifSeq` conflict row rendered directly beneath the conflicting input field via
 * `<SproutView renderInlineConflict={...} />`.
 * Truncates long remote values to a single line via CSS (`truncate`), expanding on click,
 * with two equal neutral outline buttons (`Use mine` / `用我的`, `Use {name}'s` / `用 {name} 的`
 * or `Use the new one` / `用新的` when unnamed). In read-only mode, buttons are omitted.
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
  const remoteVal = formatRemoteValue(conflict.conflict.currentValue);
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
      className={cn(cardRecipe.meta(), "mt-1.5 items-center justify-between")}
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
 * (alongside `renderInlineRemoved` & `renderInlineConflict`) to render modal irreversible-stage
 * confirmations (`AlertDialog`), rule/transport rejection rows (`actionGroup` + `MessageActionCardActionsNote`),
 * and transparency declarations (`meta` + `foreground-hint`) using native `@botiverse/raft-ui` recipes.
 * `sourceFooter` is used exclusively for host source attribution inside the confirmation dialog.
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
      {/* Per raft-design#1608, Tenny r3 #2 & Kirby msg=59b0aa45: irreversible stage transition uses
          host-generated question title ("Move to "{stage}"?" / "进入「{stage}」？"), plain consequence,
          host-only primary button ("Move to "{stage}"" / "进入「{stage}」", never card button copy),
          and host sourceFooter attribution. */}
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

      {/* Unanchored fallback rows (recipe `inset` + `meta`, zero hand-written padding, never `sourceFooter`) */}
      {delayedRemoves.map((item) => (
        <div key={item.opId} className={cardRecipe.inset()}>
          <RaftUiInlineRemoved
            item={item}
            locale={locale}
            readOnly={readOnly}
            onUndo={onUndoDelayedRemove}
          />
        </div>
      ))}

      {resolvedConflicts.map((c) => (
        <div key={c.state} className={cardRecipe.inset()}>
          <RaftUiInlineConflict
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
          className={cn(cardRecipe.actions(), "justify-between")}
        >
          <MessageActionCardActionsNote className="basis-auto flex-1">
            {resolvedRule.message}
          </MessageActionCardActionsNote>
        </div>
      ) : null}

      {resolvedTransports.map((item) => (
        <div
          key={item.retryOp.opId}
          data-sprout-rejection=""
          data-rejection-kind="transport"
          data-op-id={item.retryOp.opId}
          role="status"
          className={cn(cardRecipe.actions(), "justify-between")}
        >
          <MessageActionCardActionsNote className="basis-auto flex-1 text-warning-strong">
            {item.message}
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
        </div>
      ))}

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
