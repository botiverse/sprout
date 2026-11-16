/**
 * Host -> guest: what may cross as the arguments of a handler call (@genui/protocol,
 * events.ts). One check per event, all or nothing: arguments that do not fit the
 * event's schema refuse the whole call. Nothing is cut, dropped, moved up or partly kept
 * (the prototype's plainArgument cut strings at 4000 characters and left unknown
 * arguments out; SPEC section 15, item 10 forbids both).
 */
import { EVENT_ARGUMENTS, EVENT_FIELDS, EVENT_KIND_FIELDS, MAX_EVENT_NAME_CHARS, MAX_EVENT_STRING_CHARS, PORTABLE_PRIMITIVES } from "@genui/protocol";
import type { Catalog, EventArgumentsKind, EventFieldName, HandlerArgument, NodeKind } from "@genui/protocol";
import { codePoints } from "./text";

/** The kind of the arguments of event `name` on a node of kind `g` and type `t`. */
export function eventArgumentsKind(catalog: Catalog, g: NodeKind, t: string, name: string): EventArgumentsKind {
  const spec = g === "c" ? (Object.hasOwn(catalog.components, t) ? catalog.components[t] : undefined) : g === "p" ? (Object.hasOwn(PORTABLE_PRIMITIVES, t) ? PORTABLE_PRIMITIVES[t] : undefined) : undefined;
  const own = spec?.eventArgs && Object.hasOwn(spec.eventArgs, name) ? spec.eventArgs[name] : undefined;
  return own ?? (Object.hasOwn(EVENT_ARGUMENTS, name) ? EVENT_ARGUMENTS[name]! : "generic");
}

/**
 * The most code points the text of an "input" / "string" event of this node may carry:
 * the smallest limit of the component's controlled string props (ComponentSpec.
 * controlledProps), else the protocol's MAX_EVENT_STRING_CHARS. Generated from the prop
 * schema, so that what a field may send is exactly what the same field may be given.
 */
export function eventTextLimit(catalog: Catalog, g: NodeKind, t: string): number {
  const spec = g === "c" && Object.hasOwn(catalog.components, t) ? catalog.components[t] : undefined;
  let limit: number | null = null;
  for (const prop of spec?.controlledProps ?? []) {
    const schema = Object.hasOwn(spec!.props, prop) ? spec!.props[prop] : undefined;
    if (schema?.kind === "string" && (limit === null || schema.max < limit)) limit = schema.max;
  }
  return limit ?? MAX_EVENT_STRING_CHARS;
}

const long = (text: string, max: number): boolean => text.length > max && codePoints(text) > max;

export type CheckedArguments = { ok: true; args: HandlerArgument[] } | { ok: false; reason: string };

/** The arguments as they may cross (a fresh copy), or why the call is refused. */
export function checkHandlerArguments(kind: EventArgumentsKind, args: unknown, textLimit: number = MAX_EVENT_STRING_CHARS): CheckedArguments {
  const no = (reason: string): CheckedArguments => ({ ok: false, reason });
  if (!Array.isArray(args)) return no("the arguments are not an array");
  if (kind === "boolean") return args.length === 1 && typeof args[0] === "boolean" ? { ok: true, args: [args[0]] } : no("this event takes exactly one boolean");
  if (kind === "string") {
    if (args.length !== 1 || typeof args[0] !== "string") return no("this event takes exactly one string");
    return long(args[0], textLimit) ? no(`the text is longer than ${textLimit} characters`) : { ok: true, args: [args[0]] };
  }
  if (args.length === 0) return { ok: true, args: [] };
  if (args.length !== 1) return no("this event takes at most one argument");
  const argument = args[0] as { $event?: unknown } | null;
  if (argument === null || typeof argument !== "object" || Array.isArray(argument) || Object.keys(argument).length !== 1 || !Object.hasOwn(argument, "$event")) return no("the argument is not { $event }");
  const event = argument.$event;
  if (event === null || typeof event !== "object" || Array.isArray(event)) return no("$event is not an object");
  const allowed = EVENT_KIND_FIELDS[kind];
  const fields: Partial<Record<EventFieldName, string | number | boolean>> = {};
  for (const name of Object.keys(event)) {
    if (!(allowed as readonly string[]).includes(name)) return no(`"${name.slice(0, 40)}" is not a field of this event`);
    const field = name as EventFieldName;
    const value = (event as Record<string, unknown>)[name];
    if (typeof value !== EVENT_FIELDS[field] || (typeof value === "number" && !Number.isFinite(value))) return no(`the field ${name} is not a ${EVENT_FIELDS[field]}`);
    if (typeof value === "string") {
      const max = field === "value" ? textLimit : MAX_EVENT_NAME_CHARS;
      if (long(value, max)) return no(field === "value" ? `the text is longer than ${max} characters` : `the field ${name} is longer than ${max} characters`);
    }
    fields[field] = value as string | number | boolean;
  }
  return { ok: true, args: [{ $event: fields }] };
}
