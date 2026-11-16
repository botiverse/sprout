/**
 * Host -> guest: the arguments of a handler call. Always a JSON ARRAY (there is no
 * second spelling); an event-like value is `{ $event: fields }`.
 *
 * Every event has ONE argument schema (SPEC section 15, item 10), named by a kind:
 *
 *   "boolean"   exactly one boolean                               (checkedChange)
 *   "string"    exactly one string of at most MAX_EVENT_STRING_CHARS code points (valueChange)
 *   "input"     nothing, or one { $event } with value / checked / type          (change, input)
 *   "pointer"   nothing, or one { $event } with the pointer fields             (click ...)
 *   "wheel"     the pointer fields and deltaX / deltaY
 *   "key"       nothing, or one { $event } with key / code and the modifiers
 *   "generic"   nothing, or one { $event } with type only         (every other event)
 *
 * An event's kind is the component's own (`ComponentSpec.eventArgs[name]`), else
 * EVENT_ARGUMENTS[name], else "generic". Arguments that do not fit (another count, another
 * type, a field that is not listed, a number that is not finite, a text over its limit)
 * are refused AS A WHOLE with INVALID_EVENT and the guest is not called: nothing is
 * dropped, moved up, cut or partly kept. Coordinates and keys are input data, not a proof
 * of a gesture or an identity.
 *
 * The guest reads `value` (string) and `checked` (boolean) into `event.target` and copies
 * every other field onto the event object.
 */
export const EVENT_FIELDS = {
  value: "string",
  checked: "boolean",
  type: "string",
  key: "string",
  code: "string",
  clientX: "number",
  clientY: "number",
  offsetX: "number",
  offsetY: "number",
  deltaX: "number",
  deltaY: "number",
  button: "number",
  shiftKey: "boolean",
  ctrlKey: "boolean",
  altKey: "boolean",
  metaKey: "boolean",
} as const;

export type EventFieldName = keyof typeof EVENT_FIELDS;
export const EVENT_ARGUMENT_KINDS = ["boolean", "string", "input", "pointer", "wheel", "key", "generic"] as const;
export type EventArgumentsKind = (typeof EVENT_ARGUMENT_KINDS)[number];

const MODIFIERS = ["shiftKey", "ctrlKey", "altKey", "metaKey"] as const;
const POINTER = ["type", "clientX", "clientY", "offsetX", "offsetY", "button", ...MODIFIERS] as const;
/** The fields a `$event` of each kind may carry ("boolean" and "string" take no $event). */
export const EVENT_KIND_FIELDS: Record<EventArgumentsKind, readonly EventFieldName[]> = {
  boolean: [],
  string: [],
  input: ["type", "value", "checked"],
  pointer: POINTER,
  wheel: [...POINTER, "deltaX", "deltaY"],
  key: ["type", "key", "code", ...MODIFIERS],
  generic: ["type"],
};

const each = (kind: EventArgumentsKind, ...names: string[]): Record<string, EventArgumentsKind> => Object.fromEntries(names.map((name) => [name, kind]));
/** Event name -> kind, for the names this protocol knows. Any other name is "generic". */
export const EVENT_ARGUMENTS: Record<string, EventArgumentsKind> = {
  checkedChange: "boolean",
  valueChange: "string",
  ...each("input", "change", "input"),
  ...each("pointer", "click", "doubleClick", "contextMenu", "mouseDown", "mouseUp", "mouseEnter", "mouseLeave", "mouseMove", "mouseOver", "mouseOut", "pointerDown", "pointerUp", "pointerMove", "pointerEnter", "pointerLeave", "pointerOver", "pointerOut", "pointerCancel", "dragStart", "drag", "dragEnd", "dragEnter", "dragLeave", "dragOver", "drop"),
  wheel: "wheel",
  ...each("key", "keyDown", "keyUp", "keyPress"),
};

export type EventFields = Partial<Record<EventFieldName, string | number | boolean>>;
export interface EventArgument {
  $event: EventFields;
}
export type HandlerArgument = null | string | number | boolean | EventArgument;
