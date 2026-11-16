import { createElement } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { flushSync } from "react-dom";
import type { Catalog, Diagnostic } from "@genui/protocol";
import type { FrameResult, Prepared, Surface } from "@genui/session";
import { useSproutSurface, useTextInputGuard } from "../src/index";
import type { RendererMap, SproutCallKind, SproutEnvironment } from "../src/index";

// A small catalog and its implementations, for the tests of this package only (the real
// one is @genui/catalog-raft-ui). Plain elements, no design system.
export const TEST_CATALOG: Catalog = {
  id: "test",
  version: "1",
  components: {
    Stack: { props: {} },
    Text: { props: { tone: { kind: "enum", values: ["default", "muted"] } } },
    Button: { props: { disabled: { kind: "boolean" } }, events: ["click"] },
    Input: { props: { value: { kind: "string", max: 200 }, label: { kind: "string", max: 80 } }, controlledProps: ["value"], events: ["change"], children: false },
    Checkbox: { props: { checked: { kind: "boolean" } }, events: ["checkedChange"], children: false },
    Link: { props: { href: { kind: "url" } }, events: ["click"] },
    Bomb: { props: {} },
    /** In the catalog, with no implementation in the map. */
    Ghost: { props: {} },
  },
};

type Kids = { children?: ReactNode };
function TestInput({ value, label, onChange }: { value?: string; label?: string; onChange?: (event: { $event: { value: string } }) => void }) {
  const guard = useTextInputGuard<HTMLInputElement>(value, (event) => onChange?.({ $event: { value: event.currentTarget.value } }));
  return <input aria-label={label} {...(guard.value === undefined ? {} : { value: guard.value })} onChange={guard.onChange} onCompositionStart={guard.onCompositionStart} onCompositionEnd={guard.onCompositionEnd} {...(guard.unsent ? { "data-unsent": "" } : {})} />;
}
function TestLink({ href, onClick, children }: Kids & { href?: string; onClick?: () => void }) {
  const surface = useSproutSurface();
  return (
    <a href={href} data-surface={surface?.surfaceId} onClick={() => onClick?.()}>
      {children}
    </a>
  );
}
export const TEST_COMPONENTS: RendererMap = {
  Stack: ({ children }: Kids) => <div data-c="Stack">{children}</div>,
  Text: ({ tone, children }: Kids & { tone?: string }) => <span data-c="Text" data-tone={tone}>{children}</span>,
  // The DOM event is handed through on purpose: the renderer must turn it into $event fields.
  Button: ({ disabled, onClick, children }: Kids & { disabled?: boolean; onClick?: (event: unknown) => void }) => <button type="button" disabled={disabled} onClick={(event) => onClick?.(event)}>{children}</button>,
  Input: TestInput,
  Checkbox: ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (checked: boolean) => void }) => <input type="checkbox" checked={checked ?? false} onChange={(event) => onCheckedChange?.(event.target.checked)} />,
  Link: TestLink,
  Bomb: () => {
    throw new Error("Bomb went off");
  },
};

/** A clock, frames, timers and visibility the test moves by hand. */
export function fakeEnvironment() {
  let now = 1000;
  let next = 1;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { at: number; callback: () => void }>();
  let foreground = true;
  const foregroundListeners = new Set<() => void>();
  const visibility = new Set<(visible: boolean) => void>();
  const environment: SproutEnvironment = {
    now: () => now,
    requestFrame: (callback) => (frames.set(next, callback), next++),
    cancelFrame: (id) => void frames.delete(id),
    setTimer: (callback, ms) => (timers.set(next, { at: now + ms, callback }), next++),
    clearTimer: (id) => void timers.delete(id as number),
    observeVisibility: (_element, onChange) => (visibility.add(onChange), () => void visibility.delete(onChange)),
    isForeground: () => foreground,
    onForegroundChange: (listener) => (foregroundListeners.add(listener), () => void foregroundListeners.delete(listener)),
  };
  return {
    environment,
    advance(ms: number) {
      now += ms;
    },
    /** Run the frame callbacks that wait. */
    frame() {
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback();
    },
    /** Run the timers that are due. */
    timeouts() {
      for (const [id, timer] of [...timers]) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    pending: () => frames.size + timers.size,
    observers: () => visibility.size + foregroundListeners.size,
    setVisible(visible: boolean) {
      for (const listener of [...visibility]) listener(visible);
    },
    setForeground(value: boolean) {
      foreground = value;
      for (const listener of [...foregroundListeners]) listener();
    },
  };
}

/** The engine, recording every surface it makes. */
export function recordingEngine(prepared: Prepared): { engine: Prepared; surfaces: Surface[] } {
  const surfaces: Surface[] = [];
  const engine: Prepared = {
    sessionInstanceId: prepared.sessionInstanceId,
    engine: prepared.engine,
    isolated: prepared.isolated,
    prepareMs: prepared.prepareMs,
    guestRuntime: prepared.guestRuntime,
    createSurface(options) {
      const surface = prepared.createSurface(options);
      surfaces.push(surface);
      return surface;
    },
  };
  return { engine, surfaces };
}

export interface Mounted {
  container: HTMLElement;
  root: Root;
  /** Render again (new props), synchronously. */
  render(ui: ReactNode): void;
  unmount(): void;
}

/** Mount synchronously: when this returns, layout effects have run and the DOM is committed. */
export function mount(ui: ReactNode): Mounted {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (next: ReactNode) => flushSync(() => root.render(next));
  render(ui);
  return {
    container,
    root,
    render,
    unmount() {
      flushSync(() => root.unmount());
      container.remove();
    },
  };
}

/** What a surface told its host, in order. */
export function recorder() {
  const diagnostics: { kind: string; code: string; message: string }[] = [];
  const results: { kind: SproutCallKind; result: FrameResult }[] = [];
  return {
    diagnostics,
    results,
    onDiagnostics: (list: readonly Diagnostic[], info: { kind: string }) => void diagnostics.push(...list.map((d) => ({ kind: info.kind, code: d.code, message: d.message }))),
    onResult: (result: FrameResult, kind: SproutCallKind) => void results.push({ kind, result }),
    codes: (kind?: string) => diagnostics.filter((d) => kind === undefined || d.kind === kind).map((d) => d.code),
    kinds: () => results.map((r) => r.kind),
  };
}

export const tree = (container: HTMLElement): HTMLElement => container.querySelector<HTMLElement>("[data-sprout-tree]")!;
export const frame = (container: HTMLElement): HTMLElement => container.querySelector<HTMLElement>("[data-sprout-frame]")!;
export const text = (container: HTMLElement): string => tree(container).textContent ?? "";

/** Type into a field the way a browser does: the native value, then an input event. */
export function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
export const composition = (field: Element, type: "compositionstart" | "compositionupdate" | "compositionend", data = ""): void =>
  void field.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));

export const el = createElement;
