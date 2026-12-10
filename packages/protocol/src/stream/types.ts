/**
 * Typed, monotonically sequenced, resumable streaming protocol for Sprout V2.
 *
 * Host-agnostic (zero Node/DOM dependencies): shared between server event emitters,
 * HTTP SSE / WebSocket transports, and browser/mobile clients.
 */

export const SPROUT_STREAM_PART_KIND = {
  REASONING: "reasoning",
  TEXT: "text",
  SPROUT: "sprout",
} as const;

export type SproutStreamPartKind =
  (typeof SPROUT_STREAM_PART_KIND)[keyof typeof SPROUT_STREAM_PART_KIND];

export const SPROUT_STREAM_EVENT_TYPE = {
  TURN_START: "turn.start",
  PART_START: "part.start",
  PART_DELTA: "part.delta",
  PART_REPLACE: "part.replace",
  PART_END: "part.end",
  TURN_DONE: "turn.done",
} as const;

export type SproutStreamEventType =
  (typeof SPROUT_STREAM_EVENT_TYPE)[keyof typeof SPROUT_STREAM_EVENT_TYPE];

export type SproutStreamDelivery = "stream" | "oneshot";
export type SproutStreamStatus = "streaming" | "done" | "stopped" | "error";

export interface SproutStreamTiming {
  readonly firstReasoningMs?: number;
  readonly firstTokenMs?: number;
  readonly totalMs?: number;
}

export interface ReasoningStreamPart {
  readonly kind: typeof SPROUT_STREAM_PART_KIND.REASONING;
  readonly partId: string;
  readonly content: string;
  readonly closed: boolean;
}

export interface TextStreamPart {
  readonly kind: typeof SPROUT_STREAM_PART_KIND.TEXT;
  readonly partId: string;
  readonly content: string;
  readonly closed: boolean;
}

export interface SproutCodeStreamPart {
  readonly kind: typeof SPROUT_STREAM_PART_KIND.SPROUT;
  readonly partId: string;
  readonly surfaceId: string;
  readonly segmentIndex: number;
  readonly content: string;
  readonly closed: boolean;
}

export type SproutStreamPart =
  | ReasoningStreamPart
  | TextStreamPart
  | SproutCodeStreamPart;

export interface TurnStartEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.TURN_START;
  readonly chatId: string;
  readonly messageId: string;
  readonly delivery: SproutStreamDelivery;
  readonly provider?: string;
  readonly model?: string | null;
}

export interface PartStartEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.PART_START;
  readonly partId: string;
  readonly kind: SproutStreamPartKind;
  readonly surfaceId?: string;
  readonly segmentIndex?: number;
}

export interface PartDeltaEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.PART_DELTA;
  readonly partId: string;
  readonly kind: SproutStreamPartKind;
  readonly offset: number;
  readonly delta: string;
}

export interface PartReplaceEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.PART_REPLACE;
  readonly partId: string;
  readonly kind: SproutStreamPartKind;
  readonly content: string;
  readonly closed: boolean;
  readonly surfaceId?: string;
  readonly segmentIndex?: number;
}

export interface PartEndEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.PART_END;
  readonly partId: string;
  readonly kind: SproutStreamPartKind;
  readonly closed: boolean;
}

export interface TurnDoneEventPayload {
  readonly type: typeof SPROUT_STREAM_EVENT_TYPE.TURN_DONE;
  readonly status: Exclude<SproutStreamStatus, "streaming">;
  readonly error?: string;
  readonly content: string;
  readonly reasoning?: string;
  readonly timing?: SproutStreamTiming;
  readonly autoRepaired?: boolean;
  readonly parts?: readonly SproutStreamPart[];
}

export type SproutStreamEventPayload =
  | TurnStartEventPayload
  | PartStartEventPayload
  | PartDeltaEventPayload
  | PartReplaceEventPayload
  | PartEndEventPayload
  | TurnDoneEventPayload;

export type SproutStreamEvent = SproutStreamEventPayload & {
  readonly seq: number;
  readonly streamId: string;
};
