/**
 * Server-side Sprout card pre-render & interactive `selfCheckSprout()` + 1-round silent auto-repair.
 */
import { selfCheckSprout } from "@sprout/core";
import type { SharedSnapshot } from "@sprout/protocol";
import { PROVIDER_ID, WS_FRAME_TYPE } from "../shared/constants";
import {
  getPlaygroundComponentRules,
  getPlaygroundHostManifest,
  getPlaygroundModulePolicy,
} from "../shared/hostConfig";
import { parseMessageSegments, replaceSproutSegment } from "../shared/parseMessage";
import type { DesignSystemId, ModelProvider, ProviderMessage } from "./providers";
import type { ChatMessage, ChatThread } from "./types";

export interface SelfCheckRepairContext {
  readonly chats: Map<string, ChatThread>;
  readonly provider: ModelProvider;
  readonly broadcast: (event: Record<string, unknown>) => void;
}

export interface SelfCheckRepairOpts {
  readonly designSystem: DesignSystemId;
  readonly requestedModelId: string;
  readonly historyBeforeMsg: ProviderMessage[];
  readonly snapshotsCopy: Record<string, SharedSnapshot>;
  readonly signal: AbortSignal;
  readonly includeSourceInPrompt: boolean;
  readonly broadcastUpdates?: boolean;
  readonly draftTarget?: { content: string; reasoning?: string };
}

export async function runSelfCheckAndRepair(
  ctx: SelfCheckRepairContext,
  chat: ChatThread,
  msg: ChatMessage,
  opts: SelfCheckRepairOpts,
): Promise<boolean> {
  if (opts.signal.aborted || !ctx.chats.has(chat.id)) return false;
  if (msg.provider === PROVIDER_ID.SCRIPTED) return false;
  const target = opts.draftTarget ?? msg;
  const shouldBroadcast = opts.broadcastUpdates !== false;
  const segments = parseMessageSegments(target.content);
  let targetIdx = -1;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]!.kind === "sprout") {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx === -1) return false;
  const brokenSource = segments[targetIdx]!.content;
  const components = getPlaygroundComponentRules(opts.designSystem);
  const modulePolicy = getPlaygroundModulePolicy(opts.designSystem);
  const manifest = getPlaygroundHostManifest(opts.designSystem);

  let initialCheck;
  try {
    initialCheck = await selfCheckSprout({
      source: brokenSource,
      components,
      modulePolicy,
      manifest,
      probeInteractions: true,
      resubmitHint: "Output ONLY one complete, fixed ```sprout ... ``` code block with zero surrounding prose.",
    });
  } catch {
    return false;
  }

  if (initialCheck.rendered && !initialCheck.needsAction && initialCheck.interaction.errors.length === 0) {
    return false;
  }

  const diagNotice = `\n[Auto-check] Detected card issue (${initialCheck.diagnostics[0]?.code ?? "RENDER_ERROR"}) — repairing automatically…\n`;
  const rOffset = target.reasoning?.length ?? 0;
  target.reasoning = (target.reasoning ?? "") + diagNotice;
  if (shouldBroadcast) {
    ctx.broadcast({
      type: WS_FRAME_TYPE.REASONING,
      chatId: chat.id,
      id: msg.id,
      offset: rOffset,
      delta: diagNotice,
    });
  }

  const repairInstruction = [
    "Your Sprout card failed pre-render self-check. Fix every issue below and output ONLY one complete corrected ```sprout ... ``` code block (no explanation outside the fence).",
    "",
    initialCheck.diagnosticText ||
      initialCheck.diagnostics.map((d) => `- [${d.code}] ${d.message}`).join("\n"),
    ...(opts.includeSourceInPrompt
      ? ["", "Broken card source to fix:", "```sprout", brokenSource, "```"]
      : []),
  ].join("\n");

  let repairBuffer = "";
  try {
    await ctx.provider.runTurn({
      chatId: chat.id,
      messages: [...opts.historyBeforeMsg, { role: "user", content: repairInstruction }],
      cardSnapshots: opts.snapshotsCopy,
      designSystem: opts.designSystem,
      requestedModel: opts.requestedModelId,
      signal: opts.signal,
      onReasoning: (delta) => {
        if (!delta || !ctx.chats.has(chat.id)) return;
        const off = target.reasoning?.length ?? 0;
        target.reasoning = (target.reasoning ?? "") + delta;
        if (shouldBroadcast) {
          ctx.broadcast({
            type: WS_FRAME_TYPE.REASONING,
            chatId: chat.id,
            id: msg.id,
            offset: off,
            delta,
          });
        }
      },
      onChunk: (chunk) => {
        repairBuffer += chunk;
      },
    });
  } catch {
    return false;
  }

  if (opts.signal.aborted || !ctx.chats.has(chat.id) || !repairBuffer.trim()) return false;

  const repairedSeg = parseMessageSegments(repairBuffer).find(
    (s) => s.kind === "sprout" && s.content.trim().length > 0,
  );
  const candidateSource = repairedSeg?.content?.trim();
  if (!candidateSource || candidateSource === brokenSource.trim()) return false;

  let repairedCheck;
  try {
    repairedCheck = await selfCheckSprout({
      source: candidateSource,
      components,
      modulePolicy,
      manifest,
      probeInteractions: true,
    });
  } catch {
    return false;
  }

  const improved =
    (repairedCheck.rendered && !initialCheck.rendered) ||
    (repairedCheck.ok && !initialCheck.ok) ||
    (repairedCheck.rendered && repairedCheck.diagnostics.length < initialCheck.diagnostics.length);

  if (!improved) return false;

  target.content = replaceSproutSegment(target.content, targetIdx, candidateSource);
  msg.autoRepaired = true;
  const doneNote = repairedCheck.ok
    ? "[Auto-check] Card repaired and verified.\n"
    : `[Auto-check] Card repaired (${repairedCheck.diagnostics.length} non-blocking notice${repairedCheck.diagnostics.length === 1 ? "" : "s"}).\n`;
  const dOff = target.reasoning?.length ?? 0;
  target.reasoning = (target.reasoning ?? "") + doneNote;
  if (shouldBroadcast) {
    ctx.broadcast({
      type: WS_FRAME_TYPE.REASONING,
      chatId: chat.id,
      id: msg.id,
      offset: dOff,
      delta: doneNote,
    });
    ctx.broadcast({ type: WS_FRAME_TYPE.MESSAGE, chatId: chat.id, message: msg });
  }
  return true;
}
