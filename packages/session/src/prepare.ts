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

export async function prepare(options: PrepareOptions = {}): Promise<Prepared> {
  const t0 = Date.now();
  const given = options.runtime;
  const factory = given ? (typeof given === "function" ? await given() : given) : await quickjsRuntime(options.engine);
  const compiler = options.compiler ?? { StreamCompiler, compileStrict };
  return {
    engine: factory.engine,
    isolated: factory.isolated,
    prepareMs: Date.now() - t0,
    createSurface: (surfaceOptions) => new SurfaceImpl(surfaceOptions, factory, compiler),
  };
}
