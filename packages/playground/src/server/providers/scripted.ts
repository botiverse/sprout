/**
 * Deterministic, zero-network scripted provider for offline demos and automated tests.
 */
import { DESIGN_SYSTEM_ID, PROVIDER_ID } from "../../shared/constants";
import {
  CANNED_CHECKLIST_RAFT,
  CANNED_DASHBOARD,
  CANNED_POLL_OPEN,
  CANNED_POLL_PIKA,
  CANNED_POLL_RAFT,
  CANNED_SKILL_PICKER,
} from "./cannedCards";
import type { ModelOption, ModelProvider, TurnContext } from "./types";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const id = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(id);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });

export class ScriptedProvider implements ModelProvider {
  readonly name = PROVIDER_ID.SCRIPTED;
  readonly model = null;

  constructor(
    private readonly delayMs = 12,
    private readonly chunkSize = 18,
  ) {}

  listModels(): readonly ModelOption[] {
    return [
      {
        id: PROVIDER_ID.SCRIPTED,
        label: "Scripted (mock)",
        provider: PROVIDER_ID.SCRIPTED,
        model: null,
        mock: true,
      },
    ];
  }

  resolveModel(
    requestedId?: string | null,
  ): { provider: string; model: string | null; id: string } | null {
    if (!requestedId || requestedId === PROVIDER_ID.SCRIPTED) {
      return { id: PROVIDER_ID.SCRIPTED, provider: PROVIDER_ID.SCRIPTED, model: null };
    }
    return null;
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    ctx.onModelResolved?.({ provider: this.name, model: null });
    let reply: string;
    if (ctx.wake) {
      reply = `Wake triggered on \`${ctx.wake.state}\` by ${ctx.wake.actor}.\n\nCurrent summary:\n\n\`\`\`text\n${ctx.wake.summary || "(empty)"}\n\`\`\``;
    } else {
      const last = ctx.messages[ctx.messages.length - 1]?.content.toLowerCase() ?? "";
      if (/dash|chart|metric|graph|css|grid|报表|数据/.test(last)) {
        reply = CANNED_DASHBOARD;
      } else if (/check|todo|task|事务|清单|待办/.test(last)) {
        reply = CANNED_CHECKLIST_RAFT;
      } else if (/skill|plugin|recommend|技能|推荐/.test(last)) {
        reply = CANNED_SKILL_PICKER;
      } else if (ctx.designSystem === DESIGN_SYSTEM_ID.PIKA) {
        reply = CANNED_POLL_PIKA;
      } else if (ctx.designSystem === DESIGN_SYSTEM_ID.OPEN) {
        reply = CANNED_POLL_OPEN;
      } else {
        reply = CANNED_POLL_RAFT;
      }
    }
    for (let i = 0; i < reply.length; i += this.chunkSize) {
      if (ctx.signal.aborted) break;
      ctx.onChunk(reply.slice(i, i + this.chunkSize));
      if (this.delayMs > 0) await sleep(this.delayMs, ctx.signal);
    }
  }
}
