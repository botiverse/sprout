import type { IncomingMessage, ServerResponse } from "node:http";
import { extractSproutDeclaration } from "@sprout-build/compiler/extract";
import {
  applySharedOp,
  createInitialSnapshot,
  formatSharedStateForAgent,
  projectSnapshotForViewer,
  renderPlainTextFallback,
} from "@sprout-build/protocol";
import type { SharedOpRequest } from "@sprout-build/protocol";
import { WS_FRAME_TYPE } from "../shared/constants";
import { jsonResponse, readBody } from "./auth";
import { normalizeDesignSystem } from "./providers";
import type { DesignSystemId, WakeTurnContext } from "./providers";
import { findSurfaceSource } from "./store";
import { SAFE_SURFACE_ID_RE } from "./types";
import type { ChatMessage, ChatThread } from "./types";

export interface SurfaceOpRouteContext {
  readonly chats: Map<string, ChatThread>;
  readonly broadcast: (payload: Record<string, unknown>) => void;
  readonly persist: () => void;
  readonly startAssistantTurn: (
    chat: ChatThread,
    opts: { designSystem: DesignSystemId; wake: WakeTurnContext },
  ) => ChatMessage;
}

export async function handleSurfaceOpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  rawChatId: string,
  rawSurfaceId: string,
  ctx: SurfaceOpRouteContext,
): Promise<void> {
  let chatId: string;
  let surfaceId: string;
  try {
    chatId = decodeURIComponent(rawChatId);
    surfaceId = decodeURIComponent(rawSurfaceId);
  } catch {
    jsonResponse(res, 400, { error: "Malformed path parameter" });
    return;
  }
  if (!SAFE_SURFACE_ID_RE.test(surfaceId)) {
    jsonResponse(res, 400, { error: "Invalid surfaceId" });
    return;
  }
  const chat = ctx.chats.get(chatId);
  if (!chat) {
    jsonResponse(res, 404, { error: "Chat not found" });
    return;
  }

  try {
    const body = JSON.parse(await readBody(req)) as {
      op?: SharedOpRequest;
      actor?: {
        actorId?: string;
        isAuthor?: boolean;
        isChannelMember?: boolean;
        isAgent?: boolean;
        name?: string;
      };
      designSystem?: unknown;
    };
    if (!body.op || typeof body.op !== "object") {
      jsonResponse(res, 400, { error: "Missing op" });
      return;
    }
    const source = findSurfaceSource(chat, surfaceId);
    if (!source) {
      jsonResponse(res, 404, { error: "Surface source not found" });
      return;
    }

    const extracted = extractSproutDeclaration(source);
    if (!extracted.ok) {
      jsonResponse(res, 400, {
        ok: false,
        code: "invalid_op",
        message: extracted.diagnostics[0]?.message ?? "Invalid schema",
      });
      return;
    }
    const { shared, wake } = extracted.declaration;
    const existing = Object.hasOwn(chat.cardSnapshots, surfaceId)
      ? chat.cardSnapshots[surfaceId]
      : undefined;
    const current = existing ?? createInitialSnapshot(shared);
    const actorId =
      typeof body.actor?.actorId === "string" && body.actor.actorId.trim()
        ? body.actor.actorId.trim()
        : "u_you";
    const actorName =
      typeof body.actor?.name === "string" && body.actor.name.trim()
        ? body.actor.name.trim()
        : actorId;
    const result = applySharedOp(shared, current, body.op, {
      actorId,
      isAuthor: body.actor?.isAuthor !== false,
      isChannelMember: body.actor?.isChannelMember !== false,
      isAgent: Boolean(body.actor?.isAgent),
      timestamp: Date.now(),
      wakeRules: wake,
    });
    if (!result.ok) {
      jsonResponse(res, 200, {
        ok: false,
        code: result.code,
        message: result.message,
        conflict: result.conflict,
      });
      return;
    }

    chat.cardSnapshots[surfaceId] = result.snapshot;
    ctx.broadcast({
      type: WS_FRAME_TYPE.SURFACE_SNAPSHOT,
      chatId: chat.id,
      surfaceId,
      snapshot: result.snapshot,
    });
    ctx.persist();

    let wakeMessage: ChatMessage | undefined;
    if (result.triggeredWakes.length > 0) {
      const agentView = projectSnapshotForViewer(shared, result.snapshot, {
        viewerId: "agent",
        isAuthor: true,
        isAgent: true,
      });
      const summary = renderPlainTextFallback(shared, agentView, {
        template: extracted.declaration.fallbackTemplate,
      });
      const inboundText = formatSharedStateForAgent(shared, agentView, {
        messageId: surfaceId,
      });
      const designSystem =
        body.designSystem !== undefined
          ? normalizeDesignSystem(body.designSystem)
          : chat.designSystem;
      wakeMessage = ctx.startAssistantTurn(chat, {
        designSystem,
        wake: {
          surfaceId,
          state: body.op.state,
          summary,
          inboundText,
          actor: actorName,
        },
      });
    }

    jsonResponse(res, 200, {
      ok: true,
      snapshot: result.snapshot,
      triggeredWakes: result.triggeredWakes,
      ...(wakeMessage ? { wakeMessage } : {}),
    });
  } catch {
    jsonResponse(res, 400, { error: "Invalid JSON" });
  }
}
