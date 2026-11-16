/**
 * The limits and rules this host gives the state engine, in one place: the engine it runs
 * (app.ts) and the migration of a legacy data file (legacyMigration.ts) must agree on them,
 * or a file could be migrated that the host then refuses to load, or the other way round.
 * Everything not named here is the engine's default, in both.
 *
 * NOT here: the SourceAuthority. It reads this host's records, so it is made where they
 * are (app.ts) and belongs to a running host, not to a file.
 */
import type { AuthoritativeEngineOptions } from "@sprout-ui/state-action";
import { DECLARED_ACTIONS } from "./validate";

export const ENGINE_LIMITS: AuthoritativeEngineOptions = { allowedActions: new Set(Object.keys(DECLARED_ACTIONS)) };
