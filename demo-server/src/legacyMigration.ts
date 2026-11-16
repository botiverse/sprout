/**
 * Where this server gets the conversion of a LEGACY engine snapshot (dataFile.ts) from:
 * the state engine's own `migrateLegacyEngineSnapshot`. Only that package knows both
 * formats and how a stored request fingerprint becomes the digest its submit path compares.
 *
 * It is given the SAME limits the host's engine runs with (engineOptions.ts): the
 * conversion checks sizes and counts against them and loads its result once itself. No
 * authorizer and no SourceAuthority go in: the conversion reads a text and writes a text
 * (the library says so: it guesses no source revision), and dataFile.ts loads the result
 * again with THIS host's authorizer, and compares it with the legacy text, before a byte
 * is written. Which source revision a migrated surface is at comes from the host part of
 * the file (the owning message's `sourceRevision`), which the migration does not touch.
 */
import { migrateLegacyEngineSnapshot } from "@sprout-ui/state-action";
import type { LegacyEngineMigration } from "./dataFile";
import { ENGINE_LIMITS } from "./engineOptions";

export function legacyEngineMigration(): LegacyEngineMigration {
  return (legacyEngineText) => migrateLegacyEngineSnapshot(legacyEngineText, ENGINE_LIMITS);
}
