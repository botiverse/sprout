/**
 * Direct Anthropic Messages API streaming provider for `@sprout-build/playground`.
 */
import { PROVIDER_ID } from "../../shared/constants";
import { buildSystemPrompt } from "./prompts";
import type { ModelOption, ModelProvider, TurnContext } from "./types";

export class AnthropicProvider implements ModelProvider {
  readonly name = PROVIDER_ID.ANTHROPIC;
  private clientPromise: Promise<InstanceType<typeof import("@anthropic-ai/sdk").default>> | null = null;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly baseURL?: string,
    private readonly maxTokens = 8192,
  ) {}

  listModels(): readonly ModelOption[] {
    return [{ id: this.model, label: this.model, provider: this.name, model: this.model }];
  }

  resolveModel(
    requestedId?: string | null,
  ): { provider: string; model: string | null; id: string } | null {
    if (!requestedId || requestedId === this.model) {
      return { id: this.model, provider: this.name, model: this.model };
    }
    return null;
  }

  private getClient() {
    if (!this.clientPromise) {
      this.clientPromise = import("@anthropic-ai/sdk").then(
        ({ default: Anthropic }) =>
          new Anthropic({ apiKey: this.apiKey, ...(this.baseURL ? { baseURL: this.baseURL } : {}) }),
      );
    }
    return this.clientPromise;
  }

  async runTurn(ctx: TurnContext): Promise<void> {
    ctx.onModelResolved?.({ provider: this.name, model: this.model });
    const client = await this.getClient();
    const messages = ctx.messages.map((m) => ({ role: m.role, content: m.content }));
    if (ctx.wake) {
      messages.push({ role: "user", content: ctx.wake.inboundText });
    }
    const stream = client.messages.stream(
      {
        model: this.model,
        max_tokens: this.maxTokens,
        system: buildSystemPrompt(ctx.designSystem),
        messages,
      },
      { signal: ctx.signal },
    );
    for await (const ev of stream) {
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
        ctx.onChunk(ev.delta.text);
      }
    }
  }
}
