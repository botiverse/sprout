/**
 * CJK IME Composition Guard, Focused-Draft Preservation, Caret Reporting & Conflict Mirror.
 *
 * Mirrors Web `@sprout-build/react`'s `textInput.tsx` guarantees inside the mobile Tier B shell:
 * - Suppresses `input` / `Enter` dispatches while CJK IME composition is active
 *   (`compositionstart` -> `compositionend`, `ev.isComposing`, or `keyCode === 229`).
 * - Preserves an actively focused text control's local draft when an incoming server patch
 *   arrives with the previous echoed value or during conflict resolution.
 * - Reports `focusCaret` bounding rects so native Android/iOS scroll containers keep the active
 *   text field above the soft keyboard (`WindowInsets.ime` / `keyboardWillChangeFrame`).
 * - Mirrors host-owned conflict descriptions into `sr-only` `aria-describedby` spans so
 *   VoiceOver / TalkBack announce field conflicts across the WebView seam.
 */
import type { ConflictFieldSummary, MobileRect } from "./protocol.js";

export interface InputGuardState {
  composing: boolean;
  hasLocalDraft: boolean;
  lastSentValue: string | undefined;
}

export class MobileInputGuard {
  private readonly states = new WeakMap<HTMLElement, InputGuardState>();
  private readonly conflictNodes = new Map<string, HTMLSpanElement>();
  private readonly conflictRoot: HTMLDivElement;

  constructor(private readonly doc: Document, hostRoot: HTMLElement) {
    this.conflictRoot = doc.createElement("div");
    this.conflictRoot.className = "sp-sr-only";
    this.conflictRoot.setAttribute("data-sprout-conflict-mirror", "");
    hostRoot.parentElement?.appendChild(this.conflictRoot);
  }

  private ensure(el: HTMLElement): InputGuardState {
    let st = this.states.get(el);
    if (!st) {
      st = { composing: false, hasLocalDraft: false, lastSentValue: undefined };
      this.states.set(el, st);
    }
    return st;
  }

  onCompositionStart(el: HTMLElement): void {
    this.ensure(el).composing = true;
  }

  onCompositionEnd(el: HTMLElement): boolean {
    const st = this.ensure(el);
    const was = st.composing;
    st.composing = false;
    return was;
  }

  isComposing(el: HTMLElement, ev?: Event): boolean {
    const st = this.states.get(el);
    if (st?.composing) return true;
    if (ev && "isComposing" in ev && (ev as InputEvent | KeyboardEvent).isComposing) return true;
    if (ev && "keyCode" in ev && (ev as KeyboardEvent).keyCode === 229) return true;
    return false;
  }

  markUserInput(el: HTMLElement, value: string): void {
    const st = this.ensure(el);
    st.hasLocalDraft = true;
    st.lastSentValue = value;
  }

  onBlur(el: HTMLElement): void {
    const st = this.states.get(el);
    if (st) {
      st.composing = false;
      st.hasLocalDraft = false;
    }
  }

  /**
   * Synchronizes a controlled text input value from a VNode patch without clobbering
   * active IME composition or an actively edited local draft, while preserving caret range.
   */
  syncControlledValue(el: HTMLInputElement | HTMLTextAreaElement, nextValue: string): void {
    const st = this.states.get(el);
    const isFocused = this.doc.activeElement === el;
    if (st?.composing) return;
    if (isFocused && st?.hasLocalDraft) {
      if (st.lastSentValue === nextValue) {
        st.lastSentValue = undefined;
      }
      if (el.value !== nextValue && st.lastSentValue !== undefined) {
        // Still waiting on in-flight keystroke echo; do not overwrite user's newer draft.
        return;
      }
    }
    if (el.value === nextValue) return;
    const selStart = isFocused ? el.selectionStart : null;
    const selEnd = isFocused ? el.selectionEnd : null;
    el.value = nextValue;
    if (isFocused && selStart !== null && selEnd !== null) {
      try {
        const clampedStart = Math.min(selStart, nextValue.length);
        const clampedEnd = Math.min(selEnd, nextValue.length);
        el.setSelectionRange(clampedStart, clampedEnd);
      } catch {
        // Input types like email/number may disallow selectionStart/End.
      }
    }
  }

  measureCaretRect(el: HTMLElement): MobileRect {
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  updateConflicts(
    lookupNode: (nodeId: string) => Element | undefined,
    conflicts: readonly ConflictFieldSummary[],
  ): void {
    const activeIds = new Set<string>();
    for (const conflict of conflicts) {
      activeIds.add(conflict.nodeId);
      let span = this.conflictNodes.get(conflict.nodeId);
      const descId = `sprout-conflict-desc-${conflict.nodeId}`;
      if (!span) {
        span = this.doc.createElement("span");
        span.id = descId;
        this.conflictNodes.set(conflict.nodeId, span);
        this.conflictRoot.appendChild(span);
      }
      span.textContent = conflict.message;
      const target = lookupNode(conflict.nodeId);
      if (target) {
        target.setAttribute("aria-invalid", "true");
        target.setAttribute("aria-describedby", descId);
      }
    }
    for (const [nodeId, span] of this.conflictNodes.entries()) {
      if (!activeIds.has(nodeId)) {
        const target = lookupNode(nodeId);
        if (target) {
          target.removeAttribute("aria-invalid");
          if (target.getAttribute("aria-describedby") === span.id) {
            target.removeAttribute("aria-describedby");
          }
        }
        span.remove();
        this.conflictNodes.delete(nodeId);
      }
    }
  }

  clear(): void {
    for (const span of this.conflictNodes.values()) {
      span.remove();
    }
    this.conflictNodes.clear();
  }
}
