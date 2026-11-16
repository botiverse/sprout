/**
 * What an OAR claude session of this server is opened with, in ONE place: the provider
 * (oarProvider.ts) and the real check (scripts/oar-lockdown-check.mjs) both take their
 * options from here, so what is checked is what runs.
 *
 * WHY THIS FILE EXISTS. Left alone, OAR (@botiverse/oar 0.109) starts claude with
 * `--dangerously-skip-permissions`, every built-in tool, the user's settings and MCP
 * servers, and this process's whole environment. The demo's agent must have none of that:
 *
 *   --tools ""                    no built-in tool at all: no shell, no files, no web
 *   --strict-mcp-config           MCP servers: only the one OAR hands over (ours, below)
 *   --setting-sources ""          no user / project / local settings (hooks, plugins, memory)
 *                                 This is also what keeps CLAUDE.md files of the directories
 *                                 ABOVE the session's out of its context (measured on claude
 *                                 2.1.322 with planted files, scripts/oar-real-check.mjs: with
 *                                 "" none is read; with "project" the parent's and the
 *                                 grandparent's both are). Do not loosen it: the data
 *                                 directory usually sits inside a workspace that has such files
 *   --disable-slash-commands      no skills or commands
 *   --permission-mode dontAsk     what is not allowed below is refused, never asked for.
 *                                 Naming a mode is also what makes OAR pass
 *                                 `--permission-prompts none` INSTEAD of
 *                                 `--dangerously-skip-permissions` (its launch-args.ts)
 *   --allowedTools <the two>      read_state and patch_state of our MCP server
 *   env                           every inherited variable removed (OAR's overlay: null
 *                                 deletes) except HOME (the login), PATH, USER, LOGNAME,
 *                                 LANG; and two switches set: no auto memory, no claude.ai
 *                                 connectors (OAR sets the same two for its own
 *                                 `userConfiguration: "exclude"`)
 *   cwd                           an empty directory of the conversation's own
 *
 * `userConfiguration: "exclude"` is NOT used: with it OAR refuses `--setting-sources` and
 * `--strict-mcp-config` in launchArgs and passes `--setting-sources project,local` itself,
 * which is weaker than the empty list here.
 *
 * Nothing of this is remembered by a resumed session: the same options go on EVERY open.
 * The order matters: `--tools` and `--allowedTools` take several values, so each is
 * followed by another flag (OAR puts `--mcp-config` after the last one).
 *
 * This module imports nothing at run time (node strips its types), so the .mjs check can
 * import it as it is.
 */
import type { McpServer, SessionOptions } from "@botiverse/oar";

export const OAR_MCP_SERVER = "sprout";
export const OAR_TOOL_NAMES: readonly string[] = [`mcp__${OAR_MCP_SERVER}__read_state`, `mcp__${OAR_MCP_SERVER}__patch_state`];
/** Appended to the system prompt, as the claude-cli provider does. */
export const OAR_TOOL_NOTE = `\n\nIn this session the two tools are called ${OAR_TOOL_NAMES.join(" and ")}. You have no other tools: no shell, no files, no web.\n`;

export const OAR_KEPT_ENV: readonly string[] = ["HOME", "PATH", "USER", "LOGNAME", "LANG"];
export const OAR_SET_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };

export const OAR_LAUNCH_ARGS: readonly string[] = [
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--disable-slash-commands",
  "--permission-mode", "dontAsk",
  "--allowedTools", OAR_TOOL_NAMES.join(","),
];

/** What one session may keep in memory of its own record stream (older frames lose their bodies). */
export const OAR_RETAINED_BYTES = 4 * 1024 * 1024;

/** OAR's env overlay: null for every variable this process has, but the kept ones. */
export function lockedEnv(inherited: Readonly<Record<string, string | undefined>> = process.env): Record<string, string | null> {
  const env: Record<string, string | null> = {};
  for (const name of Object.keys(inherited)) if (!OAR_KEPT_ENV.includes(name)) env[name] = null;
  return Object.assign(env, OAR_SET_ENV);
}

export interface LockedSessionInput {
  /** An EMPTY directory that belongs to this conversation. */
  cwd: string;
  model: string;
  /** Replaces Claude Code's own system prompt. */
  systemPrompt: string;
  /** `serveMcpTools(...).server`, served under the name OAR_MCP_SERVER. */
  server: McpServer;
  /** A session id to continue. */
  resume?: string;
  inherited?: Readonly<Record<string, string | undefined>>;
}

/** The whole option set of an open. No other option is given anywhere. */
export function lockedSessionOptions(input: LockedSessionInput): SessionOptions {
  if (input.server.name !== OAR_MCP_SERVER) throw new Error(`the MCP server of a session must be named ${OAR_MCP_SERVER}`);
  return {
    cwd: input.cwd,
    model: input.model,
    systemPrompt: input.systemPrompt,
    mcpServers: [input.server],
    env: lockedEnv(input.inherited),
    launchArgs: [...OAR_LAUNCH_ARGS],
    retainedBytes: OAR_RETAINED_BYTES,
    ...(input.resume === undefined ? {} : { resume: input.resume }),
  };
}
