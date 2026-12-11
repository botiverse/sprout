/**
 * Mobile Tier B Restricted WebView Shell Controller.
 *
 * Bridges Android `WebViewCompat.addWebMessageListener("__sproutBridge")` and
 * iOS `WKScriptMessageHandlerWithReply` (`WKContentWorld.defaultClientWorld`)
 * to the zero-`innerHTML` keyed DOM morpher, IME guard, DPR resize reporter,
 * and native overlay/HostSecretInput interceptors.
 */
import { MobileInputGuard } from "./inputGuard.js";
import { MobileDomMorpher } from "./morph.js";
import {
  extractDateOverlay,
  extractPopoverOverlay,
  extractSelectOverlay,
  extractTooltipOverlay,
  rectOfElement,
} from "./overlay.js";
import type { PendingOverlayMeta } from "./overlay.js";
import { MOBILE_SHELL_VERSION } from "./protocol.js";
import type {
  HostToShellMessage,
  ShellFramePayload,
  ShellToHostMessage,
} from "./protocol.js";
import { MobileResizeReporter } from "./resize.js";
import { applyThemeTokens, createShellStyleManager } from "./style.js";

export interface ShellHostTransport {
  send(message: ShellToHostMessage): void;
}

export interface MountSproutShellOptions {
  readonly nonce?: string;
  /**
   * Enforces `ev.isTrusted === true` for all dispatched UI events (default: `true`).
   * Only disable in unit tests running under synthetic jsdom events.
   */
  readonly requireTrustedEvents?: boolean;
}

export interface SproutShellController {
  readonly mountEpoch: number;
  receive(message: HostToShellMessage): void;
  measureNow(force?: boolean): void;
  destroy(): void;
}

export function createBrowserHostTransport(): ShellHostTransport {
  const g = globalThis as unknown as {
    __sproutBridge?: { postMessage(msg: string): void };
    webkit?: { messageHandlers?: { __sproutBridge?: { postMessage(msg: unknown): void } } };
  };
  return {
    send(message: ShellToHostMessage) {
      if (g.__sproutBridge && typeof g.__sproutBridge.postMessage === "function") {
        g.__sproutBridge.postMessage(JSON.stringify(message));
        return;
      }
      if (g.webkit?.messageHandlers?.__sproutBridge) {
        g.webkit.messageHandlers.__sproutBridge.postMessage(message);
      }
    },
  };
}

export function mountSproutShell(
  root: HTMLElement,
  transport: ShellHostTransport,
  options: MountSproutShellOptions = {},
): SproutShellController {
  const doc = root.ownerDocument;
  const requireTrusted = options.requireTrustedEvents !== false;
  const styleManager = createShellStyleManager(doc, options.nonce);
  const inputGuard = new MobileInputGuard(doc, root);
  const morpher = new MobileDomMorpher(doc, inputGuard);

  let currentEpoch = 0;
  let readOnly = false;
  let currentFrame: ShellFramePayload | null = null;
  let overlaySeq = 0;
  const pendingOverlays = new Map<string, PendingOverlayMeta>();

  const resizeReporter = new MobileResizeReporter(root, (report) => {
    if (currentEpoch <= 0) return;
    transport.send({
      type: "resize",
      mountEpoch: currentEpoch,
      heightCssPx: report.heightCssPx,
      overflowedMaxHeight: report.overflowedMaxHeight,
      scrollableRects: report.scrollableRects,
    });
  });
  resizeReporter.start();

  const findTrackedElement = (start: EventTarget | null): HTMLElement | SVGElement | null => {
    let cur = start instanceof Node ? start : null;
    while (cur && cur !== root) {
      if (morpher.getMeta(cur)) return cur as HTMLElement | SVGElement;
      cur = cur.parentNode;
    }
    return null;
  };

  const resolveDeclaredEventName = (
    events: ReadonlySet<string>,
    v2Name: string,
    legacyName: string,
  ): string | null => {
    if (events.has(v2Name)) return v2Name;
    if (events.has(legacyName)) return legacyName;
    return null;
  };

  const findTrackedAncestor = (
    start: EventTarget | null,
    predicate: (el: HTMLElement | SVGElement, meta: NonNullable<ReturnType<typeof morpher.getMeta>>) => boolean,
  ): { el: HTMLElement | SVGElement; meta: NonNullable<ReturnType<typeof morpher.getMeta>> } | null => {
    let cur = start instanceof Node ? start : null;
    while (cur && cur !== root) {
      const meta = morpher.getMeta(cur);
      if (meta && predicate(cur as HTMLElement | SVGElement, meta)) {
        return { el: cur as HTMLElement | SVGElement, meta };
      }
      cur = cur.parentNode;
    }
    return null;
  };

  const acceptEvent = (ev: Event): boolean => {
    if (currentEpoch <= 0 || readOnly) return false;
    if (requireTrusted && !ev.isTrusted) return false;
    return true;
  };

  const applyFrame = (frame: ShellFramePayload) => {
    currentFrame = frame;
    readOnly = Boolean(frame.readOnly);
    root.className = frame.scopeClass;
    root.setAttribute("data-sprout-reduced-motion", frame.reducedMotion ? "true" : "false");
    if (frame.dir) {
      doc.documentElement.dir = frame.dir;
    }
    styleManager.setCardCss(frame.css);
    morpher.patchRoot(root, frame.root, {
      readOnly,
      scopeClass: frame.scopeClass,
    });
    inputGuard.updateConflicts((id) => morpher.getElementByNodeId(id), frame.conflicts ?? []);
    resizeReporter.setMaxHeight(frame.maxHeightPx);
    resizeReporter.notifyContentChanged();
  };

  const onClick = (ev: MouseEvent) => {
    const match = findTrackedAncestor(ev.target, (el, meta) => {
      if (
        meta.domTag === "a" ||
        meta.secretMeta !== undefined ||
        meta.popoverMeta !== undefined ||
        meta.tooltipText !== undefined ||
        meta.domTag === "select" ||
        meta.domTag === "button" ||
        resolveDeclaredEventName(meta.events, "click", "onClick") !== null
      ) {
        return true;
      }
      if (meta.domTag === "input") {
        const t = (el as HTMLInputElement).type;
        return t === "date" || t === "time" || t === "datetime-local";
      }
      return false;
    });
    if (!match) return;
    const { el: target, meta } = match;

    // Intercept links cleanly via host bridge rather than letting WebView navigate
    if (meta.domTag === "a") {
      ev.preventDefault();
      if (!acceptEvent(ev)) return;
      const href = target.getAttribute("href") ?? undefined;
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: resolveDeclaredEventName(meta.events, "click", "onClick") ?? "onClick",
        trusted: ev.isTrusted,
        payload: href ? { href } : undefined,
      });
      return;
    }

    // Intercept HostSecretInput -> native FLAG_SECURE / LAContext sheet
    if (meta.secretMeta) {
      ev.preventDefault();
      if (!acceptEvent(ev)) return;
      transport.send({
        type: "secretInput",
        mountEpoch: currentEpoch,
        nodeId: meta.secretMeta.nodeId,
        fieldName: meta.secretMeta.fieldName,
        ...(meta.secretMeta.label ? { label: meta.secretMeta.label } : {}),
        ...(meta.secretMeta.keyId ? { keyId: meta.secretMeta.keyId } : {}),
        anchorRect: rectOfElement(target),
      });
      return;
    }

    // Intercept Popover -> native host overlay
    if (meta.popoverMeta) {
      ev.preventDefault();
      if (!acceptEvent(ev)) return;
      const requestId = `ov_${currentEpoch}_${++overlaySeq}`;
      pendingOverlays.set(requestId, { nodeId: meta.nodeId, kind: "popover", element: target as HTMLElement });
      transport.send({
        type: "overlayRequest",
        mountEpoch: currentEpoch,
        requestId,
        overlay: extractPopoverOverlay(target, meta.popoverMeta),
      });
      return;
    }

    // Intercept Tooltip tap -> native host tooltip
    if (meta.tooltipText) {
      if (!acceptEvent(ev)) return;
      const requestId = `ov_${currentEpoch}_${++overlaySeq}`;
      pendingOverlays.set(requestId, { nodeId: meta.nodeId, kind: "tooltip", element: target as HTMLElement });
      transport.send({
        type: "overlayRequest",
        mountEpoch: currentEpoch,
        requestId,
        overlay: extractTooltipOverlay(target, meta.nodeId, meta.tooltipText),
      });
      return;
    }

    // Intercept <select> & date/time <input> -> native pickers
    if (meta.domTag === "select") {
      ev.preventDefault();
      if (!acceptEvent(ev)) return;
      const requestId = `ov_${currentEpoch}_${++overlaySeq}`;
      pendingOverlays.set(requestId, { nodeId: meta.nodeId, kind: "select", element: target as HTMLElement });
      transport.send({
        type: "overlayRequest",
        mountEpoch: currentEpoch,
        requestId,
        overlay: extractSelectOverlay(target as HTMLSelectElement, meta.nodeId),
      });
      return;
    }
    if (meta.domTag === "input") {
      const inp = target as HTMLInputElement;
      if (inp.type === "date" || inp.type === "time" || inp.type === "datetime-local") {
        ev.preventDefault();
        if (!acceptEvent(ev)) return;
        const requestId = `ov_${currentEpoch}_${++overlaySeq}`;
        pendingOverlays.set(requestId, { nodeId: meta.nodeId, kind: "datePicker", element: inp });
        transport.send({
          type: "overlayRequest",
          mountEpoch: currentEpoch,
          requestId,
          overlay: extractDateOverlay(inp, meta.nodeId),
        });
        return;
      }
    }

    if (!acceptEvent(ev)) return;
    const clickEventName = resolveDeclaredEventName(meta.events, "click", "onClick") ?? (meta.domTag === "button" ? "onClick" : null);
    if (clickEventName) {
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: clickEventName,
        trusted: ev.isTrusted,
      });
    }
  };

  const resolveInputEventName = (events: ReadonlySet<string>): string =>
    resolveDeclaredEventName(events, "input", "onInput") ??
    resolveDeclaredEventName(events, "change", "onChange") ??
    "onChange";

  const onInput = (ev: Event) => {
    const target = findTrackedElement(ev.target);
    if (!target) return;
    const meta = morpher.getMeta(target);
    if (!meta || !acceptEvent(ev)) return;
    const htmlTarget = target as HTMLElement;
    if (inputGuard.isComposing(htmlTarget, ev)) return;

    if (meta.domTag === "input") {
      const inp = target as HTMLInputElement;
      if (inp.type === "checkbox" || inp.type === "radio") {
        transport.send({
          type: "event",
          mountEpoch: currentEpoch,
          nodeId: meta.nodeId,
          eventName: resolveDeclaredEventName(meta.events, "change", "onChange") ?? "onChange",
          trusted: ev.isTrusted,
          payload: { checked: inp.checked, value: inp.value },
        });
        return;
      }
      inputGuard.markUserInput(inp, inp.value);
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: resolveInputEventName(meta.events),
        trusted: ev.isTrusted,
        payload: { value: inp.value },
      });
    } else if (meta.domTag === "textarea") {
      const ta = target as HTMLTextAreaElement;
      inputGuard.markUserInput(ta, ta.value);
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: resolveInputEventName(meta.events),
        trusted: ev.isTrusted,
        payload: { value: ta.value },
      });
    }
  };

  const onChange = (ev: Event) => {
    const target = findTrackedElement(ev.target);
    if (!target) return;
    const meta = morpher.getMeta(target);
    if (!meta || !acceptEvent(ev)) return;
    if (meta.domTag === "select") {
      const sel = target as HTMLSelectElement;
      const selectedValues = Array.from(sel.selectedOptions).map((o) => o.value);
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: resolveDeclaredEventName(meta.events, "change", "onChange") ?? "onChange",
        trusted: ev.isTrusted,
        payload: { value: sel.value, selectedValues },
      });
    } else if (meta.domTag === "input") {
      const inp = target as HTMLInputElement;
      if (inp.type === "checkbox" || inp.type === "radio") {
        transport.send({
          type: "event",
          mountEpoch: currentEpoch,
          nodeId: meta.nodeId,
          eventName: resolveDeclaredEventName(meta.events, "change", "onChange") ?? "onChange",
          trusted: ev.isTrusted,
          payload: { checked: inp.checked, value: inp.value },
        });
      }
    }
  };

  const onCompositionStart = (ev: Event) => {
    const target = findTrackedElement(ev.target);
    if (target instanceof HTMLElement) inputGuard.onCompositionStart(target);
  };

  const onCompositionEnd = (ev: Event) => {
    const target = findTrackedElement(ev.target);
    if (!target || !(target instanceof HTMLElement)) return;
    const wasComposing = inputGuard.onCompositionEnd(target);
    if (!wasComposing || !acceptEvent(ev)) return;
    const meta = morpher.getMeta(target);
    if (!meta) return;
    if (meta.domTag === "input" || meta.domTag === "textarea") {
      const val = (target as HTMLInputElement | HTMLTextAreaElement).value;
      inputGuard.markUserInput(target, val);
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        eventName: resolveInputEventName(meta.events),
        trusted: ev.isTrusted,
        payload: { value: val },
      });
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    const direct = findTrackedElement(ev.target);
    if (ev.key === "Enter" && direct instanceof HTMLElement && inputGuard.isComposing(direct, ev)) {
      return;
    }
    const match = findTrackedAncestor(
      ev.target,
      (_el, meta) => resolveDeclaredEventName(meta.events, "keyDown", "onKeyDown") !== null,
    );
    if (!match || !acceptEvent(ev)) return;
    const eventName = resolveDeclaredEventName(match.meta.events, "keyDown", "onKeyDown");
    if (eventName) {
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: match.meta.nodeId,
        eventName,
        trusted: ev.isTrusted,
        payload: {
          key: ev.key,
          shiftKey: ev.shiftKey,
          metaKey: ev.metaKey,
          ctrlKey: ev.ctrlKey,
          altKey: ev.altKey,
        },
      });
    }
  };

  const onFocusIn = (ev: FocusEvent) => {
    const target = findTrackedElement(ev.target);
    if (!target || !(target instanceof HTMLElement) || currentEpoch <= 0) return;
    const meta = morpher.getMeta(target);
    if (!meta) return;
    if (meta.domTag === "input" || meta.domTag === "textarea") {
      transport.send({
        type: "focusCaret",
        mountEpoch: currentEpoch,
        nodeId: meta.nodeId,
        rect: inputGuard.measureCaretRect(target),
      });
    }
  };

  const onFocusOut = (ev: FocusEvent) => {
    const target = findTrackedElement(ev.target);
    if (target instanceof HTMLElement) inputGuard.onBlur(target);
  };

  const onSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    const match = findTrackedAncestor(
      ev.target,
      (_el, meta) => resolveDeclaredEventName(meta.events, "submit", "onSubmit") !== null,
    );
    if (!match || !acceptEvent(ev)) return;
    const eventName = resolveDeclaredEventName(match.meta.events, "submit", "onSubmit");
    if (eventName) {
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: match.meta.nodeId,
        eventName,
        trusted: ev.isTrusted,
      });
    }
  };

  const makePointerHandler =
    (v2Name: string, legacyName: string) =>
    (ev: PointerEvent) => {
      if (!acceptEvent(ev)) return;
      const match = findTrackedAncestor(
        ev.target,
        (_el, meta) => resolveDeclaredEventName(meta.events, v2Name, legacyName) !== null,
      );
      if (!match) return;
      const eventName = resolveDeclaredEventName(match.meta.events, v2Name, legacyName);
      if (!eventName) return;
      const r = match.el.getBoundingClientRect();
      const validRect =
        Number.isFinite(r.left) &&
        Number.isFinite(r.top) &&
        Number.isFinite(r.width) &&
        Number.isFinite(r.height);
      const hasClientX = Number.isFinite(ev.clientX);
      const hasClientY = Number.isFinite(ev.clientY);
      transport.send({
        type: "event",
        mountEpoch: currentEpoch,
        nodeId: match.meta.nodeId,
        eventName,
        trusted: ev.isTrusted,
        payload: {
          ...(hasClientX ? { clientX: ev.clientX } : {}),
          ...(hasClientY ? { clientY: ev.clientY } : {}),
          ...(hasClientX && validRect ? { offsetX: ev.clientX - r.left } : {}),
          ...(hasClientY && validRect ? { offsetY: ev.clientY - r.top } : {}),
          ...(validRect
            ? {
                rectLeft: r.left,
                rectTop: r.top,
                rectWidth: r.width,
                rectHeight: r.height,
              }
            : {}),
          ...(ev.pointerType ? { pointerType: ev.pointerType } : {}),
        },
      });
    };

  const onPointerDown = makePointerHandler("pointerDown", "onPointerDown");
  const onPointerMove = makePointerHandler("pointerMove", "onPointerMove");
  const onPointerUp = makePointerHandler("pointerUp", "onPointerUp");
  const onPointerCancel = makePointerHandler("pointerCancel", "onPointerCancel");

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  root.addEventListener("change", onChange);
  root.addEventListener("compositionstart", onCompositionStart);
  root.addEventListener("compositionend", onCompositionEnd);
  root.addEventListener("keydown", onKeyDown);
  root.addEventListener("focusin", onFocusIn);
  root.addEventListener("focusout", onFocusOut);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("pointerdown", onPointerDown);
  root.addEventListener("pointermove", onPointerMove);
  root.addEventListener("pointerup", onPointerUp);
  root.addEventListener("pointercancel", onPointerCancel);

  const resetPoolSlot = (nextEpoch: number) => {
    if (doc.activeElement instanceof HTMLElement) {
      doc.activeElement.blur();
    }
    morpher.clear(root);
    styleManager.clear();
    inputGuard.clear();
    resizeReporter.reset();
    pendingOverlays.clear();
    root.scrollLeft = 0;
    root.scrollTop = 0;
    root.className = "";
    currentFrame = null;
    readOnly = false;
    currentEpoch = nextEpoch;
  };

  const receive = (message: HostToShellMessage) => {
    try {
      if (message.type === "reset") {
        resetPoolSlot(message.mountEpoch);
        return;
      }
      if (message.type === "mount") {
        resetPoolSlot(message.mountEpoch);
        applyThemeTokens(doc, root, message.theme);
        applyFrame(message.frame);
        return;
      }
      // Drop stale messages targeting an older pool mountEpoch
      if (message.mountEpoch !== currentEpoch) {
        return;
      }
      if (message.type === "patch") {
        applyFrame(message.frame);
      } else if (message.type === "setTheme") {
        applyThemeTokens(doc, root, message.theme);
      } else if (message.type === "setReducedMotion") {
        root.setAttribute("data-sprout-reduced-motion", message.reducedMotion ? "true" : "false");
      } else if (message.type === "setDir") {
        doc.documentElement.dir = message.dir;
      } else if (message.type === "setReadOnly") {
        readOnly = message.readOnly;
        if (currentFrame) {
          applyFrame({ ...currentFrame, readOnly });
        }
      } else if (message.type === "setConflicts") {
        inputGuard.updateConflicts((id) => morpher.getElementByNodeId(id), message.conflicts);
      } else if (message.type === "overlayResult") {
        const pending = pendingOverlays.get(message.requestId);
        pendingOverlays.delete(message.requestId);
        if (!pending || message.cancelled || readOnly) return;
        const targetEl = morpher.getElementByNodeId(pending.nodeId) ?? pending.element;
        const targetMeta = targetEl ? morpher.getMeta(targetEl) : undefined;
        if (pending.kind === "select") {
          const vals = Array.isArray(message.value)
            ? message.value
            : typeof message.value === "string"
              ? [message.value]
              : [];
          const eventName =
            (targetMeta ? resolveDeclaredEventName(targetMeta.events, "change", "onChange") : null) ?? "onChange";
          transport.send({
            type: "event",
            mountEpoch: currentEpoch,
            nodeId: pending.nodeId,
            eventName,
            trusted: true,
            payload: { value: vals[0] ?? "", selectedValues: vals },
          });
        } else if (pending.kind === "datePicker" && typeof message.value === "string") {
          const eventName =
            (targetMeta
              ? (resolveDeclaredEventName(targetMeta.events, "change", "onChange") ??
                resolveDeclaredEventName(targetMeta.events, "input", "onInput"))
              : null) ?? "onChange";
          transport.send({
            type: "event",
            mountEpoch: currentEpoch,
            nodeId: pending.nodeId,
            eventName,
            trusted: true,
            payload: { value: message.value },
          });
        }
      }
    } catch (err) {
      transport.send({
        type: "error",
        mountEpoch: currentEpoch,
        code: "shell_runtime_error",
        message: err instanceof Error ? err.message : "Unexpected shell error",
      });
    }
  };

  transport.send({
    type: "ready",
    protocolVersion: 2,
    shellVersion: MOBILE_SHELL_VERSION,
  });

  return {
    get mountEpoch() {
      return currentEpoch;
    },
    receive,
    measureNow(force = false) {
      resizeReporter.measureNow(force);
    },
    destroy() {
      resizeReporter.destroy();
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("change", onChange);
      root.removeEventListener("compositionstart", onCompositionStart);
      root.removeEventListener("compositionend", onCompositionEnd);
      root.removeEventListener("keydown", onKeyDown);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("submit", onSubmit);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("pointermove", onPointerMove);
      root.removeEventListener("pointerup", onPointerUp);
      root.removeEventListener("pointercancel", onPointerCancel);
      resetPoolSlot(0);
    },
  };
}
