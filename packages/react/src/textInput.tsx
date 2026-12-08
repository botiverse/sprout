/**
 * The input-method & pre-activation draft rule for text fields:
 * - Uncontrolled fields (`value === undefined`) ALWAYS stay uncontrolled (`undefined`).
 * - During IME composition, the native field owns text & selection; `onKeyDown` suppresses
 *   Enter while `composing || isComposing || keyCode === 229` so CJK candidate confirmation
 *   never prematurely submits forms.
 * - When `emit` returns `false` (refused) or `"queued"` (Path A async WASM hydration),
 *   the field preserves the user's live text instead of wiping it back to `""`.
 * - External prop transitions (`value !== prevProp`) reset stale `unsent` drafts and clear
 *   `sent.current` so later identical pastes are never swallowed.
 * - Controlled value updates while focused preserve caret selection proportionally.
 */
import { createElement, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ChangeEvent, CompositionEvent, FormEvent, KeyboardEvent, ReactNode } from "react";

export const isIme = (ev: { nativeEvent: unknown; keyCode?: number }): boolean =>
  Boolean((ev.nativeEvent as { isComposing?: boolean } | null)?.isComposing) || ev.keyCode === 229;
type TextElement = HTMLInputElement | HTMLTextAreaElement;
const useIsoLayoutEffect = typeof document > "u" ? () => {} : useLayoutEffect;

export interface TextInputGuard<E extends TextElement> {
  /** Controlled value (`undefined` stays `undefined` for uncontrolled fields). */
  value: string | undefined;
  /** True while an IME composition session is active. */
  composing: boolean;
  /** True when the last change was refused (`emit` returned `false`). */
  unsent: boolean;
  onChange(event: ChangeEvent<E>): void;
  onCompositionStart(event: CompositionEvent<E>): void;
  onCompositionEnd(event: CompositionEvent<E>): void;
}

export function useTextInputGuard<E extends TextElement = HTMLInputElement>(
  value: string | undefined,
  emit: (event: ChangeEvent<E> | CompositionEvent<E>) => boolean | "queued" | void,
): TextInputGuard<E> {
  // mode: 0 = synced, 1 = composing, 2 = unsent, 3 = queued
  const r = useRef<{ c: boolean; s: string | null; p: string | undefined; e: typeof emit }>({
    c: false,
    s: null,
    p: value,
    e: emit,
  });
  r.current.e = emit;
  const [st, setSt] = useState<[string | null, number]>([null, 0]);

  if (r.current.p !== value) {
    r.current.p = value;
    r.current.s = null;
    if (!r.current.c && st[0] !== null) setSt([null, 0]);
  }

  const send = (ev: ChangeEvent<E> | CompositionEvent<E>, t: string): void => {
    const res = r.current.e(ev);
    setSt(res === false ? [t, 2] : res === "queued" ? [t, 3] : [null, 0]);
  };

  const onCompositionStart = useCallback((ev: CompositionEvent<E>) => {
    r.current.c = true;
    r.current.s = null;
    setSt([ev.currentTarget.value, 1]);
  }, []);

  const onChange = useCallback((ev: ChangeEvent<E>) => {
    const t = ev.currentTarget.value;
    if (r.current.c || isIme(ev)) return setSt([t, 1]);
    if (r.current.s === t) return void (r.current.s = null);
    r.current.s = null;
    send(ev, t);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- send only reads ref and setSt.
  }, []);

  const onCompositionEnd = useCallback((ev: CompositionEvent<E>) => {
    if (!r.current.c) return;
    r.current.c = false;
    const v = ev.currentTarget.value;
    r.current.s = v;
    queueMicrotask(() => {
      if (r.current.s === v) r.current.s = null;
    });
    send(ev, v);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- As above.
  }, []);

  return {
    value: value === undefined ? undefined : (st[0] ?? value),
    composing: st[1] === 1,
    unsent: st[1] === 2,
    onChange,
    onCompositionStart,
    onCompositionEnd,
  };
}

export interface GuardedTextInputProps {
  tag: "input" | "textarea";
  attributes: Record<string, unknown>;
  onChange?: (event: ChangeEvent<TextElement> | CompositionEvent<TextElement>) => boolean | "queued" | void;
  onInput?: (event: FormEvent<TextElement> | CompositionEvent<TextElement>) => boolean | "queued" | void;
}

/** An `<input>` or `<textarea>` of the tree, under IME, pre-activation draft, and caret rules. */
export function GuardedTextInput({ tag, attributes, onChange, onInput }: GuardedTextInputProps): ReactNode {
  const ref = useRef<{ e: TextElement | null; s: [number, number, number] | null; c: boolean }>({
    e: null,
    s: null,
    c: false,
  });
  const ctrl = typeof attributes.value === "string" || typeof attributes.value === "number" ? String(attributes.value) : undefined;

  const g = useTextInputGuard<TextElement>(ctrl, (ev) => {
    const t = ev.currentTarget;
    if (ctrl !== undefined && t.selectionStart != null && t.selectionEnd != null) {
      ref.current.s = [t.selectionStart, t.selectionEnd, t.value.length];
    }
    const a = onInput?.(ev);
    const b = onChange?.(ev);
    return a === false || b === false ? false : a === "queued" || b === "queued" ? "queued" : true;
  });

  useIsoLayoutEffect(() => {
    const { e: el, s } = ref.current;
    if (!el || !s || g.composing || document.activeElement !== el) return;
    ref.current.s = null;
    const l = el.value.length;
    const d = l - s[2];
    const c = (n: number) => Math.max(0, Math.min(l, n + d));
    try {
      el.setSelectionRange?.(c(s[0]), c(s[1]));
    } catch {
      // Ignore non-selectable input types.
    }
  }, [g.value, g.composing]);

  const kd = attributes.onKeyDown as ((e: KeyboardEvent<TextElement>) => unknown) | undefined;
  const props: Record<string, unknown> = {
    ...attributes,
    ref: (el: TextElement | null) => {
      ref.current.e = el;
    },
    onChange: g.onChange,
    onCompositionStart: (ev: CompositionEvent<TextElement>) => {
      ref.current.c = true;
      g.onCompositionStart(ev);
    },
    onCompositionEnd: (ev: CompositionEvent<TextElement>) => {
      ref.current.c = false;
      g.onCompositionEnd(ev);
    },
  };
  if (kd) props.onKeyDown = (ev: KeyboardEvent<TextElement>) => (ev.key === "Enter" && (ref.current.c || isIme(ev)) ? undefined : kd(ev));
  if (g.value !== undefined) props.value = g.value;
  if (g.composing) props["data-sprout-composing"] = "";
  if (g.unsent) props["data-sprout-unsent"] = "";
  return createElement(tag, props);
}
