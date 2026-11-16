/**
 * DOM event -> what the guest's handler gets: `{ $event: fields }`, a flat object of a
 * few plain values and nothing that is a node. The field list is the protocol's
 * (EVENT_FIELDS: the prototype's `eventArgument`), strings cut at MAX_EVENT_STRING_CHARS.
 * The session bounds the arguments again (boundHandlerArguments) before they cross.
 */
import { EVENT_FIELDS, MAX_EVENT_STRING_CHARS } from "@genui/protocol";
import type { EventArgument, EventFields } from "@genui/protocol";

interface EventLike {
  type?: unknown;
  nativeEvent?: unknown;
  target?: unknown;
  currentTarget?: unknown;
}

const isEventLike = (value: unknown): value is EventLike =>
  value !== null && typeof value === "object" && "nativeEvent" in value && "target" in value && typeof (value as EventLike).type === "string";

/** The bounded `$event` payload of a React (synthetic) event. */
export function eventFields(event: EventLike): EventFields {
  const fields: EventFields = {};
  const native = (event.nativeEvent ?? {}) as Record<string, unknown>;
  for (const field of Object.keys(EVENT_FIELDS) as (keyof typeof EVENT_FIELDS)[]) {
    if (field === "value" || field === "checked") continue;
    const value = field === "type" ? event.type : native[field];
    if (typeof value === EVENT_FIELDS[field] && (typeof value !== "number" || Number.isFinite(value))) {
      fields[field] = typeof value === "string" ? value.slice(0, MAX_EVENT_STRING_CHARS) : (value as number | boolean);
    }
  }
  const target = event.target as { value?: unknown; checked?: unknown } | null;
  if (typeof target?.value === "string") fields.value = target.value.slice(0, MAX_EVENT_STRING_CHARS);
  if (typeof target?.checked === "boolean") fields.checked = target.checked;
  return fields;
}

export function eventArgument(event: EventLike): EventArgument {
  return { $event: eventFields(event) };
}

/**
 * What a catalog component passed to an event prop -> handler arguments. Plain values
 * and `{ $event }` objects pass as they are (the session bounds them); a React event a
 * component handed through (`onClick={props.onClick}`) becomes its `$event` fields, so
 * no DOM node or synthetic event ever reaches the session.
 */
export function toHandlerArgs(args: readonly unknown[]): unknown[] {
  return args.map((arg) => (isEventLike(arg) ? eventArgument(arg) : arg));
}

/** The React prop of an event name: "click" -> "onClick", "checkedChange" -> "onCheckedChange". */
export function handlerProp(name: string): string {
  return `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}
