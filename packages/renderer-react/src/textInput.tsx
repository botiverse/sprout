/**
 * The input-method rule for text fields (design section 7):
 *   - during a composition the native field owns the text and the selection: nothing
 *     the guest (or a remote state update) renders overwrites it, and no change event
 *     is sent for the half-composed text;
 *   - at compositionend the field's value is sent once, through the field's own event;
 *   - a field that is unmounted mid-composition sends nothing;
 *   - a change the session refused (INVALID_EVENT: the text is over the limit) is not
 *     thrown away and not cut: the field keeps the text as an unsent draft (`unsent`)
 *     until a later change is delivered. Nothing limits typing or an input method.
 *
 * useTextInputGuard is the rule as a hook, for any text field: the renderer's own
 * web-open <input> / <textarea> use it (GuardedTextInput), and a catalog's text
 * component uses it the same way.
 */
import { createElement, useCallback, useRef, useState } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, ReactNode } from "react";

type TextElement = HTMLInputElement | HTMLTextAreaElement;

export interface TextInputGuard<E extends TextElement> {
  /** What to give the field as `value`: the guest's value, or the native text while a
   *  composition is open. `undefined` (an uncontrolled field) stays undefined. */
  value: string | undefined;
  /** Whether a composition is open (for a host that wants to show it). */
  composing: boolean;
  /** The field holds text the guest did not get (its last change was refused). */
  unsent: boolean;
  onChange(event: ChangeEvent<E>): void;
  onCompositionStart(event: CompositionEvent<E>): void;
  onCompositionEnd(event: CompositionEvent<E>): void;
}

/**
 * `value`: the value the tree gives the field (undefined: uncontrolled).
 * `emit(event)`: send the field's change to the guest; called for every change outside
 * a composition and once when a composition ends. It returns false when the change was
 * not delivered (what a renderer's event prop returns): the field then keeps the text.
 */
export function useTextInputGuard<E extends TextElement = HTMLInputElement>(value: string | undefined, emit: (event: ChangeEvent<E> | CompositionEvent<E>) => boolean | void): TextInputGuard<E> {
  const composing = useRef(false);
  // The native text while a composition is open, or while the last change was refused; null otherwise.
  const [draft, setDraft] = useState<string | null>(null);
  const [unsent, setUnsent] = useState(false);
  /** Send, and keep the text in the field when it was refused. */
  const send = (event: ChangeEvent<E> | CompositionEvent<E>, text: string): void => {
    const refused = emitRef.current(event) === false;
    setUnsent(refused);
    setDraft(refused ? text : null);
  };
  // The value sent at compositionend: some browsers fire one more input event with it.
  const sent = useRef<string | null>(null);
  const emitRef = useRef(emit);
  emitRef.current = emit;

  const onCompositionStart = useCallback((event: CompositionEvent<E>) => {
    composing.current = true;
    sent.current = null;
    setDraft(event.currentTarget.value);
  }, []);
  const onChange = useCallback((event: ChangeEvent<E>) => {
    const text = event.currentTarget.value;
    if (composing.current || (event.nativeEvent as { isComposing?: boolean }).isComposing === true) {
      // The field keeps what the input method wrote; the guest is not told yet.
      setDraft(text);
      return;
    }
    if (sent.current !== null && sent.current === text) {
      sent.current = null;
      return;
    }
    sent.current = null;
    send(event, text);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- send only reads refs and setters.
  }, []);
  const onCompositionEnd = useCallback((event: CompositionEvent<E>) => {
    if (!composing.current) return;
    composing.current = false;
    sent.current = event.currentTarget.value;
    // From here on the guest's value is the field's again; the update below and the
    // tree the guest answers with are one commit (the dispatch flushes synchronously).
    setDraft(null);
    send(event, event.currentTarget.value);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- As above.
  }, []);
  return { value: draft ?? value, composing: draft !== null && !unsent, unsent, onChange, onCompositionStart, onCompositionEnd };
}

export interface GuardedTextInputProps {
  tag: "input" | "textarea";
  /** The element's validated attributes (may hold `value`). */
  attributes: Record<string, unknown>;
  /** The guest's handlers for the field's text events, when the node has them. */
  onChange?: (event: ChangeEvent<TextElement> | CompositionEvent<TextElement>) => boolean | void;
  onInput?: (event: FormEvent<TextElement> | CompositionEvent<TextElement>) => boolean | void;
}

/** An <input> or <textarea> of the tree, under the input-method rule. */
export function GuardedTextInput({ tag, attributes, onChange, onInput }: GuardedTextInputProps): ReactNode {
  const controlled = typeof attributes.value === "string" || typeof attributes.value === "number" ? String(attributes.value) : undefined;
  const guard = useTextInputGuard<TextElement>(controlled, (event) => {
    const input = onInput?.(event);
    const change = onChange?.(event);
    return input !== false && change !== false;
  });
  const props: Record<string, unknown> = { ...attributes, onChange: guard.onChange, onCompositionStart: guard.onCompositionStart, onCompositionEnd: guard.onCompositionEnd };
  if (guard.value !== undefined) props.value = guard.value;
  if (guard.composing) props["data-sprout-composing"] = "";
  if (guard.unsent) {
    props["data-sprout-unsent"] = "";
    props["aria-invalid"] = true;
  }
  return createElement(tag, props);
}
