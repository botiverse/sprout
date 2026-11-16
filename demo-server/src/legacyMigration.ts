/**
 * Where this server gets the conversion of a LEGACY engine snapshot (dataFile.ts) from.
 *
 * The conversion belongs to the state engine's package: only it knows both formats and how
 * a stored request fingerprint becomes the digest its submit path compares.
 *
 * TODO(state-action): `@sprout-ui/state-action` does not export the conversion yet (its
 * index exports types.ts and coordinator.ts; neither has it). When it does, import it HERE
 * and return it, adapted to LegacyEngineMigration when its shape differs:
 *
 *     import { migrateLegacyEngineSnapshot } from "@sprout-ui/state-action";
 *     export const legacyEngineMigration = (): LegacyEngineMigration | undefined => (text) => { ... };
 *
 * Nothing else in the host changes: main.ts passes what this returns, and dataFile.ts
 * checks every result (the strict V2 import, and that the surfaces, revisions, states,
 * idempotency keys, outbox and action counter are the legacy file's) before it writes.
 *
 * Until then this returns undefined, and a legacy file is REFUSED with
 * LEGACY_MIGRATION_UNAVAILABLE: kept byte for byte, the server up and not ready.
 */
import type { LegacyEngineMigration } from "./dataFile";

export function legacyEngineMigration(): LegacyEngineMigration | undefined {
  return undefined;
}
