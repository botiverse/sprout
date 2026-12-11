/**
 * Single-source-of-truth protocol, route, WebSocket frame, storage, UI mode,
 * host-action, and visual constants shared between `@sprout-build/playground` server and web.
 */

export const WS_PROTOCOL = "sprout.v1" as const;

export const API_ROUTE = {
  HEALTH: "/api/health",
  AUTH_SESSION: "/api/auth/session",
  WS_TICKET: "/api/ws-ticket",
  STATE: "/api/state",
  CHATS: "/api/chats",
  WS: "/api/ws",
} as const;

export function messageStreamRoute(chatId: string, messageId: string): string {
  return `${API_ROUTE.CHATS}/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/stream`;
}

export const WS_FRAME_TYPE = {
  HELLO: "hello",
  BEAT: "beat",
  PING: "ping",
  PONG: "pong",
  CHAT_CREATED: "chat_created",
  CHAT_UPDATED: "chat_updated",
  CHAT_DELETED: "chat_deleted",
  MESSAGE: "message",
  DONE: "done",
  SURFACE_SNAPSHOT: "surface_snapshot",
} as const;

export const CHAT_ROLE = {
  USER: "user",
  ASSISTANT: "assistant",
} as const;

export const MESSAGE_STATUS = {
  STREAMING: "streaming",
  DONE: "done",
  STOPPED: "stopped",
  ERROR: "error",
} as const;

export const DELIVERY_MODE = {
  STREAM: "stream",
  ONESHOT: "oneshot",
} as const;

export type DeliveryMode = (typeof DELIVERY_MODE)[keyof typeof DELIVERY_MODE];

export const PROVIDER_ID = {
  SCRIPTED: "scripted",
  ANTHROPIC: "anthropic",
  OAR_CLAUDE: "oar:claude",
  OAR_ANTIGRAVITY: "oar:antigravity",
} as const;

export const DESIGN_SYSTEM_ID = {
  PIKA: "pika",
  RAFT_UI: "raft-ui",
  OPEN: "open",
} as const;

export const UI_MODE = {
  NORMAL: "normal",
  DEBUG: "debug",
} as const;

export const HOST_ACTION_ID = {
  COPY_TEXT: "copy_text",
  DRAFT_REPLY: "draft_reply",
  NOTIFY: "notify",
  OPEN_URL: "open_url",
  SEAL_SECRET: "seal_secret",
} as const;

export const STORAGE_KEY = {
  STREAMING: "sprout_playground_streaming",
  SIDEBAR_COLLAPSED: "sprout_playground_sidebar_collapsed",
  THEME_MODE: "sprout_pika_theme_mode",
  THEME_NAME: "sprout_pika_theme_name",
  UI_MODE: "sprout_playground_ui_mode",
} as const;

export const CANVAS_OP_TYPE = {
  CLEAR: "clear",
  RECT: "rect",
  FILL_RECT: "fillRect",
  STROKE_RECT: "strokeRect",
  CIRCLE: "circle",
  ARC: "arc",
  ELLIPSE: "ellipse",
  LINE: "line",
  POLYLINE: "polyline",
  POLYGON: "polygon",
  PATH: "path",
  TEXT: "text",
} as const;
