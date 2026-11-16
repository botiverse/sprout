/**
 * DOM event -> what the guest's handler gets: `{ $event: fields }`, a flat object of a
 * few plain values and nothing that is a node. Which fields depends on the event: only
 * the ones its argument schema lists (@genui/protocol events.ts: a click has pointer
 * fields, a change has value / checked, a key event has key / code). Nothing is cut
 * here: a text over the limit is sent as it is and the session refuses the whole
 * dispatch (INVALID_EVENT), so that the field can keep the text and say so.
 */
import { EVENT_ARGUMENTS, EVENT_FIELDS, EVENT_KIND_FIELDS } from "@genui/protocol";
import type { EventArgument, EventArgumentsKind, EventFields } from "@genui/protocol";

interface EventLike {
  type?: unknown;
  nativeEvent?: unknown;
  target?: unknown;
  currentTarget?: unknown;
}

const isEventLike = (value: unknown): value is EventLike =>
  value !== null && typeof value === "object" && "nativeEvent" in value && "target" in value && typeof (value as EventLike).type === "string";

/** The argument kind of an event by its name (a catalog's own `eventArgs` is the caller's to pass). */
export const kindOfEvent = (name: string): EventArgumentsKind => (Object.hasOwn(EVENT_ARGUMENTS, name) ? EVENT_ARGUMENTS[name]! : "generic");

/** The `$event` fields of a React (synthetic) event, for an event of this kind. */
export function eventFields(event: EventLike, kind: EventArgumentsKind = "pointer"): EventFields {
  const fields: EventFields = {};
  const native = (event.nativeEvent ?? {}) as Record<string, unknown>;
  const target = event.target as { value?: unknown; checked?: unknown } | null;
  for (const field of EVENT_KIND_FIELDS[kind]) {
    const value = field === "type" ? event.type : field === "value" || field === "checked" ? target?.[field] : native[field];
    if (typeof value === EVENT_FIELDS[field] && (typeof value !== "number" || Number.isFinite(value))) fields[field] = value as string | number | boolean;
  }
  return fields;
}

export function eventArgument(event: EventLike, kind: EventArgumentsKind = "pointer"): EventArgument {
  return { $event: eventFields(event, kind) };
}

/**
 * What a catalog component passed to an event prop -> handler arguments. Plain values
 * and `{ $event }` objects pass as they are (the session checks them against the
 * event's schema); a React event a component handed through (`onClick={props.onClick}`)
 * becomes the `$event` fields of that event's kind, so no DOM node or synthetic event
 * ever reaches the session.
 */
export function toHandlerArgs(args: readonly unknown[], kind: EventArgumentsKind = "pointer"): unknown[] {
  return args.map((arg) => (isEventLike(arg) ? eventArgument(arg, kind) : arg));
}

/** The React prop of an event name: "click" -> "onClick", "checkedChange" -> "onCheckedChange". */
export function handlerProp(name: string): string {
  return `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}
