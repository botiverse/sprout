/**
 * prepare(): the one asynchronous entry. It gets the engine ready (for the default
 * engine: instantiates the QuickJS WebAssembly module, or the asm.js build when
 * WebAssembly is refused); everything after it is synchronous.
 */
import { StreamCompiler, compileStrict } from "@genui/compiler";
import { createBlock, initEngine } from "@genui/runtime";
import { SurfaceImpl } from "./surface";
import type { GuestRuntimeFactory, PrepareOptions, Prepared } from "./types";

/** @genui/runtime's QuickJS, one runtime per surface. */
export async function quickjsRuntime(options: PrepareOptions["engine"] = {}): Promise<GuestRuntimeFactory> {
  const info = await initEngine(options);
  return {
    engine: `quickjs-emscripten (${info.kind})`,
    isolated: true,
    createGuest: (hostNames, callbacks, blockOptions) => createBlock(hostNames, callbacks, { ...blockOptions, isolated: true }),
  };
}

/** 128 random bits as hex, or null where the platform has no crypto. Never Math.random:
 *  an id that can repeat across reloads is worse than no id. */
function randomInstanceId(): string | null {
  const crypto = (globalThis as { crypto?: { getRandomValues?(array: Uint8Array): Uint8Array } }).crypto;
  if (!crypto || typeof crypto.getRandomValues !== "function") return null;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

export async function prepare(options: PrepareOptions = {}): Promise<Prepared> {
  const t0 = Date.now();
  const sessionInstanceId = options.sessionInstanceId ?? randomInstanceId();
  // One counter for every surface of this prepare(): a remounted surface goes on, it does not start at 1 again.
  let sequence = 0;
  const ids = { next: (): string | null => (sessionInstanceId === null ? null : `${sessionInstanceId}.${++sequence}`) };
  const given = options.runtime;
  const factory = given ? (typeof given === "function" ? await given() : given) : await quickjsRuntime(options.engine);
  const compiler = options.compiler ?? { StreamCompiler, compileStrict };
  return {
    sessionInstanceId,
    engine: factory.engine,
    isolated: factory.isolated,
    prepareMs: Date.now() - t0,
    createSurface: (surfaceOptions) => new SurfaceImpl(surfaceOptions, factory, compiler, ids),
  };
}
