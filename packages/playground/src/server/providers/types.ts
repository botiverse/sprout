/**
 * Shared provider contracts and OAR CLI launch constants for `@sprout-build/playground`.
 */
import type { SharedSnapshot } from "@sprout-build/protocol";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export function normalizeDesignSystem(raw: unknown): DesignSystemId {
  return raw === DESIGN_SYSTEM_ID.RAFT_UI || raw === DESIGN_SYSTEM_ID.OPEN
    ? raw
    : DESIGN_SYSTEM_ID.PIKA;
}

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly model: string | null;
  readonly mock?: boolean;
}

/**
 * Locked-down CLI flags for OAR Claude sessions:
 * disables interactive bypass (`--dangerously-skip-permissions`) in favor of `dontAsk`
 * and strips every built-in tool (`--tools ""`) so public playground sessions are strictly text-only.
 */
export const OAR_CLAUDE_LOCKED_LAUNCH_ARGS = ["--permission-mode", "dontAsk", "--tools", ""] as const;

export const OAR_ANTIGRAVITY_SANDBOX_LAUNCH_ARGS = [
  "--sandbox",
  "--include-default-customizations=false",
] as const;

export interface ProviderMessage {
  role: "user" | "assistant";
  content: string;
}

export interface WakeTurnContext {
  readonly surfaceId: string;
  readonly state: string;
  readonly summary: string;
  readonly inboundText: string;
  readonly actor: string;
}

export interface TurnContext {
  chatId?: string;
  messages: readonly ProviderMessage[];
  cardSnapshots: Readonly<Record<string, SharedSnapshot>>;
  designSystem: DesignSystemId;
  /** Optional model option id requested for this turn (validated by provider). */
  requestedModel?: string | null;
  wake?: WakeTurnContext;
  signal: AbortSignal;
  onChunk(text: string): void;
  /** Optional callback for live model reasoning/thinking deltas streamed prior to answer tokens. */
  onReasoning?(text: string): void;
  /** Invoked once the underlying runtime confirms the active provider & model id. */
  onModelResolved?(info: { provider: string; model: string | null }): void;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string | null;
  /** Selectable models exposed to the Playground UI and accepted as server-side overrides. */
  listModels?(): readonly ModelOption[];
  /** Validate and resolve a requested model option id; returns null if unsupported. */
  resolveModel?(requestedId?: string | null): { provider: string; model: string | null; id: string } | null;
  runTurn(ctx: TurnContext): Promise<void>;
  /** Optional hook invoked when a chat is deleted so providers can release pooled sessions. */
  releaseChat?(chatId: string): void;
  /** Optional cleanup hook invoked on server shutdown. */
  close?(): Promise<void>;
}
