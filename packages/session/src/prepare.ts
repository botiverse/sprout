/**
 * prepare(): the one asynchronous entry. It gets the engine ready (for the default
 * engine: instantiates the QuickJS WebAssembly module, or the asm.js build when
 * WebAssembly is refused); everything after it is synchronous.
 */
import { StreamCompiler, compileStrict, sourcePositionOf } from "@genui/compiler";
import { GUEST_RUNTIME_INFO, GUEST_RUNTIME_SOURCE, GuestAbiError, checkGuestRuntime, createBlock, initEngine } from "@genui/runtime";
import { BudgetError, ConfigurationError, SurfaceImpl, checkLimit } from "./surface";
import type { GuestRuntimeFactory, PrepareOptions, Prepared } from "./types";

/** sha256 of a text's UTF-8 bytes as hex, or null where the platform has no WebCrypto digest. */
async function sha256Hex(text: string): Promise<string | null> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest?(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
  // Read off globalThis like crypto: the build's lib is ES2022 alone (no DOM, no Node types).
  const Encoder = (globalThis as { TextEncoder?: new () => { encode(input: string): Uint8Array } }).TextEncoder;
  if (!subtle || typeof subtle.digest !== "function" || typeof Encoder !== "function") return null;
  const bytes = new Uint8Array(await subtle.digest("SHA-256", new Encoder().encode(text)));
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * @genui/runtime's QuickJS, one runtime per surface.
 *
 * Before any surface exists the guest runtime script is evaluated once and verified
 * against the host ABI (every entry point, the required bindings, the entry guard), and
 * its digest is compared with the identity this package reports. A script that does not
 * fit is a ConfigurationError here, not a crash at the first event. `guestSource` is the
 * script to run instead of the canonical one (tests of exactly this check).
 */
export async function quickjsRuntime(options: PrepareOptions["engine"] = {}, guestSource: string = GUEST_RUNTIME_SOURCE): Promise<GuestRuntimeFactory> {
  const info = await initEngine(options);
  try {
    checkGuestRuntime(guestSource);
  } catch (error) {
    if (error instanceof GuestAbiError) throw new ConfigurationError(`guest runtime: ${error.message}`);
    throw error;
  }
  const digest = await sha256Hex(guestSource);
  if (digest !== null && digest !== GUEST_RUNTIME_INFO.sha256) {
    throw new ConfigurationError(`guest runtime: the script's sha256 is ${digest}, the identity of this build (${GUEST_RUNTIME_INFO.guestRuntimeVersion}) says ${GUEST_RUNTIME_INFO.sha256}`);
  }
  return {
    engine: `quickjs-emscripten (${info.kind})`,
    isolated: true,
    guestRuntime: { guestRuntimeVersion: GUEST_RUNTIME_INFO.guestRuntimeVersion, sha256: GUEST_RUNTIME_INFO.sha256, abiVersion: GUEST_RUNTIME_INFO.abiVersion, digestVerified: digest !== null },
    createGuest: (hostNames, callbacks, blockOptions) => createBlock(hostNames, callbacks, { ...blockOptions, isolated: true, guestSource }),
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
  const real = given ? (typeof given === "function" ? await given() : given) : await quickjsRuntime(options.engine);
  // The page's budget: every live guest instance counts, with the memory limit it was
  // given (a reservation, not its use). A candidate instance of a finish counts too.
  const budget = options.budget;
  // An invalid budget is refused here, not read as "no budget" or as zero.
  if (budget?.maxGuests !== undefined) checkLimit("budget.maxGuests", budget.maxGuests, 1, Number.MAX_SAFE_INTEGER);
  if (budget?.maxGuestMemoryBytes !== undefined) checkLimit("budget.maxGuestMemoryBytes", budget.maxGuestMemoryBytes, 1, Number.MAX_SAFE_INTEGER);
  let guests = 0;
  let reserved = 0;
  const factory: GuestRuntimeFactory = !budget
    ? real
    : {
        engine: real.engine,
        isolated: real.isolated,
        createGuest(hostNames, callbacks, blockOptions) {
          const memory = blockOptions.memoryLimit ?? 0;
          if (budget.maxGuests !== undefined && guests + 1 > budget.maxGuests) throw new BudgetError(`${guests} guest instances are alive, the budget is ${budget.maxGuests}`);
          if (budget.maxGuestMemoryBytes !== undefined && reserved + memory > budget.maxGuestMemoryBytes) throw new BudgetError(`${reserved} bytes of guest memory are reserved, ${memory} more would pass the budget of ${budget.maxGuestMemoryBytes}`);
          const block = real.createGuest(hostNames, callbacks, blockOptions);
          guests++;
          reserved += memory;
          let alive = true;
          return {
            ...block,
            dispose() {
              if (alive) {
                alive = false;
                guests--;
                reserved -= memory;
              }
              block.dispose();
            },
          };
        },
      };
  const compiler = options.compiler ?? { StreamCompiler, compileStrict, sourcePositionOf };
  return {
    sessionInstanceId,
    engine: factory.engine,
    isolated: factory.isolated,
    prepareMs: Date.now() - t0,
    guestRuntime: real.guestRuntime ?? null,
    createSurface: (surfaceOptions) => new SurfaceImpl(surfaceOptions, factory, compiler, ids),
  };
}
