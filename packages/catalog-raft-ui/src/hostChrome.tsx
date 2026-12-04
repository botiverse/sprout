/**
 * Host-authoritative Sprout card chrome built with `@botiverse/raft-ui`
 * (`AlertDialog`, `MessageActionCardActionsNote`, `Button`, `messageCard()` recipe & tokens),
 * implementing `raft-design#1616` (`cards-in-messages.md`) with zero hardcoded px/hex styles.
 */
import { useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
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
  formatHostToken,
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

/**
 * Inline `<bdi>` chip matching raft-ui "Chips in running text" (`raft-design#1618`):
 * 2px shorter than line height (never stretches row), `fill-muted` fill, `radius-sticker` corners,
 * same font as the row (not monospace), `foreground` ink, and `box-decoration-break: clone`
 * so wrapped long values paint every line segment.
 */
const HOST_CHIP_CLASS =
  "inline rounded-sticker bg-fill-muted px-1.5 py-0 align-baseline font-inherit text-foreground [line-height:var(--chip-line-height,calc(1em+2px))] box-decoration-clone [overflow-wrap:anywhere]";
const HOST_CHIP_STYLE: CSSProperties = {
  overflowWrap: "anywhere",
  boxDecorationBreak: "clone",
  WebkitBoxDecorationBreak: "clone",
};
const HOST_BTN_NAME_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(7.5rem, 40vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};
const HOST_BTN_STAGE_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(14rem, 55vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};
const HOST_DIALOG_CONTENT_STYLE: CSSProperties = {
  maxWidth: "min(25rem, calc(100vw - 2rem))",
  boxSizing: "border-box",
  overflowWrap: "anywhere",
};

function RaftHostTokenChip({ children }: { readonly children: string }): ReactNode {
  return (
    <bdi data-sprout-host-token="" className={HOST_CHIP_CLASS} style={HOST_CHIP_STYLE}>
      {children}
    </bdi>
  );
}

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
  return formatHostToken(raw, MAX_HOST_VALUE_CHARS, true);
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
  const itemText = formatHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, true);
  const label: ReactNode = itemText ? (
    locale === "zh" ? (
      <>
        已移除 <RaftHostTokenChip>{itemText}</RaftHostTokenChip>
      </>
    ) : (
      <>
        Removed <RaftHostTokenChip>{itemText}</RaftHostTokenChip>
      </>
    )
  ) : locale === "zh" ? (
    "已移除一项"
  ) : (
    "Removed an item"
  );

  return (
    <div
      key={`rm_${item.opId}`}
      data-sprout-delayed-remove={item.opId}
      role="status"
      className={cn(cardRecipe.actions(), "justify-between")}
      onClick={(e) => e.stopPropagation()}
    >
      <MessageActionCardActionsNote className="basis-auto flex-1 text-foreground-hint">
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
 * inside `[data-sprout-frame-footer]`. Per `raft-design#1618`, untrusted item name (<= 48),
 * other person's name (<= 40), and remote value (<= 200) render in isolated `<bdi>` chips
 * (`fill-muted` + `radius-sticker`), while the button renders a plain `<bdi>` truncated to 16
 * graphemes with `…` (button border is the boundary).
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
  const valueRef = useRef<HTMLSpanElement>(null);
  const expanded = expandedKey === conflictKey;
  const itemText = formatHostToken(conflict.itemLabel || conflict.state, MAX_STAGE_NAME_CHARS, true);
  const remoteText = formatRemoteValue(conflict.conflict.currentValue);
  const otherText = formatHostToken(conflict.conflict.updatedBy, MAX_HOST_NAME_CHARS, true);
  const otherBtnText = formatHostToken(
    conflict.conflict.updatedBy,
    MAX_HOST_BUTTON_NAME_CHARS,
    true,
  );

  const draftUnaccepted = conflict.draftUnaccepted === true;
  const remoteNode: ReactNode = remoteText ? (
    <RaftHostTokenChip>{remoteText}</RaftHostTokenChip>
  ) : locale === "zh" ? (
    "空"
  ) : (
    "empty"
  );
  const changePhrase: ReactNode = draftUnaccepted ? (
    locale === "zh" ? (
      "这张卡不接受你现在写的内容"
    ) : (
      "This card doesn't accept what you typed"
    )
  ) : otherText ? (
    locale === "zh" ? (
      <>
        <RaftHostTokenChip>{otherText}</RaftHostTokenChip> 刚改成 {remoteNode}
      </>
    ) : (
      <>
        <RaftHostTokenChip>{otherText}</RaftHostTokenChip> just changed this to {remoteNode}
      </>
    )
  ) : locale === "zh" ? (
    <>刚被改成 {remoteNode}</>
  ) : (
    <>Just changed to {remoteNode}</>
  );
  const summary: ReactNode = itemText ? (
    locale === "zh" ? (
      <>
        <RaftHostTokenChip>{itemText}</RaftHostTokenChip>：{changePhrase}
      </>
    ) : (
      <>
        <RaftHostTokenChip>{itemText}</RaftHostTokenChip>: {changePhrase}
      </>
    )
  ) : (
    changePhrase
  );

  const theirsLabel: ReactNode = otherBtnText ? (
    locale === "zh" ? (
      <>
        用{" "}
        <bdi className="inline-block max-w-[min(7.5rem,40vw)] truncate align-bottom" style={HOST_BTN_NAME_BDI_STYLE}>
          {otherBtnText}
        </bdi>{" "}
        的
      </>
    ) : (
      <>
        Use{" "}
        <bdi className="inline-block max-w-[min(7.5rem,40vw)] truncate align-bottom" style={HOST_BTN_NAME_BDI_STYLE}>
          {otherBtnText}
        </bdi>
        &apos;s
      </>
    )
  ) : locale === "zh" ? (
    "用新的"
  ) : (
    "Use the new one"
  );

  return (
    <div
      data-sprout-conflict=""
      data-conflict-state={conflict.state}
      data-conflict-draft-unaccepted={draftUnaccepted ? "" : undefined}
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
        className="flex-1 cursor-pointer border-0 bg-transparent p-0 text-left font-inherit text-foreground-hint"
        style={{ maxWidth: "100%", minWidth: 0, overflow: "hidden" }}
      >
        <span
          ref={valueRef}
          data-label-value=""
          className={cn(
            "block",
            expanded ? "whitespace-normal break-words [overflow-wrap:anywhere]" : "truncate",
          )}
          style={
            expanded
              ? { display: "block", whiteSpace: "normal", overflowWrap: "anywhere" }
              : { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
          }
        >
          {summary}
        </span>
      </button>
      {!readOnly ? (
        <div className={cardRecipe.actionGroup()}>
          {!draftUnaccepted ? (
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
          ) : null}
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
    formatHostToken(sourceName, MAX_HOST_NAME_CHARS, true) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");
  const confirmStageToken = activeStageConfirm
    ? formatHostToken(activeStageConfirm.targetStage, MAX_STAGE_NAME_CHARS, true)
    : "";
  const confirmTitleNode: ReactNode = activeStageConfirm ? (
    confirmStageToken ? (
      locale === "zh" ? (
        <>
          进入 <RaftHostTokenChip>{confirmStageToken}</RaftHostTokenChip>？
        </>
      ) : (
        <>
          Move to <RaftHostTokenChip>{confirmStageToken}</RaftHostTokenChip>?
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
          进入{" "}
          <bdi className="inline-block max-w-[min(14rem,55vw)] truncate align-bottom" style={HOST_BTN_STAGE_BDI_STYLE}>
            {confirmStageToken}
          </bdi>
        </>
      ) : (
        <>
          Move to{" "}
          <bdi className="inline-block max-w-[min(14rem,55vw)] truncate align-bottom" style={HOST_BTN_STAGE_BDI_STYLE}>
            {confirmStageToken}
          </bdi>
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
          <RaftHostTokenChip>{closedByText}</RaftHostTokenChip>
          {resolvedRule.isPoll ? " 截止了投票，你的选择没有计入。" : " 已截止，你的更改没有计入。"}
        </>
      ) : (
        <>
          <RaftHostTokenChip>{closedByText}</RaftHostTokenChip>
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
          <RaftHostTokenChip>{itemText}</RaftHostTokenChip>：{ruleMsgNode}
        </>
      ) : (
        <>
          <RaftHostTokenChip>{itemText}</RaftHostTokenChip>: {ruleMsgNode}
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
        className={cn(cardRecipe.actions(), "justify-between")}
      >
        <MessageActionCardActionsNote className="basis-auto flex-1 text-foreground-hint">
          {ruleNode}
        </MessageActionCardActionsNote>
      </div>,
    );
  }
  for (const item of resolvedTransports) {
    const itemText = formatHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, true);
    const transportNode: ReactNode = itemText ? (
      locale === "zh" ? (
        <>
          <RaftHostTokenChip>{itemText}</RaftHostTokenChip>：{item.message}
        </>
      ) : (
        <>
          <RaftHostTokenChip>{itemText}</RaftHostTokenChip>: {item.message}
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
        className={cn(cardRecipe.actions(), "justify-between")}
      >
        <MessageActionCardActionsNote className="basis-auto flex-1 text-warning-strong">
          {transportNode}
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
          <AlertDialogContent data-sprout-stage-confirm="" style={HOST_DIALOG_CONTENT_STYLE}>
            <AlertDialogHeader>
              <AlertDialogTitle className="line-clamp-2 break-words [overflow-wrap:anywhere]">
                {confirmTitleNode}
              </AlertDialogTitle>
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
                {confirmActionNode}
              </AlertDialogAction>
            </AlertDialogFooter>
            <div
              data-sprout-source-footer=""
              className={cn(cardRecipe.sourceFooter(), "flex items-center gap-1.5")}
            >
              {sourceIcon ? <span className={cardRecipe.sourceIcon()}>{sourceIcon}</span> : null}
              <bdi className={cardRecipe.sourceName()}>{dialogSourceLabel}</bdi>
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
            const cleanName = formatHostToken(log.agentName, MAX_HOST_NAME_CHARS, true);
            const cleanTime = sanitizeHostDisplayText(log.time, 24);
            const label: ReactNode = cleanName ? (
              locale === "zh" ? (
                <>
                  已告诉 <RaftHostTokenChip>{cleanName}</RaftHostTokenChip> · {cleanTime}
                </>
              ) : (
                <>
                  Told <RaftHostTokenChip>{cleanName}</RaftHostTokenChip> · {cleanTime}
                </>
              )
            ) : locale === "zh" ? (
              `已告诉 agent · ${cleanTime}`
            ) : (
              `Told the agent · ${cleanTime}`
            );
            return <span key={`${cleanName}-${cleanTime}-${idx}`}>{label}</span>;
          })}
        </div>
      ) : null}
    </>
  );
}
