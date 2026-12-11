/**
 * Native Overlay & HostSecretInput Bridge Interceptor.
 *
 * Intercepts controls that must escape WebView bounds or remain zero-plaintext:
 * - `<select>` / `Select` -> native bottom sheet / iOS Menu
 * - `<input type="date|time|datetime-local">` -> native OS date/time picker
 * - `Popover` / `Tooltip` -> host-owned native overlay with unforgeable attribution footer
 * - `HostSecretInput` -> host-owned `FLAG_SECURE` / `LAContext` P-256 JWE sheet
 */
import type { VNode } from "@sprout-build/protocol";
import type { MobileRect, SelectOverlayOption, ShellOverlayRequest } from "./protocol.js";

export interface PendingOverlayMeta {
  readonly nodeId: string;
  readonly kind: ShellOverlayRequest["kind"];
  readonly element?: HTMLElement;
}

export interface SecretTriggerMeta {
  readonly nodeId: string;
  readonly fieldName: string;
  readonly label?: string;
  readonly keyId?: string;
}

export interface PopoverTriggerMeta {
  readonly nodeId: string;
  readonly title?: string;
  readonly description?: string;
  readonly contentVNodes?: readonly VNode[];
  readonly side?: string;
  readonly align?: string;
}

export function rectOfElement(el: Element): MobileRect {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

export function extractSelectOverlay(selectEl: HTMLSelectElement, nodeId: string): ShellOverlayRequest {
  const options: SelectOverlayOption[] = Array.from(selectEl.options).map((opt) => ({
    value: opt.value,
    label: opt.textContent ?? opt.value,
    ...(opt.disabled ? { disabled: true } : {}),
  }));
  const selected = Array.from(selectEl.selectedOptions).map((opt) => opt.value);
  return {
    kind: "select",
    nodeId,
    multiple: selectEl.multiple,
    options,
    selected,
    anchorRect: rectOfElement(selectEl),
  };
}

export function extractDateOverlay(inputEl: HTMLInputElement, nodeId: string): ShellOverlayRequest {
  const rawType = inputEl.type;
  const inputType: "date" | "time" | "datetime-local" =
    rawType === "time" || rawType === "datetime-local" ? rawType : "date";
  return {
    kind: "datePicker",
    nodeId,
    inputType,
    value: inputEl.value,
    ...(inputEl.min ? { min: inputEl.min } : {}),
    ...(inputEl.max ? { max: inputEl.max } : {}),
    anchorRect: rectOfElement(inputEl),
  };
}

export function extractPopoverOverlay(el: Element, meta: PopoverTriggerMeta): ShellOverlayRequest {
  return {
    kind: "popover",
    nodeId: meta.nodeId,
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.contentVNodes ? { contentVNodes: meta.contentVNodes } : {}),
    ...(meta.side ? { side: meta.side } : {}),
    ...(meta.align ? { align: meta.align } : {}),
    anchorRect: rectOfElement(el),
  };
}

export function extractTooltipOverlay(el: Element, nodeId: string, text: string): ShellOverlayRequest {
  return {
    kind: "tooltip",
    nodeId,
    text,
    anchorRect: rectOfElement(el),
  };
}
