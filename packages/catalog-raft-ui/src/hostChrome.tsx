/**
 * Host-authoritative Sprout card chrome built directly with `@botiverse/raft-ui`
 * (`MessageActionCardActionsNote`, `Button`), implementing Kirby's `raft-design#1608`
 * (`cards-in-messages.md`) visual contract outside the QuickJS sandbox wall.
 */
import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Button, MessageActionCardActionsNote } from "@botiverse/raft-ui";
import type { HostChromeRenderProps } from "@sprout/react/static";

function formatRemoteValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

const BAR_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  padding: "8px 12px",
  borderTop: "1px solid var(--border, var(--sprout-border, rgba(128,128,128,0.25)))",
};

const TRANSPARENCY_ROW: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "4px 12px",
  padding: "6px 12px",
  fontSize: 11.5,
  lineHeight: 1.4,
  color: "var(--foreground-muted, var(--sprout-fg-muted, #475569))",
  borderTop: "1px solid var(--border, var(--sprout-border, rgba(128,128,128,0.2)))",
};

/**
 * Pass as `renderHostChrome={(p) => <RaftUiHostChrome {...p} />}` on `<SproutView>`
 * to render pending-stage confirmations, 5s undo bars, conflict choices, rule/transport
 * rejection rows, and transparency declarations using native `@botiverse/raft-ui` components.
 */
export function RaftUiHostChrome({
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
  const [expandedKey, setExpandedKey] = useState("");
  const expanded = conflictKey !== "" && expandedKey === conflictKey;

  const hasTransparency =
    transparency.visibilityLines.length > 0 ||
    transparency.anonymityLine !== null ||
    transparency.wakeLines.length > 0 ||
    transparency.wakeLogs.length > 0;

  if (!rejection && !conflict && delayedRemoves.length === 0 && !pendingStageConfirm && !hasTransparency) {
    return null;
  }

  const remoteVal = conflict ? formatRemoteValue(conflict.conflict.currentValue) : "";
  const isLongRemote = remoteVal.length > 80;
  const shownRemote = isLongRemote && !expanded ? `${remoteVal.slice(0, 80)}…` : remoteVal;
  const otherName = conflict?.conflict.updatedBy || (locale === "zh" ? "他人" : "Someone");

  return (
    <>
      {pendingStageConfirm ? (
        <div data-sprout-stage-confirm="" role="status" style={BAR_ROW}>
          <MessageActionCardActionsNote>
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
          </MessageActionCardActionsNote>
          <span style={{ display: "inline-flex", gap: 6 }}>
            <Button type="button" variant="ghost" size="xs" onClick={onCancelStage}>
              {locale === "zh" ? "取消" : "Cancel"}
            </Button>
            {/* Per raft-design#1608: neutral/primary confirmation button, NEVER danger/red. */}
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-sprout-stage-confirm-btn=""
              onClick={onConfirmStage}
            >
              {locale === "zh" ? "确认" : "Confirm"}
            </Button>
          </span>
        </div>
      ) : null}

      {delayedRemoves.map((item) => (
        <div key={item.opId} data-sprout-delayed-remove={item.opId} role="status" style={BAR_ROW}>
          <MessageActionCardActionsNote>
            {locale === "zh" ? "已删除" : "Item removed"}
          </MessageActionCardActionsNote>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-sprout-undo-remove={item.opId}
            onClick={() => onUndoDelayedRemove(item.opId)}
          >
            {locale === "zh" ? "撤销" : "Undo"}
          </Button>
        </div>
      ))}

      {conflict ? (
        <div data-sprout-conflict="" role="status" style={BAR_ROW}>
          <MessageActionCardActionsNote>
            {locale === "zh"
              ? `${otherName} 刚把它改成了「${shownRemote}」`
              : `${otherName} just changed this to "${shownRemote}"`}
            {isLongRemote ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setExpandedKey((k) => (k === conflictKey ? "" : conflictKey))}
              >
                {expanded ? (locale === "zh" ? "收起" : "Collapse") : locale === "zh" ? "展开" : "Expand"}
              </Button>
            ) : null}
          </MessageActionCardActionsNote>
          <span style={{ display: "inline-flex", gap: 6 }}>
            {/* Per raft-design#1608: two equal neutral choices, no default highlight, no amber. */}
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-sprout-conflict-mine=""
              onClick={onConflictKeepMine}
            >
              {locale === "zh" ? "用我的" : "Keep mine"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-sprout-conflict-theirs=""
              onClick={onConflictUseTheirs}
            >
              {locale === "zh" ? `用 ${otherName} 的` : `Use ${otherName}'s`}
            </Button>
          </span>
        </div>
      ) : null}

      {rejection ? (
        <div
          data-sprout-rejection=""
          data-rejection-kind={rejection.kind}
          data-reject-code={rejection.kind === "rule" ? rejection.code : undefined}
          role="status"
          style={{
            ...BAR_ROW,
            color:
              rejection.kind === "transport"
                ? "var(--warning-strong, var(--sprout-warning, #b45309))"
                : undefined,
          }}
        >
          <MessageActionCardActionsNote>{rejection.message}</MessageActionCardActionsNote>
          {rejection.kind === "transport" ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-sprout-retry=""
              onClick={onRetryTransport}
            >
              {locale === "zh" ? "重试" : "Retry"}
            </Button>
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
