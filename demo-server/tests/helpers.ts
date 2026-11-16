import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmitActionInput, JsonValue, ProposeStateInput, SurfaceIdentity } from "@sprout-ui/state-action";
import { DemoApp } from "../src/app";
import type { AppOptions } from "../src/app";
import { ScriptedProvider } from "../src/provider";
import type { GestureClaim } from "../src/wire";

const dirs: string[] = [];
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sprout-demo-test-"));
  dirs.push(dir);
  return dir;
}
export function cleanDirs(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export const ident = (surfaceId = "todos", scopeId = "msg-1", surfaceGeneration = 1): SurfaceIdentity => ({ scopeId, surfaceId, surfaceGeneration, stateSchemaVersion: 1 });
export const A = "viewer:a";
export const B = "viewer:b";
export const GESTURE: GestureClaim = { sessionInstanceId: "sess-1", runtimeEpoch: 1, frameRevision: 3 };

/**
 * Most tests write to surfaces no turn of the server made (`ident("todos", ...)`): the
 * source of such a surface is "published" by the test, as a host around this server would
 * (AppOptions.externalSourceAuthority), at revision 1, which is the `sourceRevision` the
 * request makers below send. A surface the server itself holds a source for (a chat
 * message's interface) is never asked here: its own record decides.
 */
export const SOURCES_AT_1 = { externalSourceAuthority: () => 1 } satisfies Partial<AppOptions>;

export function makeApp(dataDir: string, options: Partial<AppOptions> = {}): DemoApp {
  return new DemoApp({ dataDir, provider: new ScriptedProvider(), ...SOURCES_AT_1, ...options });
}
export const set = (identity: SurfaceIdentity, operationId: string, expectedRevision: number, key: string, value: JsonValue): ProposeStateInput => ({ identity, sourceRevision: 1, expectedRevision, operationId, operations: [{ op: "set", key, value }] });
export const init = (identity: SurfaceIdentity, operationId: string, initialState: Record<string, JsonValue>): ProposeStateInput => ({ identity, sourceRevision: 1, expectedRevision: 0, operationId, operations: [{ op: "init", initialState }] });
export const act = (identity: SurfaceIdentity, requestId: string, expectedStateRevision: number, action = "reply", payload: JsonValue = { text: "summarize" }): EmitActionInput => ({ identity, sourceRevision: 1, action, requestId, expectedStateRevision, payload });
