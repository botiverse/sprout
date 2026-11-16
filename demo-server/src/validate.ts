/**
 * The parse boundary of the HTTP API: a request body is unknown JSON until one of these
 * has returned it as a typed value. Anything that does not fit refuses the whole request
 * (nothing is dropped, cut or defaulted). The engine checks again what it owns (JSON
 * safety, sizes, revisions); these check the shape TypeScript only assumes.
 */
import type { EmitActionInput, JsonValue, ProposeStateInput, StateOperation, SurfaceIdentity } from "@sprout-ui/state-action";
import { MAX_ID_CHARS, VIEWER_ID } from "./wire";
import type { ChatDelivery, ChatSendRequest, GenerateRequest, GestureClaim } from "./wire";

export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
const bad = (message: string): never => {
  throw new RequestError(400, "INVALID_REQUEST", message);
};

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
const isInt = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) bad(`${what} has an unknown field "${key.slice(0, 40)}"`);
}

export function parseViewer(value: unknown): string {
  if (typeof value !== "string" || !VIEWER_ID.test(value)) return bad("viewerId must be 1..64 letters, digits, _ or -");
  return `viewer:${value}`;
}

export function parseIdentity(value: unknown): SurfaceIdentity {
  if (!isRecord(value)) return bad("identity must be an object");
  onlyKeys(value, ["scopeId", "surfaceId", "surfaceGeneration", "stateSchemaVersion"], "identity");
  const { scopeId, surfaceId, surfaceGeneration, stateSchemaVersion } = value;
  if (!isId(scopeId) || !isId(surfaceId)) return bad(`identity.scopeId and identity.surfaceId must be strings of 1..${MAX_ID_CHARS} characters`);
  if (!isInt(surfaceGeneration, 1) || !isInt(stateSchemaVersion, 1)) return bad("identity.surfaceGeneration and identity.stateSchemaVersion must be integers >= 1");
  return { scopeId, surfaceId, surfaceGeneration, stateSchemaVersion };
}

function parseOperations(value: unknown): StateOperation[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return bad("operations must be an array of 1..64 operations");
  return value.map((raw: unknown): StateOperation => {
    if (!isRecord(raw)) return bad("an operation must be an object");
    if (raw.op === "set") {
      onlyKeys(raw, ["op", "key", "value"], "a set operation");
      if (!isId(raw.key) || !("value" in raw)) return bad("a set operation needs a key and a value");
      return { op: "set", key: raw.key, value: raw.value as JsonValue };
    }
    if (raw.op === "init") {
      onlyKeys(raw, ["op", "initialState"], "an init operation");
      if (!isRecord(raw.initialState)) return bad("an init operation needs an initialState object");
      if (value.length !== 1) return bad("init must be the only operation");
      return { op: "init", initialState: raw.initialState as { [key: string]: JsonValue } };
    }
    return bad(`unknown operation "${String(raw.op).slice(0, 40)}"`);
  });
}

export function parsePropose(value: unknown): ProposeStateInput {
  if (!isRecord(value)) return bad("input must be an object");
  onlyKeys(value, ["identity", "sourceRevision", "expectedRevision", "operationId", "operations"], "input");
  if (!isInt(value.sourceRevision) || !isInt(value.expectedRevision)) return bad("sourceRevision and expectedRevision must be integers >= 0");
  if (!isId(value.operationId)) return bad("operationId must be a non-empty string");
  const operations = parseOperations(value.operations);
  if (operations[0]!.op === "init" && value.expectedRevision !== 0) return bad("init needs expectedRevision 0");
  return { identity: parseIdentity(value.identity), sourceRevision: value.sourceRevision, expectedRevision: value.expectedRevision, operationId: value.operationId, operations };
}

export function parseAction(value: unknown): EmitActionInput {
  if (!isRecord(value)) return bad("input must be an object");
  onlyKeys(value, ["identity", "sourceRevision", "action", "requestId", "expectedStateRevision", "payload", "saveOperations"], "input");
  if (!isInt(value.sourceRevision) || !isInt(value.expectedStateRevision)) return bad("sourceRevision and expectedStateRevision must be integers >= 0");
  if (!isId(value.requestId)) return bad("requestId must be a non-empty string");
  if (typeof value.action !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.action)) return bad("action must be a name of 1..64 characters");
  if (!("payload" in value)) return bad("payload is required (null when the action has none)");
  let saveOperations: EmitActionInput["saveOperations"];
  if (value.saveOperations !== undefined) {
    const save = value.saveOperations;
    if (!isRecord(save) || !isId(save.operationId)) return bad("saveOperations needs an operationId");
    onlyKeys(save, ["operationId", "operations"], "saveOperations");
    saveOperations = { operationId: save.operationId, operations: parseOperations(save.operations) };
  }
  return {
    identity: parseIdentity(value.identity),
    sourceRevision: value.sourceRevision,
    action: value.action,
    requestId: value.requestId,
    expectedStateRevision: value.expectedStateRevision,
    payload: value.payload as JsonValue,
    ...(saveOperations ? { saveOperations } : {}),
  };
}

export function parseGesture(value: unknown): GestureClaim {
  if (!isRecord(value) || !isId(value.sessionInstanceId) || !isInt(value.runtimeEpoch) || !isInt(value.frameRevision)) return bad("gesture needs sessionInstanceId, runtimeEpoch and frameRevision");
  return { sessionInstanceId: value.sessionInstanceId, runtimeEpoch: value.runtimeEpoch, frameRevision: value.frameRevision };
}

export const MAX_PROMPT_CHARS = 8000;
export const MAX_SOURCE_CHARS = 262144;

export function parseGenerate(value: unknown): GenerateRequest & { actorId: string } {
  if (!isRecord(value)) return bad("the body must be an object");
  onlyKeys(value, ["viewerId", "prompt", "surface", "poll"], "the body");
  if (value.poll !== undefined && typeof value.poll !== "boolean") return bad("poll must be true or false");
  if (typeof value.prompt !== "string" || value.prompt.length > MAX_PROMPT_CHARS) return bad(`prompt must be a string of at most ${MAX_PROMPT_CHARS} characters`);
  const out: GenerateRequest & { actorId: string } = { viewerId: String(value.viewerId), actorId: parseViewer(value.viewerId), prompt: value.prompt, ...(value.poll === true ? { poll: true } : {}) };
  if (value.surface !== undefined) {
    if (!isRecord(value.surface)) return bad("surface must be an object");
    onlyKeys(value.surface, ["identity", "currentSource"], "surface");
    const currentSource = value.surface.currentSource;
    if (currentSource !== undefined && (typeof currentSource !== "string" || currentSource.length > MAX_SOURCE_CHARS)) return bad(`surface.currentSource must be a string of at most ${MAX_SOURCE_CHARS} characters`);
    out.surface = { identity: parseIdentity(value.surface.identity), ...(currentSource === undefined ? {} : { currentSource }) };
  }
  return out;
}

export function parseChatSend(value: unknown): ChatSendRequest & { actorId: string } {
  if (!isRecord(value)) return bad("the body must be an object");
  onlyKeys(value, ["viewerId", "scopeId", "clientMessageId", "text", "delivery", "target"], "the body");
  if (!isId(value.scopeId)) return bad("scopeId must be a non-empty string");
  if (typeof value.clientMessageId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value.clientMessageId)) return bad("clientMessageId must be 8..64 letters, digits, _ or -");
  if (typeof value.text !== "string" || !value.text.trim() || value.text.length > MAX_PROMPT_CHARS) return bad(`text must be a non-blank string of at most ${MAX_PROMPT_CHARS} characters`);
  if (value.delivery !== undefined && value.delivery !== "stream" && value.delivery !== "oneshot") return bad('delivery must be "stream" or "oneshot"');
  let target: { messageId: string } | undefined;
  if (value.target !== undefined) {
    if (!isRecord(value.target)) return bad("target must be an object");
    onlyKeys(value.target, ["messageId"], "target");
    if (!isId(value.target.messageId)) return bad("target.messageId must be a non-empty string");
    target = { messageId: value.target.messageId };
  }
  return { viewerId: String(value.viewerId), actorId: parseViewer(value.viewerId), scopeId: value.scopeId, clientMessageId: value.clientMessageId, text: value.text, delivery: (value.delivery ?? "stream") as ChatDelivery, ...(target ? { target } : {}) };
}

/** The actions this host declares, each with the one shape its payload may have. */
export const DECLARED_ACTIONS: Record<string, (payload: JsonValue) => string | null> = {
  /** raft.reply(text). */
  reply: (payload) => {
    if (!isRecord(payload) || Object.keys(payload).length !== 1 || typeof payload.text !== "string") return "reply takes { text: string } and nothing else";
    return Array.from(payload.text).length > 4000 ? "reply text is over 4000 characters" : null;
  },
  /** No argument. */
  summarize: (payload) => (payload === null || (isRecord(payload) && Object.keys(payload).length === 0) ? null : "summarize takes no payload"),
};
