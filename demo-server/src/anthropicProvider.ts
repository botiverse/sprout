/**
 * The agent on Claude, through the official SDK's streaming Messages API with a manual
 * tool loop.
 *
 * UNTESTED: written from the SDK's documented API (@anthropic-ai/sdk 1.8.0:
 * client.messages.stream, stream.on("text"), stream.finalMessage(), tool_use /
 * tool_result blocks). It typechecks against the SDK; it has never made a request,
 * because no key was available when it was written.
 *
 * Credentials come from this process's environment only (ANTHROPIC_API_KEY, and
 * ANTHROPIC_BASE_URL when set). They are handed to the SDK client and to nothing else:
 * not to a response, not to an event, not to a log line. Errors are reported by class
 * and HTTP status, never with their message or headers.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { JsonValue } from "@sprout-ui/state-action";
import { TOOL_DEFINITIONS } from "./provider";
import type { ModelProvider, ToolResult, TurnIo, TurnRequest } from "./provider";

export const DEFAULT_MODEL = "claude-opus-5-5";
const MAX_TOKENS = 64000;
const MAX_LOOPS = 8;

export interface AnthropicOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
}

/** An error whose message is safe to show: it says what kind of failure, nothing else. */
export class ProviderError extends Error {
  override name = "ProviderError";
}

function safeError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.AuthenticationError) return new ProviderError("the model API refused the server's credentials (401)");
  if (error instanceof Anthropic.PermissionDeniedError) return new ProviderError("the model API denied access (403)");
  if (error instanceof Anthropic.NotFoundError) return new ProviderError("the model API did not find the model or endpoint (404)");
  if (error instanceof Anthropic.RateLimitError) return new ProviderError("the model API is rate limiting the server (429)");
  if (error instanceof Anthropic.APIUserAbortError) return new ProviderError("the request was cancelled");
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError("the model API could not be reached");
  if (error instanceof Anthropic.APIError) return new ProviderError(`the model API answered with an error (${String(error.status ?? "no status")})`);
  return new ProviderError("the model turn failed");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic" as const;
  readonly model: string;
  private readonly client: Anthropic;

  constructor(options: AnthropicOptions) {
    if (!options.apiKey) throw new Error("AnthropicProvider needs ANTHROPIC_API_KEY in the server's environment");
    this.model = options.model || DEFAULT_MODEL;
    this.client = new Anthropic({ apiKey: options.apiKey, ...(options.baseURL ? { baseURL: options.baseURL } : {}) });
  }

  async runTurn(request: TurnRequest, io: TurnIo): Promise<void> {
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: request.userText }];
    // Tool inputs here are a few short fields: eager input streaming is left off, so the
    // API validates them against the schema (and a proxy behind ANTHROPIC_BASE_URL does
    // not have to know the field). They are checked again in runTool.
    const tools: Anthropic.Tool[] = TOOL_DEFINITIONS;
    try {
      for (let loop = 0; loop < MAX_LOOPS; loop++) {
        // Thinking is left to the model's default (adaptive on the default model).
        const stream = this.client.messages.stream({ model: this.model, max_tokens: MAX_TOKENS, system: request.system, tools, messages }, { signal: io.signal });
        stream.on("text", (delta) => io.text(delta));
        const message = await stream.finalMessage();

        if (message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence") return;
        if (message.stop_reason === "refusal") throw new ProviderError("the model declined this request");
        if (message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded") throw new ProviderError("the model's answer was cut off (token limit); nothing after the cut was run");
        if (message.stop_reason === "pause_turn") {
          messages.push({ role: "assistant", content: message.content });
          continue;
        }
        const calls = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        if (calls.length === 0) return;
        messages.push({ role: "assistant", content: message.content });
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const call of calls) {
          const result = await this.runTool(call.name, call.input, io);
          results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(result), ...(result.ok ? {} : { is_error: true }) });
        }
        messages.push({ role: "user", content: results });
      }
      throw new ProviderError(`the agent did not finish within ${MAX_LOOPS} model calls`);
    } catch (error) {
      throw safeError(error);
    }
  }

  private async runTool(name: string, input: unknown, io: TurnIo): Promise<ToolResult> {
    if (!isRecord(input) || typeof input.surfaceId !== "string") return { ok: false, error: "the input needs a surfaceId string" };
    if (name === "read_state") return io.tools.readState(input.surfaceId);
    if (name === "patch_state") {
      if (typeof input.key !== "string" || !("value" in input) || typeof input.expectedRevision !== "number") return { ok: false, error: "patch_state needs key (string), value (JSON) and expectedRevision (integer)" };
      return io.tools.patchState(input.surfaceId, input.key, input.value as JsonValue, input.expectedRevision);
    }
    return { ok: false, error: `unknown tool ${name.slice(0, 40)}` };
  }
}
