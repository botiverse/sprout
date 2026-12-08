/**
 * Host-owned authoritative UX state helpers & default headless chrome
 * aligned with `raft-design` (`cards-in-messages.md`, Kirby v1).
 *
 * Security & UX invariants:
 * - Rejection copy comes exclusively from the closed `SproutOpRejectCode` enum (never card-authored).
 * - `conflict` NEVER renders in the rejection row; it renders outside `[data-sprout-content]` on a
 *   full-bleed raised host row (linked via `aria-describedby` from the conflicting field).
 * - Delayed `list.remove` renders `"Removed … · Undo"` / `"已移除… · 撤销"` outside `[data-sprout-content]`
 *   on a full-bleed raised host row; items disappear passively inside the card.
 * - Irreversible `stage.advance` confirmation renders as a modal dialog with human consequence text
 *   (zero raw schema keys) and the exact action label on a neutral primary button (never red).
 * - Transparency lines come exclusively from statically extracted `SproutDeclaration` + host `anonymityMode`;
 *   Tier A (`hmac_persistent`) NEVER claims "Anonymous" / "匿名", and missing names are never faked as "Agent"/"作者".
 */
import { useEffect, useRef, useState } from "react";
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
  MAX_HOST_BUTTON_NAME_CHARS,
  MAX_HOST_NAME_CHARS,
  MAX_HOST_VALUE_CHARS,
  MAX_STAGE_NAME_CHARS,
  formatHostToken,
  formatStageConfirmTitle,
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
  lineHeight: 1.5,
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.25))",
};

const NEUTRAL_ROW: CSSProperties = {
  ...ROW_BASE,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
};

/**
 * Inline `<bdi>` chip style for untrusted author/user tokens inside host chrome rows and dialog
 * titles (`raft-design#1618` "Words that aren't the host's"): 2px shorter than row line height,
 * subtle fill over `--sprout-bg-raised`, `4px`/`--radius-sticker` corners, same font as the row
 * (never monospace), `foreground` ink, and `box-decoration-break: clone` for wrapped long values.
 */
export const HOST_TOKEN_CHIP_STYLE: CSSProperties = {
  display: "inline",
  padding: "1px 6px",
  borderRadius: "var(--radius-sticker, 4px)",
  backgroundColor: "var(--fill-muted, rgba(128, 128, 128, 0.14))",
  color: "var(--foreground, var(--sprout-fg, inherit))",
  font: "inherit",
  lineHeight: "calc(1em + 2px)",
  overflowWrap: "anywhere",
  boxDecorationBreak: "clone",
  WebkitBoxDecorationBreak: "clone",
};

const BTN_NAME_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(7.5rem, 40vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};

const BTN_STAGE_BDI_STYLE: CSSProperties = {
  display: "inline-block",
  maxWidth: "min(14rem, 55vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
};

function HostTokenChip({ children }: { readonly children: string }): ReactNode {
  return (
    <bdi data-sprout-host-token="" style={HOST_TOKEN_CHIP_STYLE}>
      {children}
    </bdi>
  );
}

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
  fontSize: 12,
  lineHeight: 1.4,
  color: "var(--foreground-hint, var(--sprout-fg-muted, #475569))",
  backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
  borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.2))",
};

const BTN_NEUTRAL: CSSProperties = {
  padding: "4px 10px",
  borderRadius: 6,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  maxWidth: "100%",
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
  maxWidth: "100%",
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
  maxWidth: "min(400px, calc(100vw - 32px))",
  boxSizing: "border-box",
  borderRadius: 12,
  padding: 16,
  backgroundColor: "var(--sprout-bg, #ffffff)",
  color: "var(--sprout-fg, #0f172a)",
  border: "1px solid var(--sprout-border, rgba(128,128,128,0.28))",
  boxShadow: "0 12px 32px rgba(0,0,0,0.2)",
};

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

const MAX_VISIBLE_HOST_ROWS = 3;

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
 * Pure headless model shared by `DefaultHostChrome`, `RaftUiHostChrome`, and custom DS host chrome.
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

function DefaultStageConfirmDialog({
  locale,
  confirmTitleText,
  confirmTitleNode,
  confirmActionNode,
  consequence,
  sourceIcon,
  dialogSourceLabel,
  onConfirmStage,
  onCancelStage,
}: {
  readonly locale: SproutLocale;
  readonly confirmTitleText: string;
  readonly confirmTitleNode: ReactNode;
  readonly confirmActionNode: ReactNode;
  readonly consequence: string;
  readonly sourceIcon?: ReactNode;
  readonly dialogSourceLabel: string;
  readonly onConfirmStage: () => void;
  readonly onCancelStage: () => void;
}): ReactNode {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCancelRef = useRef(onCancelStage);
  onCancelRef.current = onCancelStage;

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    const hasNativeModal = typeof dlg.showModal === "function";
    if (hasNativeModal) {
      if (!dlg.open) {
        try {
          dlg.showModal();
        } catch {
          dlg.setAttribute("open", "");
        }
      }
    } else {
      dlg.setAttribute("open", "");
      cancelBtnRef.current?.focus?.();
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onCancelRef.current();
      }
    };
    if (!hasNativeModal && typeof document !== "undefined") {
      document.addEventListener("keydown", onKeyDown);
    }
    return () => {
      if (!hasNativeModal && typeof document !== "undefined") {
        document.removeEventListener("keydown", onKeyDown);
      }
      if (dlg.open) {
        try {
          dlg.close?.();
        } catch {
          dlg.removeAttribute("open");
        }
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      data-sprout-stage-confirm=""
      role="alertdialog"
      aria-modal="true"
      aria-label={confirmTitleText}
      onCancel={(e) => {
        e.preventDefault();
        onCancelStage();
      }}
      style={{
        ...DIALOG_BACKDROP,
        margin: 0,
        border: "none",
        width: "100vw",
        height: "100vh",
        maxWidth: "none",
        maxHeight: "none",
      }}
    >
      <div style={{ ...DIALOG_PANEL, padding: 0, overflow: "hidden" }}>
        <div style={{ padding: 16 }}>
          <div
            style={{
              fontSize: 14,
              fontWeight: 700,
              lineHeight: 1.5,
              marginBottom: 6,
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
              overflowWrap: "anywhere",
            }}
          >
            {confirmTitleNode}
          </div>
          <div style={{ fontSize: 14, lineHeight: 1.5, color: "var(--sprout-fg-muted, #475569)" }}>
            {consequence}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
            <button ref={cancelBtnRef} type="button" style={BTN_GHOST} onClick={onCancelStage}>
              {locale === "zh" ? "取消" : "Cancel"}
            </button>
            <button
              type="button"
              data-sprout-stage-confirm-btn=""
              style={BTN_PRIMARY}
              onClick={onConfirmStage}
            >
              {confirmActionNode}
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
            backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.06))",
            borderTop: "1px solid var(--sprout-border, rgba(128,128,128,0.22))",
          }}
        >
          {sourceIcon ? <span style={{ display: "inline-flex", width: 16, height: 16 }}>{sourceIcon}</span> : null}
          <bdi style={{ fontWeight: 600 }}>{dialogSourceLabel}</bdi>
        </div>
      </div>
    </dialog>
  );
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
