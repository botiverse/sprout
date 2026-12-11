/**
 * Full-bleed out-of-box host rows for delayed `list.remove` Undo and `ifSeq` conflicts.
 */
import { useState } from "react";
import type { ReactNode } from "react";
import {
  MAX_HOST_BUTTON_NAME_CHARS,
  MAX_HOST_NAME_CHARS,
  MAX_STAGE_NAME_CHARS,
  formatHostToken,
} from "../hostText.js";
import type {
  HostConflictNotice,
  HostDelayedRemoveItem,
  SproutLocale,
} from "../staticTypes.js";
import { formatConflictValue } from "./messages.js";
import {
  BTN_NAME_BDI_STYLE,
  BTN_NEUTRAL,
  HostTokenChip,
  NEUTRAL_ROW,
} from "./styles.js";

/** Full-bleed out-of-box host row for delayed `list.remove` (`已移除 [项名] · 撤销`). */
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
  const itemText = formatHostToken(item.itemLabel || item.state, MAX_STAGE_NAME_CHARS, true);
  const label: ReactNode = itemText ? (
    locale === "zh" ? (
      <>
        已移除 <HostTokenChip>{itemText}</HostTokenChip>
      </>
    ) : (
      <>
        Removed <HostTokenChip>{itemText}</HostTokenChip>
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
      style={{ ...NEUTRAL_ROW, borderTop: "none" }}
      onClick={(e) => e.stopPropagation()}
    >
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{label}</span>
      {!readOnly ? (
        <button
          type="button"
          data-sprout-undo-remove={item.opId}
          style={BTN_NEUTRAL}
          onClick={(e) => {
            e.stopPropagation();
            onUndo(item.opId);
          }}
        >
          {locale === "zh" ? "撤销" : "Undo"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Full-bleed out-of-box host conflict row rendered strictly outside `[data-sprout-content]`.
 * Per `raft-design#1618`, untrusted item name (<= 48), other person's name (<= 40), and remote
 * value (<= 200) render in isolated `<bdi>` chips (no quote punctuation); the button uses a
 * plain `<bdi>` truncated to 16 graphemes with `…` so the button border itself is the boundary.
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
  const itemText = formatHostToken(conflict.itemLabel || conflict.state, MAX_STAGE_NAME_CHARS, true);
  const remoteText = formatConflictValue(conflict.conflict.currentValue);
  const otherText = formatHostToken(conflict.conflict.updatedBy, MAX_HOST_NAME_CHARS, true);
  const otherBtnText = formatHostToken(
    conflict.conflict.updatedBy,
    MAX_HOST_BUTTON_NAME_CHARS,
    true,
  );

  const draftUnaccepted = conflict.draftUnaccepted === true;
  const remoteNode: ReactNode = remoteText ? (
    <HostTokenChip>{remoteText}</HostTokenChip>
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
        <HostTokenChip>{otherText}</HostTokenChip> 刚改成 {remoteNode}
      </>
    ) : (
      <>
        <HostTokenChip>{otherText}</HostTokenChip> just changed this to {remoteNode}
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
        <HostTokenChip>{itemText}</HostTokenChip>：{changePhrase}
      </>
    ) : (
      <>
        <HostTokenChip>{itemText}</HostTokenChip>: {changePhrase}
      </>
    )
  ) : (
    changePhrase
  );

  const theirsLabel: ReactNode = otherBtnText ? (
    locale === "zh" ? (
      <>
        用 <bdi style={BTN_NAME_BDI_STYLE}>{otherBtnText}</bdi> 的
      </>
    ) : (
      <>
        Use <bdi style={BTN_NAME_BDI_STYLE}>{otherBtnText}</bdi>&apos;s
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
      style={{ ...NEUTRAL_ROW, borderTop: "none" }}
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
        <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 6, flexShrink: 0, maxWidth: "100%" }}>
          {!draftUnaccepted ? (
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
          ) : null}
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
