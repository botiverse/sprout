/**
 * The agent on OAR (Open Agent Runtime, @botiverse/oar): ONE claude session per
 * conversation (a channel's scopeId), which keeps the conversation itself, so a turn is
 * sent what is new. The SESSION is long-lived (its id, its memory); a PROCESS is not: every
 * turn runs in a process of its own that resumes the session, with tools of its own.
 *
 *   runTurn            -> promptAndWait(session, text, { signal })
 *   io.text            <- the session's `text_delta` events of the ROOT agent, in order
 *   io.signal          -> promptAndWait's signal (it aborts the turn and waits for its end)
 *   io.tools           <- the process's own MCP server (serveMcpTools, loopback, a bearer
 *                         token made for it), see ONE TURN, ONE CAPABILITY
 *
 * LOCK-DOWN. Every open (each is a resume but a conversation's first) uses exactly
 * `lockedSessionOptions` (oarLockdown.ts): no built-in tools, our MCP server only, no
 * settings, no inherited environment, an empty directory of the conversation's own.
 *
 * ONE TURN, ONE CAPABILITY. An OAR tool handler gets the call's input and nothing that
 * says which turn sent it, and a claude process is given its MCP endpoint and credential
 * ONCE, at launch (OAR 0.109 has no call that replaces them in a running session, and a
 * served set's token cannot be changed). A request can be late: sent in turn A, read here
 * when turn B runs. Had A and B the same process, such a request would carry the same
 * credential as B's own and nothing here could tell them apart. So they do not have the
 * same process:
 *
 *   - a turn's process is opened for that turn (`resume` of the conversation's session),
 *     with a NEW served set: a new port, a new random token, made AFTER the turn before
 *     it ended. Nothing that existed during an earlier turn knows that token;
 *   - the served set's handlers go through ONE TurnCapability, which is one-way:
 *     waiting -> armed with the tools of the ONE turn the process runs -> ended. It is
 *     never armed twice, so the tools behind an endpoint are one turn's, for ever;
 *   - when the turn ends (completed, failed, cancelled), in the same step: the capability
 *     ends (every later call through it is answered with an error and reaches nothing; a
 *     call that was inside a tool when it ended gets an error in place of its result),
 *     the served set stops listening and drops its connections, and the process is ended.
 *
 * What this proves: a request that reaches turn B's tools carried B's token, so it was
 * made by B's process, which never ran another turn. A request of turn A carries A's
 * token: at A's endpoint it finds a closed port or an ended capability; at B's endpoint
 * (should the system hand B the same port number) it is refused as unauthorized. The model
 * does nothing for this, and nothing is taken from "which turn runs now".
 * What it costs: a process start and a session resume per turn. `prewarm` moves that out
 * of the turn: when a turn has ended, the process of the conversation's NEXT turn is
 * opened at once and waits, its capability not armed (a call then is refused).
 * The tools a capability is armed with are the turn's own (app.ts makeTools): bound to
 * its surface, journaled, capped. They have no end of their own, which is why the
 * capability is what ends.
 *
 * MEMORY. `remembersConversation` is true: app.ts then also puts `request.memory` on a chat
 * turn, the SHORT form of the turn's text (the present state of the earlier interfaces and
 * the turn's instructions, without the message history) with the marks of the channel's log
 * it stands for. The short form is sent only when the session is known to have been given
 * everything before this turn: its saved mark (`seen`, the log's `logId`) equals the
 * turn's `before` (or `after`: the same turn delivered again). Otherwise the full
 * `userText` goes, to the same session when it is merely behind (a turn of another
 * provider, a turn that failed before it got here), and to a NEW session when the session
 * knows a log the host no longer shows (another logId, or a mark past the log's).
 *
 * RESTART. `<dataDir>/oar-sessions.json` (one atomic write per change) maps scopeId to the
 * session id and its mark. When the runtime does not know an id any more
 * (SessionNotFoundError), a new session is opened and gets the full text.
 *
 * TRANSCRIPTS. Resuming needs claude's own record of a session: one file,
 * `~/.claude/projects/<the session's directory, every character that is not a letter or a
 * digit written as "-">/<session id>.jsonl` (claude 2.1.322; OAR has no call that names
 * it). It holds the conversation, so it is removed when its session is dropped FOR GOOD:
 * replaced by a new session (the host shows another log), or a turn without a conversation
 * that has ended. Only that one file is removed, only for a session id this provider
 * opened itself, in the directory this provider gave the session, and only when it is a
 * plain file there; a path that does not look like that is left alone. NOT removed: the
 * transcript of a conversation that merely stopped (its id is still in the session file:
 * it can be resumed), and one whose drop a crash interrupted. A conversation's transcript
 * therefore lives as long as the data directory's session file names it.
 *
 * LIFETIME. A waiting process nobody used for `idleMs` (10 min) is ended (the next turn
 * opens its own); `dispose()` ends them all.
 *
 * This file imports OAR's TYPES only. The functions come in as `OarApi` (main.ts loads the
 * package only when this provider is chosen; tests pass OAR's scripted runtime).
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AvailableInstallation, HostTool, HostToolResult, InstallationSnapshot, PromptRun, PromptRunOptions, ServeMcpToolsOptions, ServedMcpTools, Session, SessionOptions } from "@botiverse/oar";
import { ProviderError } from "./claudeCliProvider";
import { OAR_MCP_SERVER, OAR_TOOL_NOTE, lockedSessionOptions } from "./oarLockdown";
import { TOOL_DEFINITIONS } from "./provider";
import type { AgentTools, ModelProvider, ToolResult, TurnIo, TurnRequest } from "./provider";

/** What this provider uses of @botiverse/oar. */
export interface OarApi {
  runtime: {
    session(installation: AvailableInstallation, options: SessionOptions): Promise<Session>;
    installation?: (options?: { env?: SessionOptions["env"] }) => Promise<InstallationSnapshot>;
  };
  serveMcpTools(options: ServeMcpToolsOptions): Promise<ServedMcpTools>;
  promptAndWait(session: Session, input: string, options?: PromptRunOptions): Promise<PromptRun>;
}

export interface OarOptions {
  oar: OarApi;
  /** The server's data directory: the session file and the sessions' directories live in it. */
  dataDir: string;
  model: string;
  /** The claude binary, when OAR's own search (OAR_CLAUDE_BIN, PATH, ~/.local/bin) is not to be used. */
  claudeBin?: string;
  /** A process that waits for a conversation's next turn is ended after this long. Default 10 min. */
  idleMs?: number;
  /** Open the process of a conversation's NEXT turn as soon as a turn has ended (default
   *  true), so that the turn does not wait for it. false: each turn opens its own first. */
  prewarm?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** The environment the sessions are cut from. Default process.env. */
  inheritedEnv?: Readonly<Record<string, string | undefined>>;
  /** Where the runtime keeps its transcripts (TRANSCRIPTS above). Default `<HOME>/.claude/projects`
   *  of the sessions' HOME. null: transcripts are never looked for. */
  transcripts?: string | null;
}

const FILE = "oar-sessions.json";
const CWD_ROOT = "oar-cwd";
const CANCELLED = "the turn was cancelled or ran past its deadline";

interface Saved {
  sessionId: string;
  /** The log the session was last given a turn of, and how far (TurnMemory.after). null / -1: none yet. */
  logId: string | null;
  seen: number;
}

/** The session answered a prompt with a refusal: no turn began. */
class NotTaken extends ProviderError {}

const NOT_YET: ToolResult = { ok: false, error: "no turn of this conversation is running: the call was refused" };
const ENDED: ToolResult = { ok: false, error: "the turn this call belongs to has ended: the call was refused" };

/**
 * What the tools of ONE process reach: nothing, then the tools of the one turn it runs,
 * then nothing again, for ever. There is no way back and no second turn.
 */
export class TurnCapability {
  private state: "waiting" | "armed" | "ended" = "waiting";
  private tools: AgentTools | null = null;

  get armed(): boolean {
    return this.state === "armed";
  }
  get ended(): boolean {
    return this.state === "ended";
  }
  /** Once. A capability that was armed or ended is never armed again. */
  arm(tools: AgentTools): void {
    if (this.state !== "waiting") throw new ProviderError("a process runs one turn only");
    this.state = "armed";
    this.tools = tools;
  }
  end(): void {
    this.state = "ended";
    this.tools = null;
  }
  /** One call. The check and the tool's own first step are one synchronous step. */
  async call(run: (tools: AgentTools) => Promise<ToolResult>): Promise<ToolResult> {
    if (this.state === "waiting") return NOT_YET;
    if (this.state === "ended" || !this.tools) return ENDED;
    const result = await run(this.tools);
    // The turn ended while the tool ran: what it found is not told to a caller that is late.
    return this.state === "armed" ? result : ENDED;
  }
}

const answer = (result: ToolResult): HostToolResult => ({ content: [{ type: "text", text: JSON.stringify(result) }], isError: result.ok !== true });

/** The two tools as OAR serves them for ONE process: every call goes through its capability. */
export function capabilityTools(capability: TurnCapability): HostTool[] {
  const definition = (name: string) => TOOL_DEFINITIONS.find((tool) => tool.name === name)!;
  const tool = (name: string, call: (tools: AgentTools, input: Readonly<Record<string, unknown>>) => Promise<ToolResult>): HostTool => ({
    name,
    description: definition(name).description,
    inputSchema: definition(name).input_schema,
    handler: async (input) => {
      try {
        return answer(await capability.call((tools) => call(tools, input)));
      } catch {
        // Never a foreign error text to the model (a failed durable write, for one).
        return answer(capability.ended ? ENDED : { ok: false, error: "the tool call failed on the server" });
      }
    },
  });
  return [
    // The same conversions as the server's /api/agent-tool; the tools themselves check the rest.
    tool("read_state", (tools, input) => tools.readState(String(input.surfaceId))),
    tool("patch_state", (tools, input) => tools.patchState(String(input.surfaceId), input.key as string, input.value as never, input.expectedRevision as number)),
  ];
}

/** One process: it runs one turn. */
interface Live {
  session: Session;
  served: ServedMcpTools;
  capability: TurnCapability;
  openedAt: number;
}

export class OarProvider implements ModelProvider {
  readonly name = "oar" as const;
  readonly model: string;
  readonly remembersConversation = true;
  private readonly file: string;
  private readonly now: () => number;
  private readonly idleMs: number;
  private saved: Record<string, Saved> = {};
  /** scopeId -> the process that waits for the conversation's next turn (never armed). */
  private readonly waiting = new Map<string, Live>();
  /** scopeId -> what is still being done after its last turn (the old process ended, the next opened). Never rejects. */
  private readonly tails = new Map<string, Promise<void>>();
  /** Every process that is open: waiting, running its turn, or being ended. */
  private readonly processes = new Set<Live>();
  /** Scopes with a turn from its first step to its last. */
  private readonly busy = new Set<string>();
  private installation: AvailableInstallation | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly options: OarOptions) {
    this.model = options.model;
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? 600_000;
    this.file = join(options.dataDir, FILE);
    mkdirSync(options.dataDir, { recursive: true });
    this.load();
  }

  /** The session id kept for a scope (tests, the health of the demo). Never a credential. */
  sessionId(scopeId: string): string | null {
    return this.saved[scopeId]?.sessionId ?? null;
  }
  /** Processes that are open now. */
  get open(): number {
    return this.processes.size;
  }
  /** Resolves when nothing is being ended or opened behind a turn that has returned. */
  async settled(): Promise<void> {
    for (let tails = [...this.tails.values()]; tails.length > 0; tails = [...this.tails.values()]) await Promise.all(tails);
  }

  async runTurn(request: TurnRequest, io: TurnIo): Promise<void> {
    if (this.disposed) throw new ProviderError("the oar provider has been shut down");
    if (io.signal.aborted) throw new ProviderError(CANCELLED);
    const scopeId = request.scopeId ?? null;
    if (scopeId === null) return this.oneShot(request, io);
    if (this.busy.has(scopeId)) throw new ProviderError("a turn of this conversation is already running");
    this.busy.add(scopeId);
    try {
      // The process of the turn before is gone (and this turn's may be waiting) only after this.
      await this.tails.get(scopeId);
      if (this.disposed) throw new ProviderError("the oar provider has been shut down");
      const memory = request.memory;
      const known = this.saved[scopeId];
      // The session knows a log the host does not show (any more): it is not continued.
      if (known && memory && known.logId !== null && (known.logId !== memory.logId || (known.seen > memory.before && known.seen !== memory.after))) {
        const stale = this.waiting.get(scopeId);
        this.waiting.delete(scopeId);
        if (stale) await this.end(stale);
        delete this.saved[scopeId];
        this.persist();
        this.forget(known.sessionId, this.cwdOf(scopeId));
      }
      // This turn's process: the one that waits for it, or one opened now. From here it is
      // this turn's alone, and it is ended with the turn whatever happens.
      let live = this.waiting.get(scopeId) ?? null;
      const waited = live !== null;
      this.waiting.delete(scopeId);
      live ??= await this.openFor(scopeId, request.system);
      const first = live;
      let taken: { settle: () => void };
      try {
        if (io.signal.aborted) throw new ProviderError(CANCELLED);
        const text = () => {
          const saved = this.saved[scopeId]!;
          const short = memory !== undefined && saved.logId === memory.logId && (saved.seen === memory.before || saved.seen === memory.after);
          // Which of the two, never the text: what a check of a live server reads.
          this.options.log?.(`oar: a turn is sent the ${short ? "short form (its session has the rest)" : "full text"}, to a process that ${waited && live === first ? "waited for it" : "was opened for it"}`);
          return short ? memory.userText : request.userText;
        };
        try {
          taken = await this.prompt(live, text(), io);
        } catch (error) {
          // A process that waited may have ended meanwhile: it did not take the prompt, so
          // nothing was said to the session, and the turn gets a process opened now. Once.
          if (!(error instanceof NotTaken) || !waited || io.signal.aborted) throw error;
          await this.end(live);
          live = await this.openFor(scopeId, request.system);
          taken = await this.prompt(live, text(), io);
        }
        const saved = this.saved[scopeId]!;
        // The session was given this turn, however it ended: that is what its mark says.
        if (memory) {
          saved.logId = memory.logId;
          saved.seen = memory.after;
          this.persist();
        }
      } finally {
        this.retire(scopeId, live, request.system);
      }
      taken.settle();
    } finally {
      this.busy.delete(scopeId);
    }
  }

  /** Ends the waiting processes nobody used for the idle time. The next turn opens its own. */
  async disposeIdle(): Promise<void> {
    const now = this.now();
    for (const [scopeId, live] of [...this.waiting]) {
      if (this.busy.has(scopeId) || now - live.openedAt < this.idleMs) continue;
      this.waiting.delete(scopeId);
      await this.end(live);
    }
  }

  /** Shutdown: every process ends. What is in the file stays for the next start. */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    await this.settled();
    this.waiting.clear();
    for (const live of [...this.processes]) await this.end(live);
    await this.settled();
  }

  // ---- processes -------------------------------------------------------------------------------

  /**
   * The end of a process, in this order: its capability (synchronously: no call reaches a
   * tool from here), its endpoint (it stops listening and drops its connections in the
   * same step; the calls it still runs are aborted), then the process itself.
   */
  private async end(live: Live): Promise<void> {
    live.capability.end();
    const closed = live.served.close().catch(() => undefined);
    await live.session.dispose().catch(() => undefined);
    await closed;
    this.processes.delete(live);
  }

  /** After a turn: its process is ended now, and the conversation's next one is opened behind it. */
  private retire(scopeId: string, live: Live, system: string): void {
    const ending = this.end(live);
    const tail: Promise<void> = ending
      .then(async () => {
        if (this.options.prewarm === false || this.disposed || !this.saved[scopeId]) return;
        try {
          this.waiting.set(scopeId, await this.openFor(scopeId, system));
        } catch {
          // Logged where it failed. The next turn opens its own process and reports what it finds.
        }
      })
      .finally(() => {
        if (this.tails.get(scopeId) === tail) this.tails.delete(scopeId);
      });
    this.tails.set(scopeId, tail);
  }

  private async findInstallation(): Promise<AvailableInstallation> {
    if (this.installation) return this.installation;
    const probe = this.options.oar.runtime.installation;
    const found = probe ? await probe(this.options.claudeBin ? { env: { OAR_CLAUDE_BIN: this.options.claudeBin } } : undefined) : null;
    if (found?.kind !== "available") throw new ProviderError("the agent runtime is not installed on this machine (the claude command was not found)");
    return (this.installation = found);
  }

  /** One process with its own served tools and capability, opened with the locked options and nothing else. */
  private async start(cwd: string, system: string, resume: string | undefined): Promise<{ live: Live; resumed: boolean }> {
    const installation = await this.findInstallation();
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    // Nothing of ours is ever written there and the agent has no file tool: a directory
    // that has content is not the one this provider made, and no agent is started in it.
    if (readdirSync(cwd).length > 0) throw new ProviderError("the agent's working directory is not empty; the session was not started");
    const { oar, model, inheritedEnv } = this.options;
    const capability = new TurnCapability();
    const served = await oar.serveMcpTools({ name: OAR_MCP_SERVER, tools: capabilityTools(capability) });
    const open = (id: string | undefined) => oar.runtime.session(installation, lockedSessionOptions({ cwd, model, systemPrompt: system + OAR_TOOL_NOTE, server: served.server, ...(id === undefined ? {} : { resume: id }), ...(inheritedEnv ? { inherited: inheritedEnv } : {}) }));
    const made = (session: Session, resumed: boolean) => {
      const live: Live = { session, served, capability, openedAt: this.now() };
      this.processes.add(live);
      return { live, resumed };
    };
    try {
      if (resume !== undefined) {
        try {
          return made(await open(resume), true);
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "SessionNotFoundError") throw error;
          this.options.log?.("oar: a saved session is gone from the runtime; a new one is opened");
        }
      }
      return made(await open(undefined), false);
    } catch (error) {
      capability.end();
      await served.close().catch(() => undefined);
      // The name only: an error's text may quote what is not ours to log.
      this.options.log?.(`oar: a session could not be opened (${error instanceof Error ? error.name : "error"})`);
      throw new ProviderError("the agent session could not be opened");
    }
  }

  private cwdOf(scopeId: string): string {
    return join(this.options.dataDir, CWD_ROOT, createHash("sha256").update(scopeId).digest("hex").slice(0, 32));
  }

  /**
   * Removes the runtime's transcript of a session that is dropped for good (TRANSCRIPTS
   * above). `sessionId` is one this provider opened, `cwd` the directory it gave it. Never
   * throws: a transcript that is not found where it is expected stays where it is.
   */
  private forget(sessionId: string, cwd: string): void {
    try {
      const root = this.options.transcripts === undefined ? join((this.options.inheritedEnv ?? process.env).HOME || homedir(), ".claude", "projects") : this.options.transcripts;
      if (root === null || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return;
      const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
      const directory = join(root, real.replace(/[^A-Za-z0-9]/g, "-"));
      const file = join(directory, `${sessionId}.jsonl`);
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
      unlinkSync(file);
      this.options.log?.("oar: the transcript of a dropped session was removed");
      // The directory too when that was all it held (it fails, and stays, when it holds more).
      rmdirSync(directory);
    } catch {
      // Left where it is.
    }
  }

  /** A process for a conversation's next turn: its session resumed, or a new session when it has none (any more). */
  private async openFor(scopeId: string, system: string): Promise<Live> {
    const { live, resumed } = await this.start(this.cwdOf(scopeId), system, this.saved[scopeId]?.sessionId);
    try {
      if (this.disposed) throw new ProviderError("the oar provider has been shut down");
      if (!resumed || this.saved[scopeId]?.sessionId !== live.session.id) {
        this.saved[scopeId] = { sessionId: live.session.id, logId: null, seen: -1 };
        this.persist();
      }
    } catch (error) {
      await this.end(live);
      throw error;
    }
    if (!this.sweeper) {
      this.sweeper = setInterval(() => void this.disposeIdle().catch(() => undefined), Math.max(1000, Math.min(this.idleMs, 60_000)));
      this.sweeper.unref();
    }
    return live;
  }

  /** A turn that has no conversation (no scope): a session of its own, gone afterwards. */
  private async oneShot(request: TurnRequest, io: TurnIo): Promise<void> {
    const root = join(this.options.dataDir, CWD_ROOT);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const cwd = mkdtempSync(join(root, "once-"));
    try {
      const { live } = await this.start(cwd, request.system, undefined);
      try {
        (await this.prompt(live, request.userText, io)).settle();
      } finally {
        await this.end(live);
        this.forget(live.session.id, cwd);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /**
   * THE turn of a process. Resolves when the session took the prompt, with `settle` that
   * throws what the turn's end was when it was not a completed turn; rejects when the
   * session did not take the prompt. Either way the process's capability has ended when
   * this returns, in the step in which the turn's end was learned.
   */
  private async prompt(live: Live, text: string, io: TurnIo): Promise<{ settle: () => void }> {
    const { capability } = live;
    capability.arm(io.tools);
    const unsubscribe = live.session.events((event) => {
      // The root agent's words only, and only while the turn runs.
      if (event.kind === "text_delta" && event.agentPath.length === 0 && capability.armed) io.text(event.text);
    });
    let run: PromptRun;
    try {
      run = await this.options.oar.promptAndWait(live.session, text, { signal: io.signal });
    } catch (error) {
      this.options.log?.(`oar: a prompt failed (${error instanceof Error ? error.name : "error"})`);
      throw new ProviderError("the agent session failed");
    } finally {
      capability.end();
      unsubscribe();
    }
    if (run.kind === "rejected") throw new NotTaken(`the agent session did not take the prompt (${String(run.code).slice(0, 40)})`);
    const fail = (message: string) => ({
      settle: () => {
        throw new ProviderError(message);
      },
    });
    if (run.kind === "handled") return fail("the agent session handled the message without a model turn");
    if (run.kind === "interrupted" || run.outcome.kind === "aborted") return fail(CANCELLED);
    if (run.outcome.kind !== "completed") {
      // The class of the failure (OAR's own word), never the runtime's text.
      return fail(`the agent session reported a failed turn (${run.outcome.kind === "failed" ? String(run.outcome.failure).slice(0, 40) : "unknown"})`);
    }
    return { settle: () => undefined };
  }

  // ---- the file --------------------------------------------------------------------------------

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { format?: unknown; sessions?: unknown };
      if (parsed.format !== 1 || !parsed.sessions || typeof parsed.sessions !== "object") throw new Error("not a session file");
      for (const [scopeId, value] of Object.entries(parsed.sessions as Record<string, Partial<Saved>>)) {
        if (typeof value?.sessionId !== "string" || !value.sessionId) continue;
        this.saved[scopeId] = { sessionId: value.sessionId, logId: typeof value.logId === "string" ? value.logId : null, seen: typeof value.seen === "number" ? value.seen : -1 };
      }
    } catch {
      // Only a cache of ids: without it every conversation gets a new session and its full text.
      this.saved = {};
      this.options.log?.(`oar: ${FILE} could not be read; sessions start anew`);
    }
  }

  /** Temp file, fsync, rename: the file is the old one or the new one, never a part. */
  private persist(): void {
    const temp = `${this.file}.tmp`;
    try {
      const fd = openSync(temp, "w", 0o600);
      try {
        writeSync(fd, JSON.stringify({ format: 1, sessions: this.saved }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.file);
    } catch {
      throw new ProviderError("the agent's session record could not be saved");
    }
  }
}
