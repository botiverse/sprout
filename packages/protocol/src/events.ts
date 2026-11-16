/**
 * Host -> guest: the arguments of a handler call. A JSON array; each entry is null, a
 * string, a number, a boolean, or `{ $event: fields }` for an input / pointer / key event.
 * Nothing else passes (an entry of another shape is left out).
 *
 * `fields` is a flat object of at most MAX_EVENT_FIELDS string / finite number / boolean
 * values, strings cut at MAX_EVENT_STRING_CHARS. The guest reads `value` (string) and
 * `checked` (boolean) into `event.target` and copies every other plain field onto the
 * event object. EVENT_FIELDS are the names the prototype's web host sends.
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

export type EventFields = Record<string, string | number | boolean>;
export interface EventArgument {
  $event: EventFields;
}
export type HandlerArgument = null | string | number | boolean | EventArgument;
