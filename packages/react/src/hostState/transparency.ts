/**
 * Unforgeable host transparency lines and header stage badge derivation from
 * statically extracted `SproutDeclaration` + authoritative `ViewerSnapshot`.
 */
import type { AnonymityMode, SproutDeclaration, ViewerSnapshot } from "@sprout-build/protocol";
import { isPlainRecord, readOwnData, safeIsArray } from "../constants.js";
import {
  MAX_HOST_NAME_CHARS,
  MAX_STAGE_NAME_CHARS,
  sanitizeHostDisplayText,
} from "../hostText.js";
import type {
  HostStageHeaderBadge,
  HostTransparencyInfo,
  HostWakeLogEntry,
  SproutLocale,
} from "../staticTypes.js";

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
  const rawLocale = readOwnData(safeOpts, "locale");
  const locale: SproutLocale = rawLocale === "zh" ? "zh" : "en";
  // Conservative default (weakest claim): never claim "Anonymous / untraceable" unless host explicitly sets it.
  const anonymityMode = readOwnData(safeOpts, "anonymityMode") ?? "hmac_persistent";
  const safeSource = sanitizeHostDisplayText(
    readOwnData(safeOpts, "sourceName") as string | undefined,
    MAX_HOST_NAME_CHARS,
  );
  const author =
    sanitizeHostDisplayText(
      readOwnData(safeOpts, "authorName") as string | undefined,
      MAX_HOST_NAME_CHARS,
    ) || safeSource;
  const agent =
    sanitizeHostDisplayText(
      readOwnData(safeOpts, "agentName") as string | undefined,
      MAX_HOST_NAME_CHARS,
    ) || safeSource;

  const wakeLogs: HostWakeLogEntry[] = [];
  const rawWakeLogs = readOwnData(safeOpts, "wakeLogs");
  if (safeIsArray(rawWakeLogs)) {
    try {
      const lim = Math.min(rawWakeLogs.length, 64);
      for (let i = 0; i < lim; i++) {
        const d = Object.getOwnPropertyDescriptor(rawWakeLogs, i);
        const log = d && "value" in d ? d.value : undefined;
        if (!isPlainRecord(log)) continue;
        wakeLogs.push({
          agentName: sanitizeHostDisplayText(
            readOwnData(log, "agentName") as string | undefined,
            MAX_HOST_NAME_CHARS,
          ),
          time: sanitizeHostDisplayText(readOwnData(log, "time") as string | undefined, 24),
        });
      }
    } catch {
      // Ignore hostile proxy traps on wakeLogs.
    }
  }

  if (!isPlainRecord(declaration)) {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }
  const sharedObj = readOwnData(declaration, "shared");
  if (!isPlainRecord(sharedObj)) {
    return { visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs };
  }

  const visSeen = new Set<string>();
  const visibilityLines: string[] = [];
  let hasAnonymous = false;

  try {
    for (const key of Object.keys(sharedObj)) {
      const spec = readOwnData(sharedObj, key);
      if (!isPlainRecord(spec)) continue;
      const specRead = readOwnData(spec, "read");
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
      if (readOwnData(spec, "kind") === "perUser" && readOwnData(spec, "anonymous") === true) {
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
  const rawWake = readOwnData(declaration, "wake");
  if (safeIsArray(rawWake)) {
    try {
      const lim = Math.min(rawWake.length, 64);
      for (let i = 0; i < lim; i++) {
        const d = Object.getOwnPropertyDescriptor(rawWake, i);
        const rule = d && "value" in d ? d.value : undefined;
        if (!isPlainRecord(rule)) continue;
        const line =
          readOwnData(rule, "on") === "advance"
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
  const sharedObj = readOwnData(declaration, "shared");
  if (!isPlainRecord(sharedObj)) return null;
  const statesRaw = isPlainRecord(snapshot) ? readOwnData(snapshot, "states") : null;
  const statesMap = isPlainRecord(statesRaw) ? statesRaw : null;

  try {
    for (const name of Object.keys(sharedObj)) {
      const spec = readOwnData(sharedObj, name);
      if (!isPlainRecord(spec) || readOwnData(spec, "kind") !== "stage") continue;
      const declaredStages = readStringArraySafe(readOwnData(spec, "stages"));
      const rawSt = statesMap ? readOwnData(statesMap, name) : undefined;
      const stCurrent =
        isPlainRecord(rawSt) && typeof readOwnData(rawSt, "current") === "string"
          ? (readOwnData(rawSt, "current") as string)
          : undefined;
      const validStCurrent =
        stCurrent !== undefined &&
        (!declaredStages || declaredStages.length === 0 || declaredStages.includes(stCurrent))
          ? stCurrent
          : undefined;
      const specInitial = readOwnData(spec, "initial");
      const rawCurrent =
        validStCurrent ??
        (typeof specInitial === "string" ? specInitial : undefined) ??
        declaredStages?.[0];
      const current = sanitizeHostDisplayText(rawCurrent, MAX_STAGE_NAME_CHARS);
      if (!current) continue;
      const successStages = readStringArraySafe(readOwnData(spec, "successStages"));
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
