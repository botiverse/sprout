/**
 * The agent on this machine's Claude Code login: one headless `claude -p` child per
 * turn. No API key is involved and none is read.
 *
 * What the child gets, and nothing else:
 *   - our system prompt in place of Claude Code's (--system-prompt);
 *   - NO built-in tools (--tools ""): no shell, no files, no web;
 *   - one MCP server, ours (--strict-mcp-config --mcp-config <file>): scripts/mcp-tools.mjs
 *     with read_state and patch_state, which call this server on loopback with a secret
 *     made for this turn; --allowedTools names those two only;
 *   - no user / project / local settings (--setting-sources ""), no slash commands, no
 *     session file, permission prompts answered "no" (--permission-prompts none);
 *   - an empty temporary directory as its working directory (removed afterwards);
 *   - a small fixed environment (HOME for the login, PATH, USER, LOGNAME, LANG), not ours;
 *   - the turn's text on stdin, not in argv.
 * The child is killed when the turn is cancelled or runs past its deadline (the abort
 * signal). Its stderr is not read into any log.
 *
 * STREAMING. The child is started with --output-format stream-json and
 * --include-partial-messages, so it writes one JSON line per `content_block_delta`. Its
 * stdout is read as the pipe delivers it (the "data" event; no timer, no batching here):
 * every complete line in a chunk is parsed and its text delta handed on in the same tick,
 * one `io.text` call per delta. What is held back is only an unfinished line.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ModelProvider, TurnIo, TurnRequest } from "./provider";

export interface ClaudeCliOptions {
  /** Default /home/ubuntu/.local/bin/claude is NOT assumed: the caller says where it is. */
  command: string;
  model: string;
  /** scripts/mcp-tools.mjs, absolute. */
  mcpScript: string;
  /** This server's base URL (known once it listens). */
  serverUrl: () => string;
  /** Measuring: told about each stdout chunk and each text delta (sizes only). */
  trace?: (entry: Record<string, unknown>) => void;
}

export class ProviderError extends Error {
  override name = "ProviderError";
}

const SERVER = "sprout";
const TOOL_NAMES = [`mcp__${SERVER}__read_state`, `mcp__${SERVER}__patch_state`];
const TOOL_NOTE = `\n\nIn this session the two tools are called ${TOOL_NAMES.join(" and ")}. You have no other tools: no shell, no files, no web.\n`;

interface StreamLine {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  event?: { type?: string; delta?: { type?: string; text?: string } };
}

export class ClaudeCliProvider implements ModelProvider {
  readonly name = "claude-cli" as const;
  readonly model: string;
  constructor(private readonly options: ClaudeCliOptions) {
    this.model = options.model;
  }

  async runTurn(request: TurnRequest, io: TurnIo): Promise<void> {
    if (!io.bridge) throw new ProviderError("the claude-cli provider needs the server's tool bridge");
    const dir = mkdtempSync(join(tmpdir(), "sprout-turn-"));
    const bridge = io.bridge(io.tools);
    try {
      const config = join(dir, "mcp.json");
      writeFileSync(
        config,
        JSON.stringify({ mcpServers: { [SERVER]: { command: process.execPath, args: [this.options.mcpScript], env: { SPROUT_TOOL_URL: `${this.options.serverUrl()}/api/agent-tool`, SPROUT_TURN_SECRET: bridge.secret } } } }),
        { mode: 0o600 },
      );
      const args = [
        "-p",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--model", this.model,
        "--system-prompt", request.system + TOOL_NOTE,
        "--tools", "",
        "--strict-mcp-config",
        "--mcp-config", config,
        "--allowedTools", TOOL_NAMES.join(","),
        "--permission-prompts", "none",
        "--setting-sources", "",
        "--disable-slash-commands",
        "--no-session-persistence",
      ];
      const env: Record<string, string> = {};
      for (const name of ["HOME", "PATH", "USER", "LOGNAME", "LANG"]) if (process.env[name]) env[name] = process.env[name]!;
      await this.run(args, env, dir, request.userText, io);
    } finally {
      bridge.release();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private run(args: string[], env: Record<string, string>, cwd: string, input: string, io: TurnIo): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.options.command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
      let result: StreamLine | null = null;
      let hard: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        child.kill("SIGTERM");
        hard = setTimeout(() => child.kill("SIGKILL"), 2000);
      };
      if (io.signal.aborted) onAbort();
      else io.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", () => reject(new ProviderError("the claude command could not be started")));
      const trace = this.options.trace;
      const onLine = (line: string) => {
        if (!line) return;
        let parsed: StreamLine;
        try {
          parsed = JSON.parse(line) as StreamLine;
        } catch {
          return;
        }
        if (parsed.type === "stream_event" && parsed.event?.type === "content_block_delta" && parsed.event.delta?.type === "text_delta" && typeof parsed.event.delta.text === "string") {
          trace?.({ hop: "cli-delta", chars: parsed.event.delta.text.length });
          io.text(parsed.event.delta.text);
        } else if (parsed.type === "result") result = parsed;
        else if (trace && parsed.type === "stream_event") trace({ hop: "cli-event", event: String(parsed.event?.type ?? "").slice(0, 40), delta: String(parsed.event?.delta?.type ?? "").slice(0, 40) });
      };
      // As the pipe delivers it: the decoder keeps a character cut by a chunk, `rest` an unfinished line.
      const decoder = new StringDecoder("utf8");
      let rest = "";
      trace?.({ hop: "cli-spawn" });
      child.stdout.on("data", (chunk: Buffer) => {
        const text = rest + decoder.write(chunk);
        const lines = text.split("\n");
        rest = lines.pop()!;
        trace?.({ hop: "cli-stdout", bytes: chunk.length, lines: lines.length });
        for (const line of lines) onLine(line);
      });
      child.stdout.on("end", () => {
        const tail = rest + decoder.end();
        rest = "";
        onLine(tail);
      });
      child.on("close", (code) => {
        if (hard) clearTimeout(hard);
        io.signal.removeEventListener("abort", onAbort);
        if (io.signal.aborted) return reject(new ProviderError("the turn was cancelled or ran past its deadline"));
        // Only the CLI's own final result event completes a turn: an exit without one is a failure.
        if (!result) return reject(new ProviderError(`the claude command ended without a result (exit ${String(code)})`));
        if (result.is_error || result.subtype !== "success") return reject(new ProviderError(`the claude command reported ${String(result.subtype ?? "an error").slice(0, 60)}`));
        resolve();
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    });
  }
}
