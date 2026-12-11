/**
 * Event allowlist, origin tiering (privileged user gesture vs passive UI),
 * and synthetic event construction inside QuickJS.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import type { GuestPrimordials } from "./types.js";

const PRIVILEGED_EVENT_NAMES = [
  "click", "doubleClick", "submit", "change", "input",
  "keyDown", "keyUp", "keyPress",
  "select", "pointerDown", "pointerUp", "mouseDown", "mouseUp",
  // Real React UI library controlled callbacks (@botiverse/raft-ui, @pika-lab/react, Base UI, Radix):
  "valueChange", "checkedChange", "pressedChange", "openChange", "selectedChange",
  "tabChange", "activeChange", "sortChange", "pageChange", "filterChange",
  "dateChange", "colorChange", "rangeChange", "stepChange",
  "updateValue", "updateChecked", "updateOpen", "updateShow", "updateExpandedNames", "updatePage",
  "commit", "cancel", "confirm", "dismiss", "action", "close", "clear", "search", "copy", "remove", "reorder",
] as const;

const PASSIVE_EVENT_NAMES = [
  "focus", "blur", "mouseEnter", "mouseLeave", "mouseMove",
  "pointerEnter", "pointerLeave", "pointerMove", "pointerCancel",
  "scroll", "wheel",
] as const;

export interface GuestEventControl {
  onStopPropagation?: () => void;
  onPreventDefault?: () => void;
}

export interface GuestEventHelpers {
  isAllowedEventName: (name: string) => boolean;
  isPrivilegedEventName: (name: string) => boolean;
  eventName: (propKey: string) => string | null;
  makeEvent: (d: Record<string, any>, control?: GuestEventControl) => Record<string, any>;
}

export function createEventHelpers(p: GuestPrimordials): GuestEventHelpers {
  const privilegedEvents: Record<string, true> = p.createNullObj();
  for (let i = 0; i < PRIVILEGED_EVENT_NAMES.length; i++) {
    privilegedEvents[PRIVILEGED_EVENT_NAMES[i]!] = true;
  }

  const passiveEvents: Record<string, true> = p.createNullObj();
  for (let i = 0; i < PASSIVE_EVENT_NAMES.length; i++) {
    passiveEvents[PASSIVE_EVENT_NAMES[i]!] = true;
  }

  function isAllowedEventName(name: string): boolean {
    return p.hasOwn(privilegedEvents, name) || p.hasOwn(passiveEvents, name);
  }

  function isPrivilegedEventName(name: string): boolean {
    return p.hasOwn(privilegedEvents, name);
  }

  function eventName(k: string): string | null {
    if (k.length < 3) return null;
    const c = p.strCode(k, 2);
    if (p.strCode(k, 0) === 111 && p.strCode(k, 1) === 110 && c >= 65 && c <= 90) {
      return p.strLower(p.strSlice(k, 2, 3)) + p.strSlice(k, 3);
    }
    return null;
  }

  function makeEvent(d: Record<string, any>, control?: GuestEventControl): Record<string, any> {
    const value = p.hasOwn(d, "value") && typeof d.value === "string" ? d.value : undefined;
    const checked = p.hasOwn(d, "checked") && typeof d.checked === "boolean" ? d.checked : undefined;
    const rectLeft = p.hasOwn(d, "rectLeft") && typeof d.rectLeft === "number" && p.isFiniteNum(d.rectLeft) ? d.rectLeft : 0;
    const rectTop = p.hasOwn(d, "rectTop") && typeof d.rectTop === "number" && p.isFiniteNum(d.rectTop) ? d.rectTop : 0;
    const rectWidth = p.hasOwn(d, "rectWidth") && typeof d.rectWidth === "number" && p.isFiniteNum(d.rectWidth) ? d.rectWidth : 0;
    const rectHeight = p.hasOwn(d, "rectHeight") && typeof d.rectHeight === "number" && p.isFiniteNum(d.rectHeight) ? d.rectHeight : 0;
    const getBoundingClientRect = () => ({
      left: rectLeft,
      top: rectTop,
      width: rectWidth,
      height: rectHeight,
      right: rectLeft + rectWidth,
      bottom: rectTop + rectHeight,
      x: rectLeft,
      y: rectTop,
    });
    const target = { value, checked, getBoundingClientRect };
    const e: Record<string, any> = {
      $evt: true,
      target,
      currentTarget: target,
      value,
      checked,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault: () => {
        e.defaultPrevented = true;
        control?.onPreventDefault?.();
      },
      stopPropagation: () => {
        e.propagationStopped = true;
        control?.onStopPropagation?.();
      },
      isDefaultPrevented: () => e.defaultPrevented === true,
      isPropagationStopped: () => e.propagationStopped === true,
      toString: () => (value === undefined ? p.StringC(checked) : value),
    };
    const dks = p.ownKeys(d);
    for (let i = 0; i < dks.length; i++) {
      const k = dks[i]!;
      if (!p.hasOwn(e, k)) {
        const v = d[k];
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") e[k] = v;
      }
    }
    return e;
  }

  return {
    isAllowedEventName,
    isPrivilegedEventName,
    eventName,
    makeEvent,
  };
}
