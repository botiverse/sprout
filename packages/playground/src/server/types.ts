/**
 * Server-side data structures and public options for `@sprout-build/playground`.
 */
import type { SharedSnapshot } from "@sprout-build/protocol";
import type { SproutStreamPart } from "@sprout-build/protocol/stream";
import type { DeliveryMode } from "../shared/constants";
import type { DesignSystemId, ModelProvider } from "./providers";

export const DEFAULT_CHAT_TITLE = "New chat";
export const SAFE_SURFACE_ID_RE = /^m\d+-\d+$/;

export interface MessageTiming {
  firstReasoningMs?: number;
  firstTokenMs?: number;
  totalMs?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  author?: string;
  content: string;
  reasoning?: string;
  /** Structured typed parts emitted by the server-side incremental `StreamSegmenter`. */
  parts?: SproutStreamPart[];
  /** Latest monotonic SSE event cursor (`Last-Event-ID`) emitted for this message. */
  streamSeq?: number;
  /** Monotonic generation epoch for this message (starts at 1; increments on manual repair). */
  streamEpoch?: number;
  timing?: MessageTiming;
  designSystem?: DesignSystemId;
  provider?: string;
  model?: string | null;
  streaming?: boolean;
  status?: "streaming" | "done" | "stopped" | "error";
  delivery?: DeliveryMode;
  autoRepaired?: boolean;
  error?: string;
  actionContext?: { surfaceId: string; action: string; actor: string };
  createdAt: number;
}

export interface ChatThread {
  id: string;
  title: string;
  designSystem: DesignSystemId;
  /** Optional selected model option id for this chat (defaults to server default). */
  model?: string;
  messages: ChatMessage[];
  cardSnapshots: Record<string, SharedSnapshot>;
  createdAt: number;
  updatedAt: number;
}

export interface PlaygroundServerOptions {
  provider: ModelProvider;
  accessToken?: string;
  staticDir?: string;
  dataDir?: string;
  /** Interval for WebSocket ping + application beat frames (keeps tunnels alive). Default 20_000 ms. */
  wsHeartbeatMs?: number;
  /** Optional explicit allowlist of WebSocket `Origin` headers (loopback & same-host are always allowed). */
  allowedOrigins?: readonly string[];
  /**
   * When true (default), automatically runs `selfCheckSprout()` after live LLM turns containing a
   * ` ```sprout ` block and triggers up to 1 silent self-repair turn if rendering or schema checks fail.
   */
  autoRepair?: boolean;
}

export interface PlaygroundServer {
  readonly accessToken: string;
  listen(port: number): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

export type DemoServerOptions = PlaygroundServerOptions;
export type DemoServer = PlaygroundServer;
