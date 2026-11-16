/**
 * Host -> guest: what may cross as the arguments of a handler call (protocol, events.ts).
 * Ported from the prototype's GenUI.tsx (plainArgument).
 */
import { MAX_EVENT_FIELDS, MAX_EVENT_STRING_CHARS } from "@genui/protocol";
import type { HandlerArgument } from "@genui/protocol";

function plainArgument(a: unknown): HandlerArgument[] {
  if (a === null || typeof a === "string" || typeof a === "number" || typeof a === "boolean") return [a];
  const event = a && typeof a === "object" ? (a as { $event?: Record<string, unknown> }).$event : undefined;
  if (!event || typeof event !== "object") return [];
  const fields: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(event).slice(0, MAX_EVENT_FIELDS)) {
    if (typeof value === "string") fields[name] = value.slice(0, MAX_EVENT_STRING_CHARS);
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) fields[name] = value;
  }
  return [{ $event: fields }];
}

/** The arguments a host may hand to the guest: plain values, and `{ $event }` with bounded
 *  plain fields. An argument of any other shape is left out. */
export function boundHandlerArguments(args: readonly unknown[]): HandlerArgument[] {
  return args.flatMap(plainArgument);
}
