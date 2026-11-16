import type { VNode } from "@genui/protocol";
import type { SandboxBlock } from "@genui/runtime";
import { HOST_COMPONENT_NAMES, PROTOTYPE_CATALOG, PROTOTYPE_OPEN_CATALOG } from "../../../test-fixtures/prototypeCatalog";
import { prepare, quickjsRuntime } from "../src/index";
import type { FrameResult, HostScheduler, Prepared, Surface, SurfaceEvent, SurfaceFrame, SurfaceOptions } from "../src/index";

export { HOST_COMPONENT_NAMES, PROTOTYPE_CATALOG, PROTOTYPE_OPEN_CATALOG };

export type ElementNode = Exclude<VNode, string>;

/** A tree as text with handler ids and epochs left out (the event names stay). */
export const shape = (tree: readonly VNode[] | null | undefined): string =>
  JSON.stringify(tree ?? null, (key, value: unknown) => (key === "e" && value && typeof value === "object" ? Object.keys(value) : value));
export const find = (list: readonly VNode[], test: (node: ElementNode) => boolean): ElementNode | undefined => {
  for (const node of list) {
    if (typeof node === "string") continue;
    if (test(node)) return node;
    const inside = find(node.c, test);
    if (inside) return inside;
  }
  return undefined;
};
export const textOf = (node: VNode): string => (typeof node === "string" ? node : node.c.map(textOf).join(""));
export const allText = (tree: readonly VNode[] | null | undefined): string => (tree ?? []).map(textOf).join("|");
export const button = (tree: readonly VNode[], label: string): ElementNode => {
  const node = find(tree, (n) => n.t === "Button" && textOf(n) === label);
  if (!node) throw new Error(`no button "${label}" in ${allText(tree)}`);
  return node;
};
export const codes = (result: FrameResult): string[] => result.diagnostics.map((d) => d.code);

/** A clock and timers the test moves by hand. */
export function fakeHost() {
  let now = 1000;
  let next = 1;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler: HostScheduler = {
    requestFrame: (callback) => (frames.set(next, callback), next++),
    cancelFrame: (id) => void frames.delete(id),
    setTimer: (callback, ms) => (timers.set(next, { at: now + ms, callback }), next++),
    clearTimer: (id) => void timers.delete(id as number),
  };
  return {
    scheduler,
    now: () => now,
    /** Move the clock; runs nothing. */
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
  };
}

/** What the guests of a counting factory were asked to do. */
export interface Counters {
  load: number;
  loadParts: number;
  render: number;
  dispatch: number;
  tick: number;
  created: number;
  disposed: number;
}

/** prepare() with the real QuickJS, each guest wrapped to count the calls it gets. */
export async function prepareCounting(): Promise<{ prepared: Prepared; counters: Counters }> {
  const counters: Counters = { load: 0, loadParts: 0, render: 0, dispatch: 0, tick: 0, created: 0, disposed: 0 };
  const prepared = await prepare({
    runtime: async () => {
      const real = await quickjsRuntime();
      return {
        engine: real.engine,
        isolated: real.isolated,
        createGuest(hostNames, callbacks, options) {
          const block = real.createGuest(hostNames, callbacks, options);
          counters.created++;
          const counted: SandboxBlock = {
            ...block,
            load: (code, requireDefault) => (counters.load++, block.load(code, requireDefault)),
            loadParts: (...args) => (counters.loadParts++, block.loadParts(...args)),
            render: (full) => (counters.render++, block.render(full)),
            dispatch: (id, args) => (counters.dispatch++, block.dispatch(id, args)),
            tick: (now) => (counters.tick++, block.tick(now)),
            dispose: () => (counters.disposed++, block.dispose()),
          };
          return counted;
        },
      };
    },
  });
  return { prepared, counters };
}

export function surfaceOf(prepared: Prepared, options: Partial<SurfaceOptions> = {}): Surface {
  return prepared.createSurface({ surfaceId: "s1", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 }, ...options });
}

/** Feed `source` as revision `revision` in chunks of `size`; returns the last result of an append. */
export function feed(surface: Surface, source: string, size: number, revision = 1): FrameResult[] {
  const results: FrameResult[] = [];
  for (let offset = 0; offset < source.length; offset += size) results.push(surface.appendSource({ revision, offset, text: source.slice(offset, offset + size) }));
  return results;
}

/** The event `name` of `node` in `frame`, as the renderer would send it. */
export function eventOf(frame: SurfaceFrame, node: ElementNode, name = "click"): SurfaceEvent {
  const binding = node.e[name]!;
  return { surfaceId: frame.envelope.surfaceId, epoch: frame.envelope.runtimeEpoch, frameRevision: frame.envelope.frameRevision, nodeId: node.i, name, handler: binding.h };
}

/** Click the button with this label in the surface's current frame. */
export function click(surface: Surface, label: string): FrameResult {
  const frame = surface.current()!;
  return surface.dispatch(eventOf(frame, button(frame.tree, label)));
}
