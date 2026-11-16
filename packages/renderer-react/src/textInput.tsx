/**
 * The input-method rule for text fields (design section 7):
 *   - during a composition the native field owns the text and the selection: nothing
 *     the guest (or a remote state update) renders overwrites it, and no change event
 *     is sent for the half-composed text;
 *   - at compositionend the field's value is sent once, through the field's own event;
 *   - a field that is unmounted mid-composition sends nothing.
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
  onChange(event: ChangeEvent<E>): void;
  onCompositionStart(event: CompositionEvent<E>): void;
  onCompositionEnd(event: CompositionEvent<E>): void;
}

/**
 * `value`: the value the tree gives the field (undefined: uncontrolled).
 * `emit(event)`: send the field's change to the guest; called for every change outside
 * a composition and once when a composition ends.
 */
export function useTextInputGuard<E extends TextElement = HTMLInputElement>(value: string | undefined, emit: (event: ChangeEvent<E> | CompositionEvent<E>) => void): TextInputGuard<E> {
  const composing = useRef(false);
  // The native text while a composition is open; null otherwise.
  const [draft, setDraft] = useState<string | null>(null);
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
    emitRef.current(event);
  }, []);
  const onCompositionEnd = useCallback((event: CompositionEvent<E>) => {
    if (!composing.current) return;
    composing.current = false;
    sent.current = event.currentTarget.value;
    // From here on the guest's value is the field's again; the update below and the
    // tree the guest answers with are one commit (the dispatch flushes synchronously).
    setDraft(null);
    emitRef.current(event);
  }, []);
  return { value: draft ?? value, composing: draft !== null, onChange, onCompositionStart, onCompositionEnd };
}

export interface GuardedTextInputProps {
  tag: "input" | "textarea";
  /** The element's validated attributes (may hold `value`). */
  attributes: Record<string, unknown>;
  /** The guest's handlers for the field's text events, when the node has them. */
  onChange?: (event: ChangeEvent<TextElement> | CompositionEvent<TextElement>) => void;
  onInput?: (event: FormEvent<TextElement> | CompositionEvent<TextElement>) => void;
}

/** An <input> or <textarea> of the tree, under the input-method rule. */
export function GuardedTextInput({ tag, attributes, onChange, onInput }: GuardedTextInputProps): ReactNode {
  const controlled = typeof attributes.value === "string" || typeof attributes.value === "number" ? String(attributes.value) : undefined;
  const guard = useTextInputGuard<TextElement>(controlled, (event) => {
    onInput?.(event);
    onChange?.(event);
  });
  const props: Record<string, unknown> = { ...attributes, onChange: guard.onChange, onCompositionStart: guard.onCompositionStart, onCompositionEnd: guard.onCompositionEnd };
  if (guard.value !== undefined) props.value = guard.value;
  if (guard.composing) props["data-sprout-composing"] = "";
  return createElement(tag, props);
}
