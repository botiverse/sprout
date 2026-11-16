# Notes for the chat demo's streaming (WebSocket transport, the reveal, Markdown; two review fixes)

**Where the sections below say something else about how the chat page gets and draws an answer, this section holds.**
Product owner: "not streaming at all; look at how DeepSeek-style chats stream". Measured first, then changed.
Browser evidence (videos, filmstrips, contact sheets, metrics JSON): `../stream-check/` (outside the repository).

## What was measured (2026-11-16; one machine, loopback; `tools/browser/job-sprout-stream.mjs`)

Hops, with the server's clock and the page's (`SPROUT_TRACE_FILE`, `&trace=1`; sizes and times only):

| Hop | Scripted (2-6 chars / 15-40 ms) | claude-cli (claude-opus-5-5), 2 turns |
|---|---|---|
| provider emits a delta | 2-6 chars (median 4) every 25-28 ms, ~145 chars/s | **median 17 chars (max 44-46) every 50 ms**, 330-350 chars/s. The CLI itself batches at ~20 Hz; one JSON line per stdout chunk (p95 1, max 2) |
| CLI stdout -> our delta -> publish | - | same tick: 0 deltas (run 2) / 2 (run 1) within 1 ms of the previous one, i.e. nothing is joined on our side |
| publish -> page receives, WebSocket | median 0.8-1.1 ms, p95 < 2.5 ms | median 0.7-1.1 ms |
| publish -> page receives, long polls behind a proxy 200 ms late | 203-404 ms (median ~310): a poll's worth at a time | not run |
| page receives -> character visible (after) | median 270-300 ms, p95 ~340 ms (the reveal runs `tau` = 0.3 s behind; bound 0.8 s) | same mechanism |
| send -> first character | 45-95 ms (ws), 220-460 ms (polls, 200 ms proxy) | **2.9 s and 6.6 s: the model's time to first token** (CLI start to first stdout 250-260 ms; thinking deltas come first) |

Where the lumps and the silence came from:

1. **The transport through the tunnel**: streamed bodies are held back, so the page polled; each poll answer is
   everything since the last one. Old page behind a 200 ms proxy: the prose arrived in **15 updates of median 26
   characters** (max 31), the interface grew in steps of median 31 px (max 120 px).
2. **The CLI's own cadence**: 17 characters every 50 ms even on a perfect transport.
3. **The page pasted every piece as it came** (one React render per event, no pacing).
4. **Nothing was shown before the server answered the send**, and then nothing until the model's first token: old
   page, send -> the person's own message visible: 27-30 ms direct, **227-243 ms behind the 200 ms proxy**; no
   indicator of its own before that.
Not a cause: line / JSON batching in `claudeCliProvider` (there was none; stdout is now read by the `data` event with
the measurement to show it), Nagle (`setNoDelay` is set explicitly now; node had it on).

After (scripted, same cadence; every scenario asserted by the job):

| Scenario | transport chosen | send -> echo + thinking | chars per frame (p50 / p95 / max) | longest time text stood still | per 150 ms (min / p50 / max) |
|---|---|---|---|---|---|
| direct | ws ("live") | 12 ms | 2 / 3 / 20 | 67 ms | 6 / 15 / 26 |
| proxy: bodies held back + Upgrade refused, 200 ms late | poll ("polling"), after the 4 s rule | 6 ms | 2 / 3 / 20 | 228 ms | 1 / 17 / 26 |
| proxy: bodies held back, Upgrade passes (models the quick tunnel), 200 ms late | **ws** | 11 ms | 2 / 3 / 20 | 133 ms | 5 / 14 / 21 |
| claude-cli over ws / through the tunnel-like proxy | ws | 3-5 ms | 2 / 4 / 5 and 3 / 5 / 7 | - | - |

(The 20 is a table's head appearing with its row of dashes: one row at once, by design.) Interface while it is built:
height steps median 3 px, p95 14 px, max 18 px (before: 31 / 120 / 120); nothing on the page stands still for more
than 50-220 ms (polls: a poll's interval). Assertions in the job: echo and indicator <= 100 ms, no text gap > 400 ms,
median <= 4 chars per frame, no 150 ms interval without growth and none above 60 characters.

## Transport: WebSocket (`demo-server/src/server.ts`, `wire.ts`; `demo/src/serverClient.ts`)

Choice: the **`ws` package, 8.23.0 exact** (already in the lockfile through jsdom; `@types/ws` 8.18.1 dev), on
node:http's `upgrade` with `noServer`, no compression. It is bundled into `server.mjs` (the build got a `createRequire`
banner because ws is CommonJS).

- `GET /api/ws`, upgraded. **The token is the first frame** (`{ type: "auth", token }`), never in the URL; without it
  within `wsAuthMs` (3 s) the socket is closed (4401); a wrong token, or any frame before it: an `error` frame and
  4401. **Origin and Host are judged by the same function as every HTTP route** (`allowedRequest`: loopback, or exactly
  `SPROUT_PUBLIC_HOST`), before the upgrade: 403. Another path: 404.
- One socket per viewer carries the scope's events and generate streams, with **the long-poll logs' numbers**:
  `subscribe { scopeId, viewerId, after? }` -> `subscribed { resync, events (the greeting; empty on a resume), next }`,
  then `event { seq, event }` straight from `DemoApp.pollLog(scope)`. `after` the log cannot answer for -> `resync:
  true` and the greeting, as a poll. `generate { id, body }` / `generate-resume { id, streamId, after }` ->
  `generate { id, n, event }` (`n` = the position in the turn's log), `generate-resync`, `generate-error` (429 / 404 /
  ...). A socket reading a turn counts like an attached streamed response (`sockets`): closing it is not a cancel, the
  grace time applies. Stop stays `POST /api/generate/<id>/cancel`; sending stays `POST /api/chat/send` (idempotent by
  `clientMessageId`). Caps unchanged (the same `startTurn`).
- Heartbeat every `wsHeartbeatMs` (20 s): a protocol ping (a socket that did not answer the previous one is
  terminated) and a `beat` frame; the page answers `pong` and takes a socket that got nothing for 50 s for dead.
- Backpressure: a socket with more than `wsMaxBufferedBytes` (4 MiB) unwritten is terminated; it reconnects and
  resumes after its number. Nothing is queued without bound, nothing is skipped. **Not tested** (no deterministic way
  found to fill a loopback socket in a test).
- Page (`TransportChooser`, pure): ws -> (no open + auth + greeting in 3 s) -> streamed fetch -> (no `hello` in 4 s,
  the old rule) -> polls. The first that greets is settled on; a settled one that is lost is retried twice, then the
  choice starts over from ws; with nothing reachable it starts over after a pause. `&transport=ws|stream|poll` forces
  one (`ConnectionOptions.transport` now FORCES; it used to be the starting point). A dropped socket resumes with
  `after=<its last seq>`: no second greeting, duplicates are dropped by number (and are no-ops in `reduceChat`
  anyway). A generate stream over a socket that drops goes on over the next socket (3 s) or by polls of the same id.
  The status line says `· live` (ws or stream) or `· polling`, in its own element so a long model name cannot cut it.
  A page that lost its server now stays "unreachable" until it is live again (it used to flip to "connecting" per try).
- `message-text` events carry `at` (the server's clock) for measuring. `SPROUT_SCRIPTED_CADENCE=2-6:15-40` is the
  scripted provider's default in `main.ts` (`SPROUT_SCRIPTED_DELAY_MS` keeps the old 24-character chunks); the prompt
  "markdown" gets a canned Markdown answer.

## The page: reveal, Markdown, echo (`demo/src/chat/`)

- `reveal.ts` (pure): `RevealScheduler` (rate = max(50 chars/s, backlog / 0.3 s); nothing hidden longer than 0.8 s;
  after the end everything within 250 ms), `safeBoundary` (Intl.Segmenter, or a conservative rule; an unfinished last
  grapheme waits), `skipMarkup` (lines that draw nothing, a table's head with its dashes, a link's address are not
  "typed"). `useReveal.ts` drives it with requestAnimationFrame; React is told only when the visible length changes.
  Only a message this view watched being written is revealed; history, a reload and one-shot answers are whole at once.
- **The interface is not paced by the reveal**: its source goes to the stream handle in `put()` at network pace, as
  before. Its block appears when the prose in front of it is out. While it is built: "building interface…" in the
  frame's label, a thin running line, a skeleton until the first frame, height by a 180 ms transition (`GrowBox`).
- `markdown.ts` / `Markdown.tsx`: the agent's words are CommonMark + GFM (`mdast-util-from-markdown` 2.0.3,
  `mdast-util-gfm` 3.1.0, `micromark-extension-gfm` 3.0.0, exact): headings, bold / italic / strikethrough, nested and
  task lists, tables, quotes, inline code, code blocks with Copy, links that ASK through the page's link bar (http,
  https, mailto only; nothing navigates), images as their description, raw HTML as characters. `healMarkdown` closes
  what the last line left open before every parse, so no `**`, backtick or bracket flashes and no block changes kind.
  A person's message is still plain text (`Prose`).
- Local echo: the person's message and the agent's row with "Thinking" (dots and a shimmer) are drawn in the send
  handler, before the server is asked; they become the log's rows under the same React keys. A failed send takes them
  away and puts the words back. One-shot: "Working on the whole answer", then everything at once, no caret.
- The timeline glides to its end (instant steps per frame, 28 % of the way; never the browser's smooth scroll), stops
  when the reader scrolls up, "Jump to latest" as before. One button: Stop while an answer is written, else Send.
  The composer grows with its text (`field-sizing: content`). Copy on a finished answer.
- `prefers-reduced-motion`: no caret blink, shimmer, running line, height transition or glide. The text is still
  revealed (not checked with an emulated setting).

## The reference (deepseek-ai/chat-demo, MIT, read only) and this page

| | The reference | Here |
|---|---|---|
| Transport | fetch + SSE straight to the API, its own WHATWG SSE decoder | WebSocket first (the tunnel), then SSE, then polls; numbered logs, resume |
| Pacing of text | none: every piece is drawn as it arrives; renders are throttled by their own cost (next render not before 2x the last one's duration, at most 2 s) | a reveal buffer at display rate (above); no throttle by render cost (see NOT DONE) |
| Markdown mid-stream | the whole text is parsed again each render (mdast-util-from-markdown + gfm + math); unfinished markers show as typed until they close; indented code disabled | same parser family, same idea of disabling indented code; plus `healMarkdown` and `skipMarkup` |
| Before the first token | three fading dots | dots + "Thinking", there from the click (before the server answered) |
| Caret | none | a soft caret at the reveal position |
| Scroll | follows within 40 px of the end; only a scroll UP stops it; set at once on every resize | the same rule (64 px; only the reader's own input stops it), as a glide; a pill to come back |
| Composer | Enter / Shift+Enter, IME checked, one send-or-stop button | the same (the IME rule existed); autosize by CSS |
| Reply states | streaming, stopped, error, continue, regenerate, branches | running, done, cancelled, failed; no continue / regenerate / branches |
| Code blocks | Prism highlighting, copy, Mermaid, KaTeX | copy; no highlighting, diagrams or math |

No code was copied from it; the patterns were. (demo/README has the notice.)

## Two review fixes of PR #3 (own commits, before the above)

- `5b56fb8` **one model execution queue**: `pending` counts turns queued or running of BOTH kinds; `busy` is derived
  from it. An action accepted while a message is answered is durably queued and its turn starts after the generate
  ends; a send while anything is queued or running is **refused as before (429)**, not queued (queuing sends would
  need a durable send queue and a Stop for a turn that has not begun). `queue.test.ts` (blocking provider): 4 tests.
- `2bea150` **feeds across logs**: the server's durable file has a `logId` (in `hello` and `messages`); the reducer
  bumps `epoch` when the log is another one or was emptied; `FeedRegistry` drops feeds of messages that are gone
  (their runs cancelled) and all of them on a new epoch; rows are keyed by epoch, so surfaces, guests and coordinators
  of the old log are unmounted. A file from before has no `logId` until its next write (one per process until then).

## Tests (2026-11-16, one worker, through tools/heavy.sh)

demo-server: 14 files, 160 tests, passing; `pnpm -r run typecheck` clean. New: `ws.test.ts` 19 (auth timeout, bad
token, token in the URL ignored, Origin / Host incl. the public host, one frame per delta in order with the poll
log's numbers, resume after a dropped socket: raw and through the page's connection behind a cuttable TCP proxy, text
identical, one provider run; generate over the socket, cap, resume, Stop; heartbeat both ways; the chooser; refused
Upgrade -> stream; refused + buffered -> polls; passed Upgrade + buffered -> ws; a mute socket; forced; cadence),
`reveal.test.ts` 16, `queue.test.ts` 4, `chatPage.test.ts` +4. `pollAdapter.test.ts`: one expectation changed (a
directly reached server is now used over ws, not the stream). Browser: `job-sprout-stream.mjs` ws / poll / tunnel
pass; `job-sprout-chat.mjs` 17 of 17 against the new builds, with four of its checks changed from "at once" to
"within 3-4 s" (the Stop button comes with the server's message, not with the echo; the last words are revealed up
to 250 ms after the end). Real model: 2 turns of the 5 allowed.

## NOT DONE / not good

1. **The first token still takes the model 3-7 s** (CLI spawn per turn + thinking). Only the indicator covers it.
2. In the second real run the model's finished interface **did not run** ("The finished interface could not be run …
   RUNTIME_ERROR"; the preview had drawn). The text streamed fine; the cause was not looked into (step 7 §2 class).
3. The real model's interface button ("What's missing?") worked locally and called no agent, so **an action reply
   was not seen streaming with a real model**; with the scripted provider it is asserted (41 frames of text).
4. Not verified through the real Cloudflare tunnel (none was started): "Upgrade passes, bodies are held back" is this
   job's proxy. The live server was not touched and serves the old build until it is restarted on `dist-next`.
5. No throttle of Markdown renders by their cost: a very long prose answer is parsed again on every revealed frame.
6. Backpressure termination, `prefers-reduced-motion` and the fallback rule without Intl.Segmenter in a real browser:
   by test or by reading only. Firefox / WebKit: not opened.
7. A table's rows before its dashes arrive are hidden, then appear as one row; `[1]`-style brackets at a line's end
   lose their brackets until the next character. Underscore emphasis is not healed.
8. The dev page (`#/dev`) uses the new transports but none of the reveal.

# Notes for the chat demo (the demo's main page is a chat channel)

**Where an older section says something else about the demo PAGE, this section holds.**
The earlier page (one message, one shared surface, the source editor, the samples and the
hostile samples) is unchanged and lives at `#/dev`; everything the older sections say
about it still describes that view.

## What exists

- `demo/src/chat/`: the page. `ChatApp.tsx` (raft-ui shell: left column, channel header,
  one or two viewers), `ChannelView.tsx` (one viewer: its own `ServerConnection`, its own
  copy of the log, timeline, composer), `MessageRow.tsx`, `ChatBlock.tsx` (a message's
  interface: `SproutSurface` in the host frame + the "Details" disclosure), `Prose.tsx`,
  and the logic without a DOM: `chatStore.ts` (the log as a reducer over the server's
  events), `prose.ts` (a message's text split around its fences; paragraphs, lists,
  inline code, bold; nothing else becomes markup), `surfaceFeed.ts` (how a message's
  surface gets its source, per delivery mode), `composer.ts` (keys, why a send is not
  possible, the Streaming preference), `scrollStick.ts`, `errors.ts`.
- `demo/src/Root.tsx`: `#/dev` -> the developer tools (the old `App`, untouched), else
  the chat. The token and `transport=poll` stay in the fragment on both
  (`#/dev&token=...`).
- demo-server: a per-channel message log (below).
- Composed from `@botiverse/raft-ui` 0.102.2: AppShell, Sidebar, PanelHeader,
  MessageList, MessageItem (+ Avatar, Badge), Composer, Switch, Banner, toast,
  EmptyState, Skeleton, Status, Button, InlineCode, the Markdown paragraph / list parts.
  Hand-rolled (raft-ui has none): the typing indicator, the suggestion chips' row (its
  `Button`s), the "Details" disclosure (`<details>`), the small "asked the agent" lines,
  seven inline SVG icons (the demo has no icon package), the agent's pixel avatar.

## Server: the message log (`demo-server/src/app.ts`, `server.ts`, `wire.ts`)

- `host.messages[scopeId]`: `ChatMessage[]`, oldest first, in the SAME file and the same
  atomic write as the state, the outbox and the deliveries. `ChatUserMessage` (actor,
  `clientMessageId`, text) and `ChatAgentMessage` (`turnId`, `cause`, `status`
  queued / running / done / failed / cancelled, `text`, `tools`, `delivery`, `provider`,
  `surface`, `source`, `sourceRevision`, `revises`). `seq` orders; `version` grows with
  every whole-message announcement.
- `POST /api/chat/send { viewerId, scopeId, clientMessageId, text, delivery? }` ->
  `{ userMessage, agentMessage, duplicate }`. It makes the person's message and the
  agent's message in the turn's first file write, then the turn runs detached; its
  readers follow the scope's events. A resend of a `clientMessageId` answers with the
  messages it made (no second turn, no cap spent); the same id with another text is 409
  `ID_REUSED`. The caps are the generate turn's (one turn at a time, turns per hour:
  429 before any message is made) plus `maxMessages` per channel (default 400,
  `SPROUT_MAX_MESSAGES`; nothing is evicted, a full channel refuses with 429).
- `GET /api/chat/messages?scopeId` -> `{ messages }`.
- Events of the scope (SSE and long poll, the existing event log): `messages` (the whole
  log, sent on connect BEFORE `hello` and only when there are messages: a `hello` with
  none before it means "empty"), `message` (one message whole), `message-text`
  (`{ messageId, offset, text }`, "stream" delivery only). A reader that reconnects or
  is answered `resync` gets the log again; a running message's text so far is in it.
- Stop: `POST /api/generate/<agentMessage.turnId>/cancel` (the turn is a generate turn
  with a stream id like any other; it can also be polled). The message ends `cancelled`.
  A chat turn is NOT cancelled as "abandoned" for not being polled; its deadline ends it.
- Restart: a message that was `running` in the file is `failed` ("the server restarted
  while this answer was being written") at the next start; an action's reply is
  delivered again by the existing outbox recovery and REPLACES its message's text.
- Action from a message's interface: when the action is accepted, the reply message
  (`r_<actionId>`, `status: "queued"`, `cause: { kind: "action", messageId, surfaceId,
  action, label, actorId }`) is written in the same commit as the outbox entry. The turn
  sets it running, streams `message-text`, ends it done / failed.

## The architect's ruling on identity, as implemented

- Every answer to a person's message has its OWN surface identity:
  `{ scopeId: <channel>, surfaceId: "ui-<n>", surfaceGeneration: 1, stateSchemaVersion: 1 }`,
  `n` from the persisted turn counter (never reused). Nothing in the chat uses a shared
  demo surface. Tests: two messages -> two surfaces, independent state and revisions.
- A turn's tools are BOUND to the surface the turn is about (`makeTools(..., bound)`):
  `read_state` / `patch_state` for another surface id answer an error and touch nothing.
  This holds for the MCP bridge too (the bridge is the same per-turn tools object). Test:
  an action from message 1 after message 2 exists; a provider that tries message 2's
  surface from message 1's turn is refused, message 2's state is unchanged.
- A new version of the SAME block (the agent's reply to an action carries a complete
  block with that surface's id): the owning message gets `source` and
  `sourceRevision + 1`, the reply gets `revises`; same identity, same saved state. The
  page gives the mounted surface the new source (`source` prop); the block is labelled
  "version 2". `initState` stays create-if-absent (test: a later init with other defaults
  is not accepted and overwrites nothing). Defaults are not merged on render.
- **State schema evolution / migration is NOT supported.** A new version must read the
  same `useSharedState` keys with the same shapes; the system prompt and the action
  turn's text say so to the model. Nothing checks it.
- Replacing a block with another UI and discarding its state (a host action that bumps
  the generation and settles old requests) is NOT implemented; the chat has no such
  control. The guest and the source text cannot cause it.
- The system prompt (`HOST_RULES`) and the chat turn's user text tell the model that
  each reply's interface is a new block with fresh state keyed to that message.

## Streaming on / off (the two ways into the library)

The composer's "Streaming" switch (remembered in `localStorage`, key
`sprout.chat.streaming`) sets `delivery` of the NEXT send; the message carries it, so
every viewer and every reload shows the same.

- "stream": `message-text` deltas; the page appends the block's source to a
  `SourceStream` handle as it arrives (preview frames) and finishes it only on the
  server's `done` message (`finishSource({ length })`).
- "oneshot": the server publishes no deltas; the message shows only "working" until the
  finished message arrives, then all of it at once, and the surface gets the complete
  source through the `source` prop (set + finish in one step, no preview frame).
- "Details" on a block says which ("streamed" / "one-shot") and counts the frames drawn
  while the source arrived: 31 (scripted to-do, 24-character chunks) / 81 and 93 (the
  real model) against exactly 1 for one-shot.
- A finished streamed message met later (a reload, a viewer who joins) is drawn from its
  stored source in one step too; "Details" says so, the tag still says "streamed".
- Stopped / failed before the end: the unfinished text goes to the surface as a
  cancelled / failed stream; the block is a read-only preview and says so in the page's
  own words (`renderProblems`), the message has a short notice.

## The page's rules worth knowing

- Every viewer, the sender included, draws ONLY from the scope's events (the send's own
  answer is merged the same way), so two viewers cannot disagree. The second viewer
  ("Teammate") is a second `ServerConnection` with its own viewer id in the same page.
- One engine (`prepare`) for the page with `budget: { maxGuests: 40 }`; per viewer the
  newest 8 interfaces run by themselves, older ones show "resting ... Open it". Past the
  budget a block shows the library's diagnostic in its frame.
- A block may be 2400 px tall (`maxHeight`; the frame cuts, it does not scroll). 720 px
  cut the real model's packing list above its buttons in the first real run.
- The timeline follows its end only while the reader is there. Only the reader's own
  input (wheel, touch, a key, the scrollbar held) leaves the end: a scroll EVENT alone
  does not, because it also follows every move the page made itself and is read after
  the block has grown again.
- viewer ids are `you-<tab>` / `mate-<tab>`: a message is shown as "Teammate" when its
  actor id starts with `viewer:mate-`. A claim, as everywhere in this demo.

## Tests (2026-11-16, one worker, through tools/heavy.sh)

- `demo-server/tests/chat.test.ts`: 15 (order and events; two surfaces; action bound to
  message 1; tool binding; new source revision keeps state; idempotent resend / 409 /
  cap; restart restores the conversation; a running answer is failed after a kill; Stop;
  not abandoned; one-shot has no deltas; long polls; message cap, validation, token;
  the scripted provider's honest answer; the system prompt).
- `demo-server/tests/chatPage.test.ts`: 22 (the reducer; the split around fences at
  every cut; prose; the feed in both delivery modes, reload, new version, stopped;
  composer keys and reasons; the Streaming preference; the scroll rule; failure wording).
- demo-server in all: 11 files, 117 tests, passing. `pnpm -r run typecheck`: clean.

## Seen in Chromium (`tools/browser/job-sprout-chat.mjs`, screenshots in `chat-check/`)

Scripted provider, 17 of 17 steps: empty state and chips; a streamed answer (preview
while running, Stop offered, ready, > 1 source frames); Streaming off (only "working",
then everything, exactly 1 source frame; the preference kept); message 1's interface
used after message 2 arrived, separate state; action -> "asked the agent" line -> reply
as a new message -> the agent's write in the block; "new version" (same block, state
kept, version 2); second viewer (state both ways, a reader scrolled up by the wheel is
not moved and gets "1 new message"); reload; server killed and restarted (banner,
reconnects by itself with the token file, state back); Stop; the honest scripted answer;
long polls and the hourly cap as a toast; no token; 380 px and 900 px; dark, one and two
viewers; Shift+Enter, focus ring, `#/dev` and back; no console or page errors.

claude-cli (claude-opus-5-5), 4 model turns in two runs: the packing-list chip streamed
(81 / 93 source frames, seen mid-stream as a preview), a one-shot lunch poll (1 source
frame), and in the second run the interface's "Ask Claude for ideas" button -> a reply
message with a categorised list. The first run's action step failed in the JOB (the
button was below the 720 px cut, see above), not in the page; no turn was spent on it.

## NOT DONE / rough edges

1. No conversation memory: each turn sees its own message (or action) only, not earlier
   messages of the channel.
2. A channel is never trimmed: 400 messages, then sends are refused until the server is
   started with a new data directory. No "clear channel".
3. The reply to an action cannot be stopped (only an answer to a message has Stop), and
   its text streams whatever the Streaming switch says (the switch belongs to a send).
4. Each viewer mounts its own surfaces: two viewers of a long channel are 16 guest
   instances. The "resting" rule is by position (newest 8), not by what is on screen.
5. The 429 / 401 / unreachable wordings were seen for: the hourly cap (toast), the
   server down (banner), no token (banner). A WRONG token (401 on connect) is worded
   from the server's message containing "token"; not opened in the browser.
6. The reader-input rule for scrolling was exercised with the wheel only; touch and the
   scrollbar drag are as written.
7. `prefers-reduced-motion`: the typing dots and the chevron stop; "jump to that
   message" scrolls at once. Checked by reading the CSS, not with an emulated setting.
8. Prose is not Markdown: no links, tables, headings (a heading is a bold line), nested
   lists or italics.
9. The developer tools page was not restyled; it gained only a "Back to the chat" line.
10. Bundle (vite 8, this build): `index-*.js` 978 kB (292 kB gzip), `index-*.css`
    395 kB (64 kB gzip): raft-ui through its one barrel, as before.

# Notes for step 7 (architect's must-fix batch: guest entry security first; then DECISIONS-step5 leftovers)

**Where an older section says something else, this section holds.** One commit per item;
each item says what was done, what was tested and what was NOT.

## 1. Guest security: required `__enter`, entry points that cannot be handed over (CONTRACT-step6 H)

**RESOLVED** (source hardening; see "not audited" below: this is not a sandbox proof).

What was wrong:

- `__enter` was optional: without it the script ran with unguarded entry points
  ("if hostEnter is not a function, skip the check").
- The entry wrapper called its inner function with `fn.apply(undefined, arguments)`. A
  program that replaced `Function.prototype.apply` was called with the UNGUARDED inner
  function as its receiver. From a timer it could then call the inner `__dispatch`: the
  handler ran with origin "event" and a shared write left the guest. Reproduced
  (`guestHardening.test.ts`, "the attack is real", against a copy of the script with that
  one line put back).
- Found while auditing, not in the ruling: a call the host interrupts (time budget)
  unwinds in QuickJS WITHOUT running `finally` blocks, so an event handler that never
  returned left `origin === "event"` behind, and agent code that the next host call
  runs outside a render (a `toJSON` of a shared default in `__sharedDefaults`) could
  write shared state. Reproduced the same way ("is real").

What changed (`packages/runtime/src/sandboxRuntime.ts`, `sandbox.ts`, `scripts/build-guest.mjs`):

- The script throws while it is evaluated unless `__log`, `__now` and `__enter` are
  functions. ABI: `requiredBindings`, and `required` per entry point (`__cellStats`,
  `__delta` optional). **`abiVersion` is 2**: a required binding and the signature
  `__enter(name)` are a change of the host contract.
- `__enter(name)`: the guard passes its entry point's name; the web host arms ONE name
  per host call and answers 1 only for it. A refused entry is reported
  (`onDenied("entry", "during <call>", name)`; the session: `EFFECT_SUPPRESSED`, phase
  `engine`, "the program called the host's entry point __dispatch itself ...").
- The wrapper calls `fn(a, b, c, d, e, f)` directly (no `apply` / `call` / `arguments`)
  and sets `origin = "none"` when it starts and when it ends.
- Built-ins the runtime's own logic calls are taken before any program runs and used
  through a captured `Reflect.apply`: `Object.defineProperty` / `freeze` / `is`,
  `hasOwnProperty`, `JSON.parse` / `stringify`, `Array.isArray`, `String`, `Number`,
  `Error`, `Function`, `Proxy`, `Map` and its `get` / `set` / `delete` / `forEach` /
  `size`, `String.prototype.slice` (for the denied detail). `handlers[id]` and the
  stable-handler lookup no longer read through a prototype.
- After evaluating the script EVERY context is verified (`createBlock`): each entry
  point of `GUEST_RUNTIME_INFO.entryPoints` is a function, the required bindings are
  gone from the global, and an entry point that was not armed throws. Failure is
  `GuestAbiError`; `checkGuestRuntime()` does it once without a block.
- `prepare()` (through `quickjsRuntime`) runs that check and compares the sha256 of the
  script it evaluates with `GUEST_RUNTIME_INFO.sha256` (WebCrypto): failure is
  `ConfigurationError`. `Prepared.guestRuntime.digestVerified` says whether the digest
  was computed (false where there is no `crypto.subtle`: then it is only the build's word).

Asset: `dist/guest-runtime.js` **41,320 bytes, sha256
`695fde690b4c1d537ac42a5a61ef07e4162949100506f831b38840504c07d6d3`, version
`0.0.0+695fde690b4c`, abiVersion 2** (was 38,662 / `2fff75ea...` / ABI 1). `GUEST-ABI.md`
regenerated (required column, "what a host verifies"). For Kotlin: `__enter` now takes
the entry's name and is required; the script throws without it.

Audited (every line of `sandboxRuntime.ts` was read for a prototype-looked-up call or a
global looked up at call time, with the question "can a function that sets
`origin = "event"`, or a host function, become the receiver or an argument of something
a program can replace?"):

- The only functions that set `origin = "event"` are the inner `__dispatch`; host
  functions are called directly (`hostShared(json)`, `host(value)`, `hostEnter(name)`).
  After the change neither is ever a receiver or an argument of a looked-up method.
- Callbacks the runtime passes to `Map.prototype.forEach` (sweep, timers) are now
  passed to the captured `forEach` only.
- No `for...of`, spread, destructuring, `Symbol.iterator`, `Promise`, `async` or
  `.bind` in the script (checked by reading and by `grep`); the host runs no promise jobs.

NOT hardened, on purpose, and why it gives no authority (stated, not proven):

- String / Array / RegExp prototype methods on the PROGRAM'S OWN values (`push` on
  output arrays, `slice`, `replace`, `exec`, `charCodeAt`, `indexOf`, `join`, `map`) and
  `Object.prototype` pollution (`for...in`, `toJSON`, index setters on
  `Array.prototype`). A program can thereby change what ITS OWN frame, schedule or
  shared-defaults JSON says, or break its own surface. A frame is a claim: the session
  validates it (epoch, frame revision, kinds, props) and decides effects by the kind of
  call, a second time, independently of the guest's `origin`.
- `Object.keys` / `getPrototypeOf` in `sameDep` were already captured; `Object.is`
  is now too.
- Not checked: the QuickJS engine itself, the wasm boundary, memory limits, `ctx.dump`
  of hostile objects on the host side, timing channels. No fuzzing was done. Kotlin's
  host was not touched or run.

Tests (2026-11-16, one worker, through tools/heavy.sh): runtime `guestHardening` 11 (the
script refuses to start without `__enter`; three weakened scripts and a non-script are
refused by `checkGuestRuntime`; a program that replaces `apply` / `call` / `bind` /
`Map.prototype.get` / `forEach` / `JSON.parse` / `stringify` / `Object.defineProperty` /
`Array.prototype[Symbol.iterator]` / `Reflect.apply` / `Promise`: renders, an honest
click writes, a nested dispatch is refused and reported, a timer cannot become an
event, 0 internal functions were seen; the two "is real" controls; another block before
and after is unaffected; the interrupted handler), `guestAsset` 7 (updated). session
`sessionGuestSecurity` 4 (prepare fails with `ConfigurationError` for a script without
the guard / that leaves `__enter` / without `__tick` / that is not a runtime / with
another digest; the hostile program on a session with a second and a later surface).
Vectors: `session-semantic.json` 23 scenarios (one changed: the refused entry is now
also `EFFECT_SUPPRESSED`; one new: the replaced built-ins). Whole runtime suite 97,
session 277, renderer 46; typecheck 12 projects.

## 2. The preview-time `RUNTIME_ERROR` ("cannot read property 'Symbol.iterator' of null")

**RESOLVED: classified, not a bug of the program or the engine.** Reproduced by
appending the canned sources (`demo-server/src/cannedSources.ts`) one character at a
time (`sessionPreviewDiagnostics.test.ts`).

Cause: the stream compiler completes an unfinished tail so that it parses. A prefix
that ends at `const [n, setN] = ` is completed with `null`, and destructuring `null`
throws exactly that message; one that ends at `useSharedState(` is a call without a key
("key must be a non-empty string"); `ITEMS.filter(` a call without a function ("not a
function"); `ITEMS.filter((item)` an expression `(item)` ("'item' is not defined"). In
the to-do source, one character at a time: 17 such prefixes; `NO_ROOT_COMPONENT` on 81 and `EMPTY_TREE`
on 58 of them are the same kind (no default export yet / the root's `return` has not
arrived). Nothing is committed for such a prefix: the last good picture stays.

Chosen: not to teach the compiler better completions (there is no right value for half
a statement), but to say what these are. `Diagnostic.incomplete?: true` (protocol type
and README) is set by the session on a preview's `COMPILE_ERROR`, `NO_ROOT_COMPONENT`
and `EMPTY_TREE`, and on a preview's `RUNTIME_ERROR` (load / render) **only while the
text so far is not a complete program as it stands** (it does not compile strictly). A
runtime error of a text that is a complete program is the program's own and is NOT
marked, also in a preview. Nothing of a finish is ever marked: final-invalid is not
hidden. `SproutSurface` does not show marked diagnostics while the status is `preview`
(before: it left out `COMPILE_ERROR` and `NO_ROOT_COMPONENT` by code and showed the
runtime errors for a chunk or two); they still reach `onDiagnostics`. The demo's list
labels them "expected: unfinished source".

Cost: one strict compile of the prefix when (and only when) a preview update reported
a runtime error; the answer is kept per text.

Not done: a count / "n expected diagnostics collapsed" line in the surface itself
(15(9): "omitted counts have a details entry"): the host gets every diagnostic through
`onDiagnostics` and the demo lists them; the library's own status line shows no count.

Tests: session `sessionPreviewDiagnostics` 8 (both canned sources at 1 and at 5 / 7
characters per chunk: every preview diagnostic is marked, the finish is `ready` with
none; the cause; a complete program that throws is not marked; a finish that stops half
way and a finished source that throws are final-invalid, unmarked; the last good picture
stays). renderer `surface` 21 (+1: marked diagnostics are not shown while streaming,
reach `onDiagnostics`; the program's own error is shown in the preview and after the
finish). Session suite 285.

## 2b. The long-poll transport: one stream id across transports, resync, cancel (architect's rules)

**RESOLVED in demo-server and the demo page** (no browser, no tunnel, no real model; the
running server was not touched and serves the old build until restarted).

What the code did before, checked first:

- **No mid-generation switch existed.** The page chose its transport at connect time
  (4 s without `hello`), for the life of the page, before any generate. A streamed turn
  had no log, so its id could not be polled (404), and a streamed response that broke
  failed the run.
- A polled turn's log was unbounded, so a poller could not fall behind it. The code
  path for "the log cannot answer" existed anyway and was wrong: `events: []` with
  `next` = head, i.e. the reader would have SKIPPED the lost events silently and gone
  on appending. Unreachable then; reachable as soon as the log is bounded.
- Closing a streamed response aborted the turn at once (that was Stop in stream mode).

What it does now:

- **One stream id, one numbered log, both transports** (`startTurn` in `server.ts`).
  `GET /api/generate/<id>?after=n` answers for a streamed turn's id too: the same events
  at the same positions. A GET never starts a run; the one model run is the POST's.
  `send` drops anything after the terminal event (one terminal event per stream).
- **The log is a ring** (`generateLogEvents`, default 2000). `after` below its floor is
  answered `{ events: [], next, ended, resync }` with `resync = { streamId, provider,
  text, offset, segments, state, length? | reason? | message? }`: `text` is the WHOLE
  answer so far from offset 0 (`offset` = its UTF-16 length, `segments` = the seq of its
  last segment), `state` is `running` / `completed` (+ `length`) / `cancelled` (+
  `reason`) / `error` (+ `message`), all read in the same synchronous step as `next`.
  The model is never run again. **Reading of "full source prefix":** the text is the
  agent's whole ANSWER (prose and fenced block), because that is what segments and
  offsets count; the page's fence parser cuts the source out of it as it always does.
  Dropped `tool` lines are not repeated (display only).
- The page (`ServerModelStream`): a `resync` must continue what was received (else
  `SOURCE_CONFLICT`); the rest is taken from the resync's text, the reorder buffer is
  emptied, the next segment is `segments + 1`; `completed` finishes only at the stated
  length; `cancelled` / `error` end the run as an error. Nothing is appended behind a hole.
- **Exactly once across overlapping connections**: segments were already placed by seq
  and offset. Two things were added for overlap: a segment may arrive before `start`,
  and a `done` that arrives before the segments in front of it WAITS for them (it used
  to fail the run). After the run's one terminal state nothing is taken.
- **Switch without a second run** (`ServerConnection.generate`): a streamed response that
  ends or breaks before the terminal event is continued by `pollStream(id, position)`
  on the same id. On the server a closed streamed response is no longer a cancel: the
  turn goes on for `streamGraceMs` (default 5 s) waiting for a first poll, then is
  cancelled as `abandoned`.
- **Stop is explicit**: aborting the page's run posts `POST /api/generate/<id>/cancel`
  in BOTH transports (stream mode used to just close the response). `cancelled`
  (`stop` / `abandoned`) is never `done`. What the turn committed before it (a
  `patch_state`) stays committed at its revision; nothing presents it as rolled back.

Consequences to know: a tab closed in the middle of a streamed generate keeps the model
running up to 5 s (before: stopped at once), and the one-turn lock is held that long. A
Stop pressed before the `start` event arrived closes the response and posts the cancel
as soon as the id is known; if the response is already gone the turn ends by the grace
time. The page still decides poll-for-the-whole-page only at connect; what was added is
the resume of ONE broken stream, not a detector for "this streamed generate is being
held back" (still open from 6c).

Tests (demo-server 76 = 64 + `transportSwitch` 12, real HTTP, scripted provider, a
provider wrapper that counts runs and aborts): a streamed turn's id polled during and
after (same events, same positions, 1 run); (i) streamed + poller overlapping with the
poller ahead and behind, then the whole stream once more: source once, one `done`, 1
run; (i) two pollers, answers of 5 and 7 events swapped pairwise, alternated and one
repeated, the `done` answer before the one in front of it: once, one `done`, 1 run;
the page's connection through a proxy that cuts the streamed response: whole source, 1
run, 0 aborts, one turn recorded; closed with no poll: `cancelled: abandoned` after the
grace time; a poll inside the grace time: runs to `done`; (ii) ring of 8, a reader away
for 20+ events: resync `running`, then the page's own poll loop, final source identical
to `TODO_SOURCE`; resync `completed` (and a reader holding other text: `SOURCE_CONFLICT`;
a wrong length completes nothing); resync `cancelled`; (iii) late answers, segments,
`done` and a `completed` resync after Stop are ignored; a server-cancelled run ends
once; Stop of a streamed turn through the real connection: `cancelled: stop`, provider
aborted, and the `patch_state` the turn made before it is still the state at revision 2
(engine and `GET /api/state`). `poll.test.ts`: one expectation changed (a streamed
turn's id is now pollable).

Not done: the surface's own "cancelled" state (that is item 5, the library's stream
handle); a digest of the resync text; durable logs (memory only, as before); the
browser job has no poll or switch run.

## 3. Item 4: `controlledProps`; a controlled value that does not fit refuses the frame; Input 4000 both ways

**RESOLVED** (web; Kotlin has the data and the vectors, no implementation was touched).

- **Protocol**: `ComponentSpec.controlledProps?: string[]` (type, `genui.catalog.v1`
  schema, README). `Diagnostic.field?: string` (the prop a diagnostic is about).
- **Validator**: a controlled prop on the wire that does not fit its schema throws the
  frame out as a whole: `LIMIT_EXCEEDED` for a text over its limit or a number out of
  range, `INVALID_FRAME` for anything else, one diagnostic with `nodeId` and `field`
  ("<Input>: the controlled value "value" is 5000 characters, the limit is 4000; the
  frame is refused"). It is no longer dropped (which made the field uncontrolled). A
  prop that is NOT declared controlled is dropped with `PROP_DROPPED` as before, never
  shortened. Leaving a controlled prop out stays legal (the component's contract:
  raft-ui `Input` is then an uncontrolled field, `Checkbox` / `Switch` are off, `Tabs`
  shows `defaultValue`).
- **One limit for both directions**: `eventTextLimit(catalog, g, t)` = the smallest
  `max` of the component's controlled string props, else `MAX_EVENT_STRING_CHARS`;
  `checkHandlerArguments(kind, args, textLimit)`; the session passes it. So a host that
  tightens `Input.value` tightens its change event with it; nothing is written twice.
  `capabilityManifest(...).eventTextLimits` lists the components whose limit is not the
  protocol's (`{ Input: 4000, Tabs: 80 }` for raft-ui).
- **raft-ui catalog `0.102.2+2`** (a prop change is a new exact version): `Input.value`
  `str(4000)` (was 2000 against a 4000 event), `controlledProps` on `Input`, `Checkbox`,
  `Switch`, `Tabs`. `Tabs` `valueChange` is thereby bounded by 80 (was 4000).
  `test-fixtures/prototypeCatalog.ts` follows (a test holds the two equal).
- **Session**: nothing new was needed for the refusal: a rejected frame already leaves
  the old picture, inert, reason `frame-rejected`, until a later valid frame. A finished
  source whose first frame is refused is `final-invalid`.
- **Renderer**: a dispatch whose frame was refused answers "not delivered" to the field,
  so `useTextInputGuard` keeps the typed text as the native draft (`unsent`) instead of
  React setting the field back to the old picture's value. Over-limit typed text was
  already kept and not sent (`INVALID_EVENT`); it is still never cut and there is no
  `maxLength`. raft-ui's `Input` now says so at the field (`data-sprout-field-note`).

Chosen where the ruling left room: (1) which code: "over a limit" = `LIMIT_EXCEEDED`
only for string length and number range; a wrong type, a bad enum etc. = `INVALID_FRAME`.
(2) the event limit is taken from ALL controlled string props (smallest), not from a
declared prop-to-event pairing: no component here has two. (3) "show the limit ahead":
the note appears when a text was refused, not as a live counter while typing. NOT DONE:
a counter before the limit is reached; the agent guide does not print the number;
web-open `<input value>` (not a catalog component) has no controlled rule: its `value`
attribute follows the open-mode attribute limits as before.
Known consequence: a guest that itself builds an over-limit value from shared state
keeps getting its frames refused (the block stays read-only with the field diagnostic)
until the state or the source changes; the write that caused it was a legal write.

Tests: `protocol/vectors/controlled.json` (hand-derived, own small catalog with limit
4: 9 frames, 8 events, astral characters counted as one) interpreted by validator
`controlled` 18; session `sessionControlled` 4 (4000 astral code points pass both ways,
4001 neither; the refused frame: `LIMIT_EXCEEDED`, `field`, old picture identical and
read-only; `checked="yes"` on a finished source: final-invalid); renderer `input` 9 (+1:
the field keeps the 150 typed characters when the guest's doubled value is refused; one
changed: the event limit of the test Input is its 200); raft-ui `catalog` + `render` 23
(+2). Suites: validator 248, session 289, renderer 48, protocol 16, compiler 114,
demo-server 76; typecheck 12 projects.

## 4. Item 15(8), library: no host adapter = no external capability; an ephemeral adapter is labelled

**RESOLVED.**

- **Session**: `SurfaceOptions.adapters?: { state?, action?, navigation? }`. `false` =
  the host executes no such effect: a shared write in an event handler is
  `UNSUPPORTED_CAPABILITY` (phase `state`), the guest's value is taken back, nothing is
  pending; no `initState` is emitted (one `UNSUPPORTED_CAPABILITY` per finished source
  that names the keys); `raft.reply` / `raft.openLink` are `UNSUPPORTED_CAPABILITY`
  (phase `action`) and no effect is emitted; `capabilities()` says false. Local state,
  timers and rendering are untouched.
- **`SproutSurface`**: the in-memory "state of the mount, every proposal accepted" and
  the "unhandled" action answer are GONE. It passes `adapters` from which functions the
  host gave (`proposeState`, `emitAction`, `openLink`); adding or removing one makes a
  new surface. A blocked save / action shows in the block's status line
  (`UNSUPPORTED_CAPABILITY` of phase state / action joined the shown problems); a link
  of the tree without `openLink` reports it too.
- **`createEphemeralState(initial?)`** (`renderer-react/src/ephemeralState.ts`, exported):
  the explicit this-window store, `ephemeral: true`. A surface whose host has that mark
  shows `data-sprout-ephemeral-note` ("Only in this window: what you change here is not
  saved and not shared.") outside the content box; `renderEphemeralNote` may word it but
  cannot remove it. It is a state adapter only: actions stay unsupported.
- **Demo**: `offlineAdapters` (refusing adapters of the page's own) removed; without a
  server the page passes no state / action adapter and the library refuses.

**Chosen where the ruling was unclear:** in the SESSION the default of `adapters` stays
"all present". The session hands effects to its caller as data and cannot see whether
they are executed; making "absent" the default there would turn every existing caller
(and the Kotlin-side vectors) silent. So "default unavailable" holds where the adapter's
absence is observable: in `SproutSurface`. A direct caller of the session that executes
nothing must pass `adapters: { ... false }`. Say if the session's default should flip.

Not done: `subscribeState` without `proposeState` is not refused (it only applies
snapshots); the ephemeral label is English unless the host words it.

Tests: session `sessionCapabilities` 6 (+2: no adapters; one adapter of three, and the
default); renderer `host` (+1, 1 rewritten: no adapter: no effect, no made-up receipt,
visible problem, local state works, link reports; the ephemeral adapter: 40 writes
answered, label present, not removable, wording hook, initial state); `input` one test
now passes the ephemeral adapter. Suites: session 291, renderer 49, raft-ui 23,
demo-server 76; typecheck 12 projects.

## 5. Item 15(2), library: the stream handle has cancelled / error; nothing late finishes anything

**RESOLVED** in the session, the renderer's handle and the demo page (not run in a browser).

- **Session**: `abandonSource({ revision, state: "cancelled" | "error", message? })`.
  Terminal for the unfinished revision: `status` is `cancelled` / `error` (two new
  `SurfaceStatus` values), the last preview stays as a picture with `inert` and the new
  `inertReason` `source-cancelled` / `source-error`, no timer runs, a receipt draws
  nothing, nothing leaves. New diagnostic code **`SOURCE_ABANDONED`** (protocol list,
  tree schema enum, README): once at the abandon (with the reason), and for every
  `appendSource` / `finishSource` / `setSource` of that revision afterwards, which
  change nothing: a late completion can never finish it. A finished revision cannot be
  abandoned and an abandon that names another revision is `SOURCE_STALE`: a late cancel
  of an old stream does not end a new one. A new revision starts normally.
- **Handle** (`createSourceStream`): `cancel(message?)`, `fail(message)`, `state`
  (`open` / `finished` / `cancelled` / `error`), `message`, events `cancelled` / `error`.
  After the end the handle takes no text and `finishSource` finishes nothing. **`start()`**
  = `reset()` + a writer BOUND to the new revision (`SourceRun`): once the handle moved
  on or the revision ended, the old writer's `appendSource` / `finishSource` / `cancel`
  / `fail` do nothing and return false. That is the "late event of an old run" rule,
  in the library instead of in each host.
- **`SproutSurface`**: feeds `cancelled` / `error` to `abandonSource` (call kind
  `abandon`); a surface that mounts after the end shows the ended preview;
  `data-sprout-status="cancelled" | "error"`, `data-sprout-inert`, no preview note, no
  `data-sprout-streaming`; the status line says "Generation was stopped. What is shown is
  an unfinished preview, not the finished block ..." (or "... failed ...", or "... before
  anything could be shown") plus the reason (`SOURCE_ABANDONED` is a shown problem).
- **EOF is not a completion**: nothing in the library finishes a source but
  `finishSource`; the test pushes the complete text and ends the transport, and the
  block stays `preview` until the adapter calls `fail`.
- **Demo, duplicated logic removed**: `useSourceInput` writes through `stream.start()`
  (its own `mine()` revision check is gone), Stop = `run.cancel()` on the transport and
  `writer.cancel()`, a transport error = `writer.fail(message)`, the server's `cancelled`
  event = `ModelStreamEvents.onCancelled` -> `writer.cancel(reason)` (new, optional;
  without it `onError` as before). The page's own "Cancelled ..." / "The stream failed
  ..." banners and phases are gone: the block says it. **For the browser job:**
  `data-testid="phase-note"` now only has `data-phase="idle" | "streaming"`; the
  cancelled / failed state is `data-sprout-status` on the block.

One hand-derived vector was wrong when written: a prefix of which nothing can be drawn
has status `preview` (the source is arriving), not `empty`; the vector was corrected to
the type's documented meaning before it was kept.

Not done (15(2) leftovers, unchanged): reconnect / resume in the LIBRARY (the demo's
connection resumes a broken streamed response by polls, item 2b); a bounded source store
for late mounts beyond the handle's one revision; digest verification stays "unchecked
unless the host gives `host.digest`".

Tests: session `sessionAbandon` 3; `session-semantic.json` +2 scenarios (new steps
`abandon`, `append`; 25 scenarios); renderer `surface` +4 (cancel; EOF is not a finish,
fail; a late completion of an old run; late mount and cancelled-before-anything).
Suites: session 296, renderer 53, protocol 16, demo-server 76, raft-ui 23; typecheck 12.

## 6. Item 7: an empty completion tree keeps the earlier picture as an OLD preview; read-only when the handler table changed

**RESOLVED.**

Before: a preview whose completion rendered an empty tree (the text is not a complete
program) reported `EMPTY_TREE` and treated the kept picture like a rejected frame:
always inert, reason `frame-rejected`, and nothing said that it was an OLDER preview.

Now (`session/src/surface.ts`, `show` and `runPreview`):

- `FrameResult.stalePreview` (status `preview` only): the tree the host holds is of an
  earlier text of this revision; the newest preview update ran the guest and drew
  nothing. It is not reported as a frame (`changed: false`, `frame: null`) and not as a
  committed empty one. It ends with the next committed frame, a new revision or the
  finish. It is set for both ways an update draws nothing: the empty completion tree
  (the ruling's case) and a completion that fails to load or render.
- **Read-only exactly when the table changed.** After an empty completion tree the guest
  HAS rendered, so its handler table is that (empty) tree's: a picture that has any
  event binding becomes inert with the new `InertReason` **`stale-preview`** and its
  events are refused (`STALE_EVENT`), not delivered to whatever now has that id. A
  picture without any binding stays as it is (nothing to protect), only marked. After a
  FAILED render the guest keeps the table of its last good render (`handlers` is only
  replaced on success; read in `sandboxRuntime.ts`), so the picture still responds and
  is only marked. The session does not ask the guest whether the table changed: it
  uses these two facts about the guest runtime.
- A legal empty tree of a complete program is still committed (unchanged), and
  `NO_ROOT_COMPONENT` is still a different thing from it.
- Renderer: `data-sprout-stale-preview` on the frame; when inert, the status line says
  "Still being generated. What is shown is an earlier preview and does not respond until
  the next one is drawn."

Tests: session `sessionStalePreview` 4 (empty completion after a picture with a handler:
marked, read-only, click refused, next frame ends both; a picture without handlers:
marked, not inert; a failed finish is final-invalid, not stale; a failing completion:
marked, still responds, the click reaches its own handler); vector
`session-semantic.json` +1 (26 scenarios; `expect.inertReason`, `expect.stalePreview`);
renderer `surface` +1. Suites: session 301, renderer 54; typecheck 12.

Not done: the stale mark is not shown as a separate note when the picture still responds
(only the attribute); with `coalescePerFrame` the mark comes with the deferred result.

## 7. Item 5 in the session: uncertain, the same-id retry, the revision fence; the coordinator interface

**Partly done.** Done: the session's own queue has the uncertain state, the retry entry
and the fence exactly as ruled, with vectors for with / without the fence. NOT done: the
session delegating to ONE host coordinator (the interface is written, not wired), and
the demo's adapter using any of it.

- **Uncertain** (`StateReceipt` `{ type: "uncertain", operationId, reason? }`, given by
  the host when its transport has no answer: its deadline, a lost connection, a 5xx; the
  session has no timer for it). The request stays THE one that is out. Its id, its
  expected revision and its body as sent are kept in `SharedState.out` (also when its
  overlay is withdrawn later). Nothing else is sent; later writes are shown and wait
  (bounded by `maxPendingOperations`, then `STATE_QUEUE_FULL`); nothing is reported as
  saved. New code **`STATE_UNCERTAIN`** (list, schema, README) on every such receipt;
  `FrameResult.uncertain` on every result while it lasts; `surface.uncertainOperation()`.
- **Retry entry**: `surface.retryState()` emits the same `proposeState` effect again:
  same `operationId`, same `baseRevision`, same operations. Never a new id, never a
  recomputed body (the test withdraws the overlay first and the retry still carries the
  body of the first send). `attempts` counts. No automatic retry and no backoff in the
  session: that is the host's policy (CONTRACT E).
- **Fence**, only with `SurfaceOptions.stateGuarantees.revisionFence: true` (the host's
  declaration that every write is one monotonic compare-and-set on the revision and a
  repeated id is never executed twice): a confirmed state (a snapshot, or the state an
  action committed) whose revision is STRICTLY greater than the unanswered request's
  expected revision releases it. Its overlays were already withdrawn by that snapshot
  (`STATE_CONFLICT`, handed back as drafts), new interactions go out from the new base,
  and the old request's late receipt is reconciled only: no diagnostic, nothing moves
  back, no old value returns (a state that really is newer is taken like any confirmed
  one). Released ids are remembered (32). Without the declaration nothing changes: the
  request blocks until its own answer; no local timeout releases it.
- **Renderer**: `data-sprout-uncertain` in the block's status line with a "Try again"
  button (`data-sprout-retry`) that calls `retryState()`; `renderUncertain` for a host's
  own notice. `STATE_UNCERTAIN` is a shown problem.
- **Coordinator interface** (`packages/session/src/coordinator.ts`, exported):
  `StateCoordinator` (`proposeOperations(intent)` -> sent / queued / refused, `view()`
  with `shown` and per-request state incl. uncertain, `subscribe`, `retry`,
  `revisionFence`), `StateIntent`, `CoordinatorView`, `CoordinatorChange`. **For Kate
  (state-action, not touched):** v7 lacks (1) a batch entry with one id for
  `operations[]`, (2) the sent / queued answer, (3) a view with the shown state and the
  per-request state including uncertain + `retry(operationId)`, (4) ordered change
  events with the dropped batches' bodies, (5) own-commit echo reduced like `accepted`,
  (6) the fence as an option that is off unless the host declares the guarantee. The
  list is also in the file (`STATE_COORDINATOR_REQUIREMENTS`).

**Where the contract and the code still differ (honest):** CONTRACT-step6 A says one
client state machine per mounted surface, the session delegating to it. The session
does NOT delegate yet: its queue is the one that decides what is sent, and a host that
also runs `ClientStateSession` still holds a second overlay (as in step 6b). What was
done is to make the session's queue behave as the contract asks and to fix the interface
both sides can meet. Wiring it needs the six points above in the package.

Chosen: (1) the fence also applies to a request that is out but not (yet) reported
uncertain: the ruling's argument does not depend on a timeout having passed. (2) A
snapshot that is the surface's own write coming back is still treated as "from
elsewhere" (overlays withdrawn, `STATE_CONFLICT`): the session has no commit cause to
tell it by, and CONTRACT B forbids guessing by content. A host should answer its own
write with `accepted`, or filter its echo, until the coordinator does K2.

Not done: `initState` and `emitAction` have no uncertain state (the host repeats an
initialisation itself; an action without an answer stays in `pendingRequests`);
`getRequestStatus`; the demo adapter still repeats an unanswered request by itself for
ever instead of answering `uncertain` after a deadline.

Tests: vectors `session-semantic.json` +4 (30 scenarios; new step `retry`, new
`expect.uncertain`, `options.stateGuarantees`): no answer + retry + receipt; WITHOUT the
fence a newer snapshot releases nothing; WITH it the snapshot releases and the late
accepted receipt is reconciled; a snapshot of the same revision releases nothing. All
four were written from the ruling before they were run and passed unchanged. session
`sessionUncertain` 2; renderer `host` +1 (notice, wait, retry = identical effect, next
write under a new id). Suites: session 307, renderer 55, protocol 16, demo-server 76.

## 8. Items 8 / 11 / 15(11): the resolver's answer is checked; inline pictures are verified; guest classes are namespaced

**RESOLVED in the validator (web)**, with the limits stated below. No browser network
panel was looked at (ruling 11 asks for that evidence: still missing).

- **`validator/src/resources.ts`** (new). `checkResolvedResource(answer, kind, policy)`:
  what the host's resolver returned is let into a tree only as `https:` without
  credentials (inside `policy.origins` when the host lists origins); `http:` only for an
  origin in `policy.httpOrigins`; `blob:` only when `policy.ownsBlob(url)` says the host
  minted it for this surface; `data:` only as a bounded inline picture and only for an
  image. Refused: `file:`, `javascript:`, any other scheme, a relative or
  protocol-relative path, a user name / password, white space or control characters,
  anything that is not a string. `guestResourceUrl(text, policy)`: what the GUEST wrote
  is shown to the resolver only as an absolute http(s) URL without credentials; a
  relative path only with `policy.resourceBase`, resolved against THAT base (never the
  page's URL) and only while it stays under the base's directory (`../` out of it, an
  absolute path, `//host` are refused).
- **Inline pictures** (`inlineImage`): no longer "anything behind `data:image/`". Base64
  PNG / JPEG / WebP of at most 8000 characters whose bytes carry the declared type's
  signature, that are not animated (no APNG `acTL`, no WebP `ANIM` / animation flag),
  and whose DECLARED size is readable and at most 2048 on a side and 1,048,576 pixels
  (`MAX_INLINE_IMAGE_SIDE`, `MAX_INLINE_IMAGE_PIXELS`). So `data:image/svg+xml`, GIF,
  mislabelled bytes and a tiny PNG that declares 30000 x 30000 are refused, in `src`,
  in a resolver's answer, and in CSS `url()` (inline style and `<style>`).
  **This is a header check, not a decode**: it bounds what a decoder is asked to
  allocate; it does not prove the rest of the file is well formed, and it is not the
  "trusted decode preparation" of ruling 8 in full. The limit is not yet counted
  against a frame / resource total.
- **srcSet**: each candidate is its own remote resource; one refused candidate (by the
  resolver OR by the checks) makes the whole picture its alt text, as before; an inline
  `data:` candidate in a list is refused.
- **Classes (15(11))**: in `web-open/1` a guest `class` / `className` token becomes
  `<idPrefix>c-<name>` on the element and in the selectors of the guest's own `<style>`
  (compound selectors, `:not(...)`, inside `@media`), so the guest styles its own
  classes and can neither be selected by nor select the host's global CSS. A class the
  host PUBLISHES (`publicClasses: { btn: "host-button" }`) is emitted as the host's
  class. Tokens that are not class names are left out (at most 32 are kept). An
  attribute selector on `class` in guest CSS is left as written and matches nothing of
  the guest's. `portable/1` has no `className` at all (unchanged); catalog components
  never took one.
- **Where the host says it**: `ValidateOptions.resourcePolicy` / `.publicClasses`;
  `SurfaceHost.resourcePolicy` / `.publicClasses`; `SproutHostAdapters.resourcePolicy` /
  `.publicClasses` (read when the surface is made). Agent guide: two sentences changed.

**Breaking for a host:** a resolver that returned `http:`, `blob:`, a relative path or
an SVG data URL now gets `RESOURCE_BLOCKED` until the policy allows it; guest
`className="x"` no longer picks up a host class `x`; `data:image/svg+xml` in `src` is
blocked.

Chosen: (1) `origins` restricts https answers only when the host gives the list
("out-of-scope targets" needs a scope to be defined; without one the resolver's own
choice of https origin stands). (2) The same inline rule for a resolver's `data:`
answer as for the guest's. (3) The namespace is `<idPrefix>c-`, not the bare prefix, so
a guest class `scope` cannot be the block's own scope class.

Not done: a reason in the `RESOURCE_BLOCKED` message (it still says "would load a
resource the host did not allow" whichever check refused); asynchronous preparation
of resources (the resolver is still asked synchronously while a frame is validated);
the network-panel evidence; a decode; `<a href>` navigation is unchanged (it never went
through the resolver).

Two of the EXISTING vector / test expectations were wrong under the rulings and were
changed, not the code: `data:image/png;base64,AAAA` (not a PNG) is now a real 1 x 1
PNG in `open.json`, `resources-semantic.json` and three tests; `className: "card"` in
`open.json`'s expected tree is `t-c-card`.

Tests: `resources-semantic.json` +9 cases (23), all written from the rulings before they
were run and passed unchanged (answer schemes; credentials and http; blob and origins;
the inline set incl. the 30000 x 30000 PNG; srcSet; relative with and without a base;
classes with a published one); validator `resources` 10 (the functions, incl. JPEG and
WebP sizes, animated files, the page URL never a base, class selectors); renderer `host`
+1 (the policy and the published classes through `SproutSurface`). Suites: validator
267, session 307, renderer 56, raft-ui 23, protocol 16, demo-server 76; typecheck 12.

## 9. reducedMotion (the ruling's minimal design)

**RESOLVED for the managed paths, in Node / jsdom only.** The ruling asks for browser
evidence (the switch changing live, rAF / CSS / SMIL paused, the static path usable,
hide and return): NOT produced here (no browser was started). The CSS-layer argument
below is from the cascade specification and was not observed in a browser.

- **Guest** (the asset changed again): `requestAnimationFrame` is THE pausable animation
  queue. `__motion(reduce)` (new entry, optional: a host that never calls it runs without
  reduction; **`abiVersion` stays 2**, the addition breaks no host) sets the policy. While
  reduced, frame callbacks stay in the table and are not run; `__schedule` / `__tick`
  report no pending frame for them, so the host arms nothing; nothing is counted and
  nothing is replayed: when motion returns each waiting callback runs once. Hidden /
  background was already "no tick at all". `setTimeout` / `setInterval` are untouched.
  **`useReducedMotion()`** (global and on `React`) returns the policy; `__motion` returns
  a frame when the policy changed, so the static pose is drawn in the same call. In the
  ABI's hook list and capability table (`implemented`).
  **Asset now: 42,811 bytes, sha256
  `2cad9da79d23c6d3b9e4695d19b01202d8dd55be380684abe80ac8dd5339e67b`, version
  `0.0.0+2cad9da79d23`, abiVersion 2** (item 1's was 41,320 / `695fde69...`).
- **Session**: `Visibility.reducedMotion` is the host's trusted policy
  (`setVisibility({ reducedMotion })`); a change tells the guest and commits its frame
  as a render (no effect leaves, shared state is not touched); every NEW guest instance
  (a new revision, the candidate of a finish) is told before its first render.
  `capabilities().reducedMotion` is true.
- **Renderer**: `SproutSurface` `reducedMotion?: boolean` (the host's setting) else the
  platform's (`environment.prefersReducedMotion` / `onReducedMotionChange`; the browser
  environment reads `matchMedia("(prefers-reduced-motion: reduce)")` and follows it).
  Under reduction: `data-sprout-reduced-motion` on the tree root; the host rule
  `animation: none !important; transition: none !important; scroll-behavior: auto
  !important` for everything inside, in the cascade layer `sprout-host`, which is
  declared BEFORE `sprout-guest`; every guest `<style>` text is always wrapped in
  `@layer sprout-guest { ... }` (a layer the guest declares is a sub-layer of it). For
  `!important` an earlier layer beats a later one and a layered rule an unlayered one,
  and guest inline styles are normal declarations: no guest class, selector or
  `!important` can switch the host's rule off. SVG SMIL elements (`animate`,
  `animateMotion`, `animateTransform`, `animateColor`, `set`) are not drawn at all under
  reduction: the drawing shows its base values. Ordinary state updates still draw.
- Agent guide: one sentence on `useReducedMotion()`.

What this does NOT cover (and the manifest should say so): a program that changes its
picture from `setInterval`; catalog components' own animations (raft-ui's are its own
matter; nothing was added there); `<video autoplay>`, animated images, the Web
Animations API (not reachable from a guest); a host stylesheet that puts its own
`!important` animation in a layer declared before `sprout-host`.

Chosen: the session does not pass the policy at `createSurface`; a host sets it with
`setVisibility` (the renderer does, in the same commit as the mount). The unlayered
styles of the host page inside the block lose to the host's motion rule too (intended:
the override is "above" everything in the block).

Tests: session `sessionMotion` 3 (pause, no replay, interval goes on, an event still
saves, the hook's value in the same call; reduced before the source and across the
finish's new instance; hidden vs reduced); vector `session-semantic.json` +1 (31
scenarios); renderer `surface` +3 (the layers and the wrapped guest style; the
platform's preference followed live: hook, attribute, SMIL; the host's setting wins);
runtime `guestAsset` updated (the entry, the hook, the capability). Suites: runtime 97,
session 311, renderer 59, raft-ui 23, protocol 16, demo-server 76; typecheck 12.

## 10. Small leftovers: the outbox on disk, the access token file, `maxRecords`

**Done**, with one limit named.

- **Outbox** (`demo-server/src/app.ts`, `engineSnapshot`): an action's outbox entry is
  left out of the durable file only when its delivery receipt (status `done` / `failed`
  in `host.deliveries`) was ALREADY written by an earlier durable commit: never in the
  write that records the receipt, never while it is queued or running. A crash between
  delivery and receipt keeps the entry and it is delivered again. The idempotency
  record (engine) and the delivery receipt stay, so a repeated request id after the
  entry is gone, and after a restart, is still the old request and wakes nobody.
  **Limit:** `AuthoritativeStateEngine` has no call to drop an outbox entry, so the
  entry is filtered out of the snapshot text when the file is written and the engine's
  in-memory list only shrinks at the next start (it is rebuilt from the file). While
  the process runs, each write with settled entries parses and re-serialises the engine
  snapshot once. For Kate: an `acknowledgeOutbox(actionId)` on the engine would remove
  both. `DemoApp.outboxOnDisk()` reads the count from the last written file.
- **`SPROUT_ACCESS_TOKEN_FILE`** (`src/accessToken.ts`): the token is read from that
  file, so it is the same after a restart. It must be a regular file (no link), owned by
  the server's user, with no group / other permission (0600 or stricter), holding 32 to
  256 characters of `A-Z a-z 0-9 _ -`; otherwise the server does not start. A file that
  does not exist is made exclusively with mode 0600 and 32 random bytes. The token is
  then NOT printed (the log names the file); no error message contains it.
- **`SPROUT_MAX_RECORDS`** (default 20000) -> `AppOptions.maxRecords`.

Tests: demo-server `leftovers` 4 (the entry through queued / running / the receipt's
write / the next write; restart: nothing delivered again, the old id is the old
request, another body under it is refused; the crash before the receipt; the token file:
made, kept, modes 0644 / 0640 / 0604 / 0660 refused, 0400 taken, a link, a directory and
a short content refused, no message with the content). demo-server 80.

## Step 7: what is still NOT DONE (for the next step)

1. The session does not delegate to ONE state coordinator (item 7): interface written,
   six things needed from `@sprout-ui/state-action`, the demo adapter not moved to
   `uncertain` / `retryState`.
2. Browser evidence for: reducedMotion (live switch, rAF / CSS layers / SMIL), the
   resource rules in the network panel, the stream's cancelled state and the transport
   switch in the page, the stale-preview and uncertain notices. Nothing of step 7 was
   opened in a browser; the running demo server still serves the build from before it.
3. Kotlin: abiVersion 2 (`__enter(name)` required, `__motion`, `useReducedMotion`),
   `controlledProps`, the new codes (`SOURCE_ABANDONED`, `STATE_UNCERTAIN`), statuses
   (`cancelled`, `error`), inert reasons, `Diagnostic.incomplete` / `.field`: data and
   vectors exist, no Kotlin code was touched or run.
4. Item 4: a live counter before the limit; web-open `<input value>` has no controlled rule.
5. Items 8 / 11: a real decode and a resource budget per frame; asynchronous resource
   preparation; the reason in `RESOURCE_BLOCKED`.
6. 15(9) (a count / details entry for collapsed diagnostics in the surface), 15(12),
   15(13), 10, 14, colour interpolation, a real-layout check of the inline text flow:
   not started in this step.
7. `initState` and `emitAction` have no uncertain state; no `getRequestStatus`.

# Notes for step 7b (step 7 opened in Chromium; two fixes from the architect's review of 51fd54e)

**Where step 7 above says "not run in a browser", this section holds.**

## The loop in Chromium (2026-11-16)

Job: `tools/browser/job-sprout-loop.mjs <repo> <outDir> [scripted|claude-cli] [prompt]
[--server=<server.mjs>] [--static=<dir>] [--only=h,i,...]`, run only through
`run-browser-job.sh`. Built beside the served build: `node scripts/build.mjs --outdir
dist-next` (new option) in `demo-server`, `vite build --outDir dist-next` in `demo`.
Screenshots and the run logs: `../loop-check-7/`. Last full scripted run: 18 of 18.

| Check | Result (scripted provider unless said) |
|---|---|
| (a)-(g), looks | pass. (g) changed: without a token the LIBRARY refuses (`UNSUPPORTED_CAPABILITY` in the block's own status line, no ephemeral note); the page's log no longer has the line |
| (b) also | every `NO_ROOT_COMPONENT` / `EMPTY_TREE` of the stream is listed "expected: unfinished source", none is shown in the block while it streams; `data-sprout-stale-preview` and `inert: source-replaced` were seen on the way |
| (h1) `#token=...&transport=poll` | pass: Connected, "polling", generate (64 polls), a click reaches reader B and a streaming page, action -> agent -> reply; no streamed request was made |
| (h2) a buffering reverse proxy in front | pass: "Connecting..." for 4 s, then Connected and "polling" by itself; the streamed connect was asked once and never answered; the loop completes |
| (i) Stop | pass: `POST /api/generate/<id>/cancel`; both readers `data-sprout-status="cancelled"`, `inert`, no preview note, "Generation was stopped ..."; a click changes nothing on the server; a later Generate finishes and is writable |
| (j) `prefers-reduced-motion` | pass: frame callbacks 24 -> 60 in 0.6 s running, 67 -> 67 in 2.5 s reduced; `animation-name: none`, 0 running animations and `transition: none` though the guest wrote both with `!important`; the `animate` element is not in the DOM; `useReducedMotion()` true; a click still draws (the box jumps, no transition); back: +30 callbacks in the first 0.5 s (no replay of the pause), animation, transition and SMIL return |
| (k) blocked resources | pass: 0 requests for 13 attempts (img `src`, `srcSet`, an SVG data URL, CSS `url()` inline and in `<style>`, `u\72l(`, `\75rl(`, `U\52 L("...")`, `image-set("...")`, `-webkit-image-set`, SVG `image` and `mask`, a video poster, `@import`, `@font-face`), 13 `RESOURCE_BLOCKED`, three alt-text notices, no URL in the block's DOM or computed styles. Control in the same page: the host's own `u\72l(...)`, `image-set("...")` and an `Image` DO reach the counter (3 requests), so Chromium reads the escaped form as `url(` and the counter sees it. Own-origin toggle: one image from this origin, nothing elsewhere |
| (l) class isolation | pass: guest `className="danger"` is `<prefix>c-danger`, no outline; the guest's own `.danger` rule applies to it and not to the host's `.danger` element; `.muted` / `.banner` of the page do not reach in |
| (m) 4001 code points into `Input` | pass: kept in the box, `data-sprout-unsent`, `aria-invalid`, the note with the limit, `INVALID_EVENT`; the server's note and reader B unchanged; a checkbox click is still saved; 4000 code points (8000 UTF-16 units) are saved |
| (n) rewritten `Function.prototype.apply` / `call` ... | pass: the timer's and the handler's `__dispatch` are refused (`EFFECT_SUPPRESSED`, "during __tick" / "during __dispatch"), the timer's shared write is dropped; in the shared block with the real adapter only the honest click is saved (n = 1, one revision); the to-do block and the fixture beside it go on |
| (p) `SPROUT_ACCESS_TOKEN_FILE` | pass: mode 600, not in the output, the page connects with it, the same after a restart |
| (o) `claude-cli`, `claude-opus-5-5`, 1 run, 2 real turns | pass: the model's packing list compiled and ran under the hardened guest (ABI 2): 39 nodes, 16 checkboxes, an input, "Suggest what's missing"; the click was queued, the agent's turn ran (`read_state`) and its reply is listed |

## Found in the browser and fixed

- raft-ui `Input`: `aria-invalid` passed to it is overwritten (it derives it from
  `data-invalid`), so a refused text was not marked invalid (`ff6eda1`).
- After Stop, a new Generate left the block saying "Generation was stopped" until the
  new run's first text; the new revision is now made known at once (`c8ab15d`).
- "What you change here may reset" was shown under a picture that is read-only
  (the previous version while a new one streams): not shown there (renderer).
- demo: the frame label said "inert (the finished source is invalid)" for every
  read-only state; the own-origin image toggle was refused on http loopback by the
  step 7 resource policy (`httpOrigins` for the page's own origin) (`d3be676`).

## From the architect's review

- **CSS escapes** (`f42845f`): `u\72l(https://...)` passed the resource check (the check
  replaced escapes by "x") in inline styles, `<style>` and SVG presentation attributes;
  `image-set("https://...")` passed too (no `url(` at all). Now `validator/src/cssText.ts`
  decodes escapes as CSS Syntax 3 does and the checks run on the decoded text.
  **Chosen: the conservative option, not a tokenizer.** Quote-blind and case-blind: a
  resource function's name (`url`, `image-set`, `image`, `cross-fade`, `element`,
  `paint`, `src`, `image-rect`, any prefix) anywhere in the decoded text with comments
  removed refuses the declaration, also inside a string (`content: "url(x)"` was refused
  before too); a backslash outside a quoted string refuses the declaration; so do an
  unclosed string / comment and unpaired brackets. A selector may hold escapes but not
  an open string or bracket. `u/**/rl(` and `url/**/(` are not `url(` to a browser and
  are refused anyway. In attributes that are prose (`alt`, `title`, `aria-label`, ...)
  only `url(` counts, as before.
- **retryState across a source switch** (`270b131`): the request that is out keeps the
  envelope of its first send; a new source revision withdraws every unconfirmed overlay
  (`STATE_CONFLICT`, `droppedOperations`), unsent writes are never sent, the request
  that is out is reconciled only.

## Seen, not changed

- With the real model: the block's shared defaults were never saved, because the
  surface's state already existed (revision 1, from the to-do list that was there
  first) and `initState` is create-if-absent. The agent read the OLD keys ("nothing
  ticked off, an empty note and no summary") and said it could not see the list. A new
  source on an existing surface id needs either a new generation or a rule for its
  defaults. DECISION NEEDED.
- `SproutSurface`: the effect that makes the surface does not list `hasState` /
  `hasAction` / `hasNavigation`, though the comment says a host that adds or removes an
  adapter gets a new surface. The demo never does that; not tested either way.

## Still not verified in a browser

- The uncertain state and its "Try again": the demo's adapter never answers
  `uncertain` (step 7, item 7), so nothing on the page can show it.
- A streamed generate cut in the middle and continued by polls (the transport switch
  of ONE turn): node tests only; the job has the whole-page fallback, not this.
- Outbox pruning, `SPROUT_MAX_RECORDS`: server-side, node tests only.
- Firefox / WebKit, a phone, a real tunnel.

# Notes for step 6c (a long-poll transport beside the streamed one)

**Where steps 6 and 6b below say something else about how the page gets events, this section holds.**

## Why

Through a Cloudflare quick tunnel the two streamed responses the page reads with `fetch`
(`GET /api/events`, `POST /api/generate`) were held back until the response ENDED: the
page stayed on "Connecting..." for ever, and a generate would have arrived in one piece.
`no-transform`, a padding comment and another content type (`94d5198`) did not change it.
The streamed transport is unchanged and still the default; a second one was added in which
every response ends. NOT verified through a real tunnel in this step (no tunnel or browser
was started): what was run is the adapter against an in-test reverse proxy that answers
only when the upstream response has ended.

## Server (`demo-server/src/pollLog.ts`, `app.ts`, `server.ts`, `wire.ts`)

All need `x-sprout-token` and a loopback (or `SPROUT_PUBLIC_HOST`) Host / Origin, as before.

| Request | Answer |
|---|---|
| `GET /api/events?scopeId&viewerId&poll=1` | at once: `{ events: [{ type: "hello", ..., seq }, { type: "snapshot", ..., origin: null, seq }...], next }`. What a streaming connect sends first; every event carries the log's present number, which is `next` |
| `GET /api/events?scopeId&viewerId&poll=1&after=<seq>` | the scope's events after `seq`: at once when there are some, else at the next event, else after the hold time (20 s) with `events: []`. `{ events: [{ ...ServerEvent, seq }], next }` |
| the same, `seq` older than the ring or not a number of this log | `{ resync: true, events: [], next }`: ask again WITHOUT `after` (hello and current snapshots, as a fresh connect) |
| `POST /api/generate` `{ viewerId, prompt, surface?, poll: true }` | at once `{ streamId }` (`gen_<n>`, the turn's id). 413 / 429 / 401 as the streamed request; 503 if the turn could not be recorded |
| `GET /api/generate/<streamId>?after=<n>` | `{ events: GenerateEvent[], next, ended }`: the stream's events `n+1..next` in order (`start` is event 1; `after` defaults to 0), held like the events poll. `ended: true`: the terminal event is at or before `next`; a request at the end is answered at once and empty. 404: no polled stream with this id (never one, or dropped); 400: `after` beyond the stream |
| `POST /api/generate/<streamId>/cancel` (no body) | `{ cancelled: true }` and the turn is aborted (provider signal; the claude-cli child is killed), `{ cancelled: false }` if it had ended, 404 if unknown. Works for a streamed turn's id too |

- **The key of the events log is the scope**, not scope + viewer: `viewerId` is a claim
  that filters nothing, every subscriber of a scope gets the same events today, and the
  only per-connection part (hello + current snapshots, `origin: null`) is made per
  request by the same function the streaming `subscribe` uses (`DemoApp.greeting`).
- **Ring**: 500 events and 5 minutes per scope (`AppOptions.pollRing`). `floor` is the
  last number the log can no longer answer for. `after < floor` or `after > head` is
  `resync`, never "here is what I still have". A log exists only from a scope's first
  poll; one nobody polled for the ring's age is dropped when another is made, and a log
  made anew starts above every number given out.
- **Numbers**: one counter for all scope logs, starting at the process's start time in
  microseconds (`Date.now() * 1000`), so a cursor from before a restart is below every
  floor of the new process and gets `resync`. Numbers of one scope grow but are not
  consecutive; the reader only ever echoes `next`. (After a restart the access token is
  new anyway, so today such a reader gets 401 first.)
- **Generate**: the polled stream is the same events from the same `DemoApp.generate`
  call (`startTurn` in `server.ts` is the one entry for both transports), so the caps,
  the one-turn lock, the deadline and "only `done` completes" are the same code. The log
  of a turn is not a ring (a turn is bounded by its deadline). Events there are NOT
  wrapped with a `seq` field: a `text` event has its own `seq` (segment number), so the
  position is implied (`after + 1 + index`).
- **Terminal event**: exactly one per stream, at a fixed position; asking again returns
  the same event at the same place. New event type `{ type: "cancelled", reason: "stop" |
  "abandoned" }` (both transports) when the turn was stopped by the cancel endpoint or by
  the server because nobody polled; the stored turn keeps status `failed` with the
  engine's sentence. A deadline or a provider failure is still `error`.
- **Abandoned**: a polled stream with no poll in flight for 60 s (`pollAbandonMs`) is
  aborted. An ended stream stays readable for 60 s after its last poll (`pollKeepMs`),
  then is 404. `pollHoldMs` is the 20 s. None of the three has an environment variable.
- Not durable: logs and polled streams are memory only, like the subscriber list.

## Page (`demo/src/serverClient.ts`, `modelStream.ts`, `App.tsx`)

- `ServerConnection.transport`: `"stream"` by default; `"poll"` with `&transport=poll` in
  the URL fragment, or by itself when a streaming connect (the fetch and its `hello`
  together) took more than 4 s (`helloTimeoutMs`). The switch is for the life of the
  page; the status line gets "· polling" (`data-testid="transport-note"`).
- Events over polls go through the same handler as streamed ones (`take`). The cursor
  survives a failed poll (the next one resumes after it); `resync` clears it. A poll with
  no answer in 45 s is given up and asked again.
- `ServerConnection.generate()` picks the transport. Polled: the events are handed to the
  same `onEvent` of `ServerModelStream`, so placement by `seq` / offset, "again = no-op",
  SOURCE_CONFLICT / SOURCE_GAP and "no `done`, no finish" are the one implementation. A
  poll that fails without an answer is repeated from the same `after` (4 times, then the
  run fails); 404 fails it at once. Abort (Stop) posts the cancel; the start request is
  not aborted in flight, so a turn that began always gets its cancel.
- A page that was closed cannot cancel: that is what the 60 s is for.
- Through polls the text arrives a poll's worth at a time (one round trip per batch).

## Tests (2026-11-16, one worker, through tools/heavy.sh)

demo-server 64: the 48 of step 6b unchanged, `poll` 10 (fan-out to two viewers and a held
poll; `after` resume and the empty answer; ring overflow, a foreign cursor and an unpolled
scope -> resync; age; polled = streamed events; failure and deadline; cancel of a polled
and of a streamed turn; abandoned / kept alive by polling; keep time; caps and token),
`pollAdapter` 6 (the page's connection, pane adapter and stream adapter through an
in-test buffering reverse proxy: forced poll; fallback after no hello, then the whole
loop; no fallback on a streaming server; repeated and lost poll answers; Stop; abandoned).
Typecheck of `demo-server` and `demo`: pass. No browser, no tunnel, no real model.

## NOT DONE in 6c

- The real tunnel was not tried (the running demo server was left alone; it serves the
  old build until restarted).
- The browser job (`job-sprout-loop.mjs`) has no poll run.
- Stream mode's Stop still works by closing the response; it does not call the cancel endpoint.
- No fallback in the other direction (poll back to stream) and no memory of the choice
  across reloads (each load waits its 4 s unless the fragment says `transport=poll`).
- If the events stream works but a streamed generate were held back, nothing detects it.

# Notes for step 6b (the page opened in a real browser; static serving; K5 batch; record quota; guest ABI)

**Where step 6 below says something else, this section holds.**

## The loop in Chromium

Job: `tools/browser/job-sprout-loop.mjs` (outside this repository, run only through
`tools/browser/run-browser-job.sh <job> <repo> <outDir> [scripted|claude-cli]`). It
spawns the built `demo-server/dist/server.mjs` on a free loopback port with a temporary
data directory and `SPROUT_STATIC_DIR=demo/dist`, opens `http://127.0.0.1:<port>/#token=...`
in Playwright Chromium and asserts. Build first: `vite build` in `demo`, `node
scripts/build.mjs` in `demo-server`. Screenshots: `../loop-check/` (next to the repo).

| Step | scripted (3 runs; the last two 9 of 9) | claude-cli, `claude-opus-5-5` (1 run, 2 real turns) |
|---|---|---|
| (a) page renders, no console / page errors | pass | pass |
| (b) Generate streams, the block grows as a preview, finishes | pass: preview node counts 4 -> 7 -> 11 -> 15, then `ready` with 16 nodes | pass: 4 -> 5 -> ... -> 19 nodes while streaming, then `ready`, 21 nodes. **The model's source compiled and rendered**: a "Release checklist" card with a badge, six checkboxes, a notes input and a "Summarize the checklist" button. No change to the system prompt or the guide was needed |
| (c) a click in reader A is saved, reader B shows it (and B to A) | pass | not run (as planned) |
| (d) block button -> "queued for the agent" -> turn -> state write in both readers -> reply shown | pass | pass: the model called `read_state` and `patch_state` (revision 1 -> 2, key `summary`), both readers showed the summary, the reply was listed |
| (e) reload keeps the token (fragment), the state, the reply | pass | not run |
| (f) server killed (SIGKILL) and restarted on the same data, reload | pass: revision kept, a new write worked | not run |
| (g) no token: the page says so, Generate is disabled, a click is refused, the server's state does not change, the page makes no API call | pass | not run |
| looks: developer tools open, dark theme, 420 px wide (no horizontal overflow) | pass | - |

Diagnostics seen while a source streamed, with both providers: `NO_ROOT_COMPONENT`
("Waiting for the default export"), `EMPTY_TREE` and, for one or two chunks,
`RUNTIME_ERROR` ("cannot read property 'Symbol.iterator' of null": a prefix that ends
inside a hook's destructuring). All in previews; none after the finish. The readout
keeps them in its (closed) diagnostics list. Examined in step 7, item 2: expected
incomplete-source diagnostics, now marked `incomplete`.
Real model turns used: 2 in step 6, 2 here (4 of the allowed ~8 + 4).
The first scripted run reported one console error, `ERR_INCOMPLETE_CHUNKED_ENCODING`:
the page's event stream being cut by the job's own SIGKILL of the server in (f). The
job now sets that one aside for the kill; nothing else was ever reported.

After a server restart the access token is a NEW one (it is made at start): the page
must be opened with the new `#token=`. A page left open with the old token says
"Server not reachable: ... token is missing or wrong" and saves nothing.

## Page-level bugs found and fixed

- The page lost its token on reload (it removed the fragment and kept the token in
  memory only): the fragment is left alone now (`6999654`).
- The to-do list's second button was cut off at the frame's edge in a pane (a `Row` does
  not wrap by itself): `wrap` in the canned sources (`6b6f598`).
- The gap a block leaves in the agent's prose showed as several blank lines (`6b6f598`).
- Layout for showing it: title, server status, "Ask the agent for an interface", the
  agent's message with the two readers and the agent's replies as the main thing; source
  editor, samples, toggles, logs, fixture and hostile samples in a closed "Developer
  tools"; each block's timing table and diagnostics closed (`6b6f598`).
- Not a bug, seen in the log: the second reader's own create-if-absent comes back as a
  conflict (the state exists) and the coordinator logs `STALE_RECEIPT` for the late
  answer. Correct, but noisy wording in the developer log.

## K5 decision (one effect = one CAS batch; one queue)

- Server: a request's `operations[]` is already ONE batch in the engine (all at the
  expected revision or none, one revision, one idempotency record). Tested now
  (`store.test.ts`: order, retry, id reused with another batch, old revision, one
  unacceptable operation in the batch).
- Client, **what was chosen**: the demo is restricted to single-key effects. The
  coordinator has no batch entry (`proposeSet` takes one key), and sending the batch
  around it would make the adapter a second queue owner. An effect with several keys is
  refused whole: `denied` / `UNSUPPORTED_CAPABILITY` to the session, a sentence in the
  page's log naming the keys, nothing saved. The chain of single-key writes of step 6
  (guard 4 below) is gone. For Kate: a batch enqueue on `ClientStateSession` taking the
  effect's `{ operationId, operations[] }` as one entry.
- One queue: the session (`sharedOps.ts`) sends one effect at a time and keeps its own
  overlay; the coordinator mirrors it, so its queue never holds more than the one write
  that is out (plus the init). Two overlays still exist in memory; only one decides what
  is sent. Removing one of them needs the package or the session to change. NOT DONE.

## Idempotency records and the outbox are never evicted

Checked against the rule: the engine never drops an `opResults` / `actionReceipts`
entry or an outbox entry, and demo-server never did either. What was missing was the
quota: the host now counts recorded ids (`host.known`, in the same durable write) and at
`maxRecords` (default 20000; `AppOptions.maxRecords`, no environment variable yet)
refuses NEW writes, actions and agent patches with `LIMIT_EXCEEDED` and a message that
says nothing was evicted (HTTP 507); a recorded id still gets its stored answer. Tests:
an old write and an old pure action retried after 150 other requests and after a
restart (same receipt, one delivery); the quota. Outbox entries are never removed at
all (not even after delivery): the file only grows (K4). Bodies are not stored
separately; the engine keeps a full state copy per accepted write.

## Guest runtime ABI

`packages/runtime/GUEST-ABI.md` (generated, committed) and `abi` in
`dist/guest-runtime.manifest.json`: `abiVersion` 1, the 12 entry points with their
parameters, the 6 bindings the script reads from the global (`__log`, `__now`,
`__enter`, `__denied`, `__sharedWrite`, `raft`), hooks, globals, a capability table
(`useAction`: a stub that throws; `createContext`, `useContext`, `useLayoutEffect`,
`useId`, `useTransition`, `useReducedMotion`, `forwardRef`, `memo`: absent). Names,
parameters and lists are read off the script by evaluating it against a bare global;
the sentences (what a call is for, what it returns, the order of calls) are written in
`scripts/build-guest.mjs` from reading the web host and are NOT machine-checked beyond
"every entry and binding has one". Tests: the lists equal an independent enumeration;
the web host injects exactly those bindings and calls exactly those entry points.
`Prepared.guestRuntime` carries version, sha256 and ABI version (`ac507de`). The asset
itself is unchanged: 38,662 bytes, sha256
`2fff75eaa74619b7cbe54bc303472f18078fb9c97eb179fdcb77bd12067d5484`.

## Still NOT DONE after 6b (in the order asked)

**Step 7 (top of this file) did items 1 to 7 of this list except what its own NOT DONE list names.**

1. Item 4: `controlledProps` in the catalog, whole frame rejected for an over-limit
   controlled value, old picture read-only, native draft kept, `Input` value / change
   4000 code points on both sides. Not started.
2. Item 7: a stale preview is read-only when the guest's bindings changed. Not started.
3. 15(8), library: `SproutSurface` without `proposeState` / `emitAction` still accepts
   writes into a state of that mount and answers actions "unhandled". Not started (the
   demo passes refusing adapters instead).
4. 15(2), library: the `SourceStream` handle has no cancelled / error state. Not started.
5. Items 11, 15(11) (resolver result checks, className namespacing). Not started.
6. reducedMotion (rAF pause, `useReducedMotion`, renderer CSS / SMIL). Not started.
7. Also open: item 5 in the session (uncertain state, fence rule with vectors), 15(9),
   15(12), 15(13), 8, 10, 14; a real-layout check of the inline text flow; the
   preview-time `RUNTIME_ERROR` above; `maxRecords` as an environment variable; a
   stable access token across restarts.

## Tests (2026-11-16, one worker, through tools/heavy.sh)

demo-server 48: `store` 12, `actions` 10, `fence` 5, `http` 10, `adapter` 11. runtime
`guestAsset` 7. session `sessionCapabilities` 4. renderer `surface` 20. `pnpm -r run
typecheck`: 12 projects pass. `smoke.mjs`: 5 of 5. Browser job: as in the table.

# Notes for step 6 (demo-server, the state/action package, the agent loop; first items of DECISIONS-step5)

Design sources: `HOST-API-REVIEW.txt` (the revised host contract), `DECISIONS-step5.txt`
(report section 17; it wins over older text), the coordinator's messages during the step.
**Where the notes of steps 1 to 5 below say something else, this section holds.**

**Step 6 itself was not run in a browser; step 6b (above) opened the page in Chromium.**
Still never exercised: the Vite dev server's `/api` proxy (6b serves the built page from
demo-server itself). No Kotlin.

Commits: `3841fcc` (Kate's packages, unmodified), `cc8799d` (demo-server), `ab4f28e`
(demo wiring), `b0043ee` (item 6), `0bb9d54` (item 12), `48e163b` (item 13), `82308a0` (item 9),
`08f43fc` (item 3), `dcfc7c8` (guest runtime asset); this file and the READMEs after them
(`git log` has the exact list).

## What exists

| Part | Where | State |
|---|---|---|
| `@sprout-ui/state-action`, `@sprout-ui/esm-loader` | `packages/state-action`, `packages/esm-loader` | Copied unmodified from Kate's v7 package (tarball sha256 `4477b857ac0f23bbcee5fbf30027991d5d03647bc430c2d1b3a1de6bbb46daf1`). Typecheck with tsrs under this repository's `tsconfig.base.json`; tests with the root vitest: 9 and 4. `esm-loader` is not used by anything yet |
| State host | `demo-server/src/app.ts` | `AuthoritativeStateEngine` behind HTTP; one durable file; pushes over SSE |
| Actions | `app.ts`, `validate.ts` | Declared names (`reply`, `summarize`), one payload shape each, quota per surface, the engine's idempotency and revision check |
| Agent loop | `app.ts`, `provider.ts` | `read_state` / `patch_state` through the same engine as actor `agent:demo`; woken only by an accepted action; answers with text, state patches and / or a new source |
| Providers | `provider.ts` (scripted), `claudeCliProvider.ts`, `anthropicProvider.ts` | See "What was verified with what" |
| HTTP | `demo-server/src/server.ts` | node:http, 127.0.0.1 only, access token, origin / host check |
| Page adapter | `demo/src/hostAdapter.ts` | `ClientStateSession` per mounted pane, with host-side guards (below) |
| Stream adapter | `demo/src/modelStream.ts` `ServerModelStream` | DECISIONS-step5 item 15(2) |
| Guest runtime asset | `packages/runtime/scripts/build-guest.mjs` | `dist/guest-runtime.js`, 38,662 bytes, sha256 `2fff75eaa74619b7cbe54bc303472f18078fb9c97eb179fdcb77bd12067d5484`, `guestRuntimeVersion` `0.0.0+2fff75eaa746` |

## Start it

```sh
pnpm install
cd demo-server && pnpm start          # builds dist/server.mjs, listens on http://127.0.0.1:8787
#   prints once:  demo access token: <hex>   and the page URL with #token=<hex>
pnpm --filter demo dev                # http://localhost:5173 ; /api is proxied to 127.0.0.1:8787
# open  http://localhost:5173/#token=<hex>
node demo-server/scripts/smoke.mjs              # the loop over HTTP, scripted provider
node demo-server/scripts/smoke.mjs claude-cli   # the same with 2 real model turns
```

| Variable | Default | What |
|---|---|---|
| `SPROUT_PROVIDER` | `anthropic` when `ANTHROPIC_API_KEY` is set, else `scripted` | `scripted`, `claude-cli`, `anthropic` |
| `SPROUT_MODEL` | `claude-opus-5-5` | The model of `claude-cli` and `anthropic` |
| `SPROUT_PORT` | `8787` | Always on 127.0.0.1 (there is no option for another address). Vite's proxy reads the same variable |
| `SPROUT_DATA_DIR` | `demo-server/data` (git-ignored) | The durable file `sprout-demo.json` |
| `SPROUT_CLAUDE_BIN` | `/home/ubuntu/.local/bin/claude` | `claude-cli` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` | none | `anthropic` only. Read in `main.ts`, given to the SDK client, never sent, never logged |
| `SPROUT_MAX_TURNS_PER_HOUR` | 30 | Model turns of all scopes together; over it: 429 (generate) or a failed turn (action) |
| `SPROUT_MAX_PROMPT_CHARS` | 4000 | Over it: 413 |
| `SPROUT_TURN_DEADLINE_MS` | 120000 | A turn past it is cancelled (the claude child is killed) |
| `SPROUT_SCRIPTED_DELAY_MS` | 15 | Pause between the scripted provider's chunks |

One model turn runs at a time on the whole server: a second `POST /api/generate` gets
429; an action's turn waits in line.

## What was verified with what

| | scripted provider | claude-cli (real model, this machine's login) | anthropic (SDK) |
|---|---|---|---|
| Unit / HTTP tests (44 in demo-server) | all | none | none |
| `smoke.mjs` (5 steps over HTTP incl. a kill and restart) | passed | **passed once, 2 real turns** (2026-11-16, `claude-opus-5-5`): a generate turn that streamed 144 segments ending in a finished ```` ```genui id=todos ```` block; an action turn in which the model called `read_state` and `patch_state` through the MCP bridge, wrote `summary` on the read revision and replied | not run |
| The model's source compiles and renders in a surface | n/a (canned sources are fixtures' kin; not rendered in a test either) | **not checked**: the smoke test only looks for a closed block with a default export | not run |
| Typecheck | yes | yes | yes, against `@anthropic-ai/sdk` 1.8.0 |

**The `anthropic` provider is UNTESTED**: written from the SDK's documented streaming API
(`client.messages.stream`, `stream.on("text")`, `finalMessage()`, a manual tool loop,
`stop_reason` handling), never run: no key. Total real model turns used in this step: 2.
Not verified for `claude-cli`: cancel / deadline actually killing a live child (the code
path is the abort signal; only the scripted provider's deadline is tested), a refusal, a
turn with a new source in an action's answer, the hourly cap against real turns.

## Durability and delivery (the transaction boundary)

- One file, `sprout-demo.json`: the engine's `exportSnapshot()` (state, revisions,
  idempotency records, the action outbox) and the host's own records (per outbox action:
  delivery status, attempts, the turn's tool journal, the gesture claim; the
  conversations; the surfaces seen). **Every change is one write of the whole file**:
  temp file, `fsync`, `rename`, `fsync` of the directory. `exportSnapshot` /
  `fromSnapshot` are used as the recovery interface only.
- A request is answered `accepted` / `receipt`, a push is sent and the agent is woken
  only after that write returned. When the write fails, memory is rebuilt from the last
  file that was written and the request fails with 503 `DURABILITY_FAILED` (test: "a
  failed write is not answered from memory").
- **Delivery to the agent is at-least-once with an idempotent turn**, not exactly-once.
  After a restart every outbox action whose delivery is not `done` / `failed` is
  delivered again (at most 3 attempts). The turn's tool calls are journaled in the same
  file write as their effect, so a turn that runs again gets the recorded result for a
  call it already made; a call that differs runs under the operation id
  `agent:demo:<actionId>:patch:<n>`, which the engine refuses to reuse with another
  body. The conversation entry is keyed by the action id. Tests: "accepted, then the
  process dies before the agent is woken" (delivered once by the next process; the
  client's retry is `duplicate` and wakes nobody) and "the process dies in the middle of
  a turn, after its write" (the state is at revision 2, not 3, after the second run).
  With a real model the second run of a turn is not deterministic: its text may differ,
  and a different second patch is refused rather than applied twice.
- Pushes to viewers are not in the outbox: a viewer that connects is sent the current
  snapshot of each surface of its scope, so a lost push is repaired by the next connect.
- The quota window and the hourly turn count are in memory: a restart resets them.
- The file grows without bound (see issue K4 below) and is rewritten whole per change:
  fine for a demo, not for a service.

## The page's adapter: what the coordinator does, and the host-side guards around it

`ClientStateSession` supplies: the identity on every request and answer, one write in
flight, answers and pushes applied only forward by revision, the gesture token (minted in
a capture-phase listener for trusted `click` / `input` / `change` / `keydown` /
`pointerup` inside the pane's element; bound to this mount's `sessionInstanceId`, the
identity, source revision, runtime epoch and the committed frame; single use; cleared at
the end of the event's task), and `prepareAction`. Guards in `hostAdapter.ts`, **all
temporary and each listed for the package's author below**:

1. A push of revision 0 is never given to the coordinator (K1). The server does not send
   one either. The create-if-absent initialisation goes out once per finished source
   with the session's `operationId` (item 13).
2. The echo of the pane's own write (a push that arrives before the answer) is skipped;
   pushes carry `origin { actorId, operationId }` for that (K2).
3. `prepareAction` is not called while a write is unanswered (K3): the gesture is
   verified and consumed at once with `verifyUserActivationToken`, the action waits and
   goes out on the revision the write confirmed, or is **not sent** when the write was
   not accepted ("not sent: the change it was made with was not saved").
4. (Replaced in step 6b.) A session effect with several keys is refused whole
   (`UNSUPPORTED_CAPABILITY`); it is no longer sent as a chain of single-key writes.
5. A request without an answer (network error, 5xx) is **uncertain**: it is repeated
   with the same id and body, with a growing pause, for as long as the pane is mounted;
   nothing else is sent meanwhile; the page's log says `UNCONFIRMED`. There is no
   deadline and no receipt-query endpoint (item 5's "query the idempotent receipt" is
   done by repeating the request, which the engine answers from its record). A 4xx is
   taken as the server's answer.
6. The token's frame check: the session hands a dispatch's result to `onResult` before
   its effects, so the adapter binds the coordinator to a dispatch's new frame only
   after that result's effects are through (a microtask), and to every other frame at
   once. A token therefore dies with any frame that is not its own event's.

What the server cannot check: the gesture. The token cannot leave the page; the server
records the page's claim (`sessionInstanceId`, epoch, frame). The trust boundary is the
page, as in the review (R4: "token only exists in the trusted host").

## Issues in `@sprout-ui/state-action` v7 (for its author; not patched here)

Line numbers are `packages/state-action/src/coordinator.ts` as copied.

- **K1 (architect's B1), 811-843.** `applyAuthoritativePush(0, {})` on a session without
  a server snapshot passes the guard at 819 (`hasServerSnapshot` is false), sets
  `hasServerSnapshot`, and at 831-836 orphans the write in flight and clears the queue.
  Repro: `s.markSourceFinished(1); s.proposeSet("x", 1)` (in flight, expected 0);
  `s.applyAuthoritativePush(0, {})`; `s.hasInFlightWrite` is false and
  `s.proposeSet("x", 2).outboundProposal` is a second write on revision 0 while the
  first may still commit. Also `buildCreateIfAbsentProposal` (514-521) returns null for
  ever after a revision-0 snapshot, so the defaults are never proposed. Rule wanted:
  only a confirmed revision strictly greater than the old request's base fences it off;
  a revision-0 snapshot does not suppress the init.
- **K2, 811.** `applyAuthoritativePush` has no way to say whose write a snapshot is. The
  push of the session's own accepted write, arriving before the answer, is treated as
  someone else's: `STATE_CONFLICT`, the in-flight write orphaned, drafts discarded.
  Repro: `proposeSet("x",1)` -> outbound; `applyAuthoritativePush(1, {x:1})` before
  `applyServerOutcome(accepted rev 1)`.
- **K3 (architect's B2), 902-922.** `prepareAction` copies the write that is already out
  (and the queued ones) into `saveOperations` under a new id. Repro with the engine:
  `proposeSet("a",1)` sent; `prepareAction(...)` -> `saveOperations.operations = [set
  a=1]`, `expectedStateRevision: 0`; `engine.proposeState(op)` -> revision 1;
  `engine.emitAction(request)` -> `conflict` (currentStateRevision 1) although nobody
  else wrote; in the other order the plain write conflicts. The session also has no
  method that takes an action's outcome (no `applyActionOutcome`): after a
  save-and-submit the pending entries are neither confirmed nor cleared.
- **K4, 1024-1041 and 1180 / 1348.** `opResults` and `actionReceipts` are never pruned,
  each accepted write stores a clone of the whole state, and the outbox has no
  acknowledge / remove (`getOutbox()` only). `exportSnapshot()` therefore grows by up to
  the state size (64 KiB) per accepted write and never shrinks.
- **K5, 529.** `proposeSet` takes one key and computes its own `expectedRevision`
  (602: `confirmedRevision + pendingCount`). The session's `proposeState` effect is
  `{ operationId, baseRevision, operations[] }`, possibly several keys under one id:
  there is no entry for it. The coordinator's overlay also duplicates the session's own
  (`packages/session/src/sharedOps.ts`); the adapter runs both.
- **K6 (item 5).** No "uncertain" state: nothing marks a request whose answer did not
  come, there is no retry / query entry, and the fence is "any newer push" (831) rather
  than "a confirmed revision strictly greater than the request's expectedRevision from
  a server that guarantees monotone CAS". Equal in effect today (an in-flight write's
  base is the confirmed revision), except for K1.
- **K7, 1060-1066.** `fromSnapshot` trusts the JSON: no shape check, a truncated or
  foreign file throws a TypeError or loads garbage. demo-server checks the outer shape
  before calling it.
- **K8, 1146 / 1322.** The fingerprints are `JSON.stringify` of objects as they arrived:
  the same request with its identity's keys in another order is `REQUEST_ID_CONFLICT`.
  demo-server rebuilds identity and operations in one order at the parse boundary.
- **K9, 1388.** A viewer's read is `readStateForAgent` (paged, 2000 bytes by default,
  named for the agent). demo-server calls it with a large budget for snapshots. There
  is no change notification: the host pushes after each accepted write itself.
- **Known open, noted by the architect, not examined here:** B3 (a retry after a source
  switch changes the body of a request that is in flight), B4 (the fingerprint
  serialises `operations` before the depth guard).
- **Not an issue, checked as asked:** the web guest's `require` (`packages/runtime/src/
  sandboxRuntime.ts` `requireStub`) does not return `globalThis.React`: it throws for
  every module, `react` included ("import is not supported in generated UI code").
  `React.default = React` was therefore not added; `import React from "react"` fails
  like any import until a module table exists. Known limitation to keep in mind when it
  does: `const D = require(m).default` reads the property once (no live binding for a
  default import; only the namespace object is live).

## DECISIONS-step5 items: done, and NOT DONE

| Item | Status |
|---|---|
| 3 text items | **Done** `08f43fc`: `portableItems` in `@genui/protocol`, the renderer uses it, 11 `textItems` vectors. Not done: a real layout check of wrapping (jsdom has no layout); the agent guide still tells authors to put styled words in neighbouring spans (true, but it no longer has to) |
| 4 controlledProps, whole frame rejected, Input 4000 | **Done in step 7 (item 3).** Before: `Input.value` is still `str(2000)` against a 4000 change event; an over-limit `value` is still dropped (the field turns uncontrolled) |
| 5 single in-flight, uncertain, same-id retry, fence | Session unchanged (strict reading, as ruled). The demo adapter repeats an unanswered request with the same id (above). **Not done:** a visible retry entry / deadline in the session itself; the fence exception as a session rule with vectors for both cases |
| 6 repeated finish | **Done** `b0043ee`: idempotent at the same revision (no run, no epoch, no initState, no effect, after interaction too); another text / length / digest at a finished revision is `SOURCE_CONFLICT` |
| 7 stale preview read-only when bindings changed | **Done in step 7 (item 6)** |
| 9 failed gradient reference | **Done** `82308a0`: `fill` / `stroke` becomes `"none"`; a duplicated id is no gradient for a reference. Not done: colour interpolation contract (stated open in the ruling) |
| 11, 15(11) resolver result checks, className namespacing | **Done in step 7 (item 8)**, validator level |
| 12 invalid host configuration | **Done** `0bb9d54`: `ConfigurationError` from `createSurface` / `prepare`. Not checked: that `SproutSurface` shows such an error well (it is the host's own bug, thrown in the host's call) |
| 13 initState operationId | **Done** `48e163b`: the effect carries one; a snapshot receipt may name it. Not done: the session does not *require* the id back, and does not tell a request-bound snapshot from a broadcast one |
| 15(2) stream handle | **Done in the demo's adapter and server** (stream id, seq, UTF-16 offsets, duplicate = no-op, different = `SOURCE_CONFLICT`, gap fails, only `done` + length finishes, cancel / failure never finish, a late event of an old run is dropped). **Not done:** reconnect / resume, a digest, a bounded source store for late mounts; and in the LIBRARY the `SourceStream` handle has no cancelled / error state: the page shows "cancelled / failed: an unfinished preview" next to the block, the surface itself still says `preview` |
| 15(8) no host adapter | **Demo only**: without the server's token the page refuses shared writes and actions (`UNSUPPORTED_CAPABILITY` in its log) and says nothing is saved. **NOT DONE in the library:** `SproutSurface` without `proposeState` still accepts writes into a state of that mount |
| 15(9), 15(12), 15(13), 8, 10, 14, reducedMotion | **NOT DONE** (not started) |
| One canonical guest JS asset | **Done** `dcfc7c8`. The asset is a build output (`dist/` is not committed); `GUEST_RUNTIME_INFO` (committed, generated) is its identity. Not done: the version / digest is not in the session's `Prepared` or in a frame |

## DECISION NEEDED (step 6)

1. **`viewerId` is a claim.** The demo has no accounts: a pane names itself, the server
   turns that into the actor `viewer:<id>`. With the access token anyone on this machine
   can write as any viewer. Real identity is the host's.
2. **Idempotency is per actor** (the engine's choice): two actors may use the same id
   text for two requests. The other reading (an id is unique in scope + surface +
   generation, whoever sends it) would refuse the second.
3. **An action must stand on the confirmed revision exactly** (the engine): an action
   made one revision behind is `conflict` and is not delivered; the person presses
   again. Alternative: accept and record both revisions.
4. **Actions**: the session only emits `reply { text }`. The server declares `reply` and
   `summarize` (no payload); the scripted agent treats a reply whose text starts with
   "summarize" as that command and "restyle" as "send a new source". A real `useAction`
   with declared names is still missing in the guest.
5. **A new source in an action's answer is applied whole when the turn ends**, not
   streamed into the block as it arrives; it replaces the page's editor text too.
6. **`surfaceGeneration` is fixed at 1** in the page. `retireSurface` exists in the
   engine; nothing calls it (no "remove and reuse the id" in the demo).
7. **Refusal fallback** (`fallbacks` with the `server-side-fallback-2026-07-01` beta) is
   NOT sent by the `anthropic` provider, although Anthropic's current guidance for
   `claude-opus-5-5` is to opt in by default: the provider is untested, the model id is
   configurable and `ANTHROPIC_BASE_URL` may be a proxy that rejects the field. A
   `refusal` stop reason ends the turn with "the model declined this request". Say if it
   should be on.
8. **`claude-cli` environment**: the child gets `HOME`, `PATH`, `USER`, `LOGNAME`,
   `LANG` only, an empty temp directory, `--tools ""`, `--strict-mcp-config`,
   `--setting-sources ""`, `--permission-prompts none`, `--no-session-persistence`. Its
   stderr is discarded (not logged), so a CLI failure is reported only as "ended without
   a result (exit N)".
9. **RESOLVED in step 6b:** the access token stays in the URL fragment, so a reload has
   it; it is stored nowhere else.
10. **At-least-once + journal** was chosen over exactly-once (which a file and an
    external model cannot give). With a real model a redelivered turn may answer
    differently the second time.

## Tests (2026-11-16; one worker, through tools/heavy.sh)

| Command (cwd) | Tests |
|---|---|
| `demo-server`: `vitest run tests/store.test.ts --maxWorkers=1` | 11 |
| `demo-server`: `vitest run tests/actions.test.ts tests/fence.test.ts --maxWorkers=1` | 8 + 5 |
| `demo-server`: `vitest run tests/http.test.ts --maxWorkers=1` | 9 |
| `demo-server`: `vitest run tests/adapter.test.ts --maxWorkers=1` | 11 |
| `packages/state-action`: `vitest run tests/stateAction.test.ts --maxWorkers=1` | 9 |
| `packages/esm-loader`: `vitest run tests/esmLoader.test.ts --maxWorkers=1` | 4 |
| `packages/runtime`: `vitest run tests/guestAsset.test.ts --maxWorkers=1` | 5 |
| `node demo-server/scripts/smoke.mjs` / `... claude-cli` | 5 of 5 steps, each |

Changed by the follow-on items and re-run: session `sessionSource` 18, `sessionTimers` 9,
`sessionEffects` + `sessionSemantic` 84, `sessionStreaming` + `contract` (with
`sessionSemantic`) 194; validator `portableSemantic` + `vectors` + `genuiOpenMode` 184
(then `portableSemantic` 120 with the text item vectors); protocol 16; renderer
`portable` 6, `surface` + `host` 32, `host` + `input` 20; catalog 21; runtime
`genuiRuntime` + `genuiFrame` 25. session `sessionCapabilities` + `sessionEvents` + `frameGate` 24, `semantic` + `sessionEffects` 26.
`pnpm -r run typecheck`: all 12 projects pass. **Not re-run in this step:** the
compiler's tests and the runtime's other four files (nothing they cover was touched);
the whole suite was not run as one.


# Notes for step 5 (the 13 rulings of SPEC section 15, the ruled portable contract, remote resources)

Design source: `DECISIONS-step3.txt` (= SPEC-latest section 15: 13 rulings on the session
step, the `portable-primitives/1` contract in item 9, the "two more connections" and the
minimal acceptance vectors), and one more ruling that arrived during the step: remote
resources must not bypass the host. **Where the notes of steps 1 to 4 below say something
else, this section holds** (in particular: who may write shared state, how pending
operations behave, the dispatch input, `maxCatchUpMs`, the primitive schema, cutting and
clamping, what `inert` means, an empty tree in a preview, remote images under web-open/1).

**Not run in a browser.** Everything is vitest (node, jsdom); the demo was built once and
not opened. No Kotlin. No model API, no server state, no ESM loader (not started, as asked).

## Ruling by ruling

Commits: `bec5a47` (9), `4da55f8` (4), `90b43cb` (5, 6), `8ceb7d9` (10), `b4f5f6d`
(1, 2, 3, 7, 13, extras), `ccc2a66` (11, 12), `9bab7c4` (resources); this file, the
READMEs and BENCH.md in the commit after them.

| # | Ruling (short) | Status | What / where | Not done, and why |
|---|---|---|---|---|
| 1 | finishSource: a new guest unless the instance only ever ran the same strict program whole; transactional; failure keeps the picture, read-only; candidate counts in the page budget; generation unchanged | **Already matched** (step 4), with two real differences fixed in `b4f5f6d` | (a) Reuse is now refused when an event or a tick reached the instance (`touched`): the stricter reading of "compatible initial baseline"; step 4 kept such an instance. (b) `prepare({ budget: { maxGuests, maxGuestMemoryBytes } })`: the candidate needs room, else `LIMIT_EXCEEDED` and `final-invalid`; `createSurface` throws `BudgetError`. Hand-derived: session-semantic "1 (finishSource)" x4 | The budget counts guest instances and their memory LIMITS only: not source size, frames or compile work across a page (ruling 8 names them). "Fixed random source" for a semantic comparison: there is none (`Math.random` is QuickJS's own) |
| 2 | Preview interaction and edits: no heap migration; external operations closed in a preview; a non-prefix edit is a new revision and epoch; the host says that a preview is one | **Matched** (steps 3, 4) + `b4f5f6d` | The renderer shows a preview note (`data-sprout-preview-note`, `renderPreviewNote`); the old picture of a replaced source is inert with reason `source-replaced` and says so | "The host saves native input drafts and selection across a source switch": not done. A field keeps its DOM node (and text) only while its node id stays; nothing is saved across revisions. Text in composition is not sent (step 4), and is lost with the field |
| 3 | Preview writes: suppressed and rolled back in the same frame; `EFFECT_SUPPRESSED`; no queue, no replay; if the render after the rollback fails the old picture is read-only | **Matched** (step 3) + `b4f5f6d` | New: when the rollback's render fails the frame with the unsaved value is not shown and the picture is inert (`frame-rejected`). Hand-derived: "streaming sends nothing; the rebuild at finish proposes the initial state exactly once" | "The renderer shows controls that need persistence as not submittable": the renderer cannot know which control writes; it marks the whole block as a preview instead |
| 4 | Effect origins: only a formal interaction may propose shared writes and external intents; render, module, useEffect / cleanup, timers may not; a callback does not inherit a click | **Implemented** `4da55f8` | Guest: `origin` (module / render / effect / timer / event); a setter or `raft.reply` / `raft.openLink` outside "event" does nothing and calls `__denied`; host functions are captured and deleted from the global; every entry point asks the host (`__enter`) and refuses a call from agent code. Session: `EFFECT_SUPPRESSED` with `[origin: ...]`, nothing queued; a write arriving in a call that is not an event is taken back. Step 3 let a timer write: gone. Hand-derived: "4 (effect origins)" x5 | Promise jobs still never run, so "a promise started by a click" cannot be observed either way |
| 5 | initState is a proposal with `defaults`, `schemaVersion`; ids unrepeatable across mounts; ids checked inside scope + surface + generation; no silent colliding default | **Implemented** `90b43cb` | `initState { expectedRevision: 0, defaults, schemaVersion }` (was `state`); default id `<sessionInstanceId>.<n>` (128 random bits from `crypto.getRandomValues` in `prepare()`, one counter per `prepare()`); an id that repeats / is empty / no crypto and no `host.newId`: `UNSUPPORTED_CAPABILITY`, the write is taken back. Receipts may carry `surfaceId` / `surfaceGeneration` | "The same request retried keeps its id, a different body is refused": the session emits each effect once; retrying is the outbox's (not in this repository). `schemaVersion` is an option echoed, nothing reads it. "scope" is not a session concept: only surface id and generation are checked |
| 6 | Pending overlay: one write out per surface; accepted own predecessor keeps valid followers and sends the next; a concurrent snapshot does not get the old next values (`STATE_CONFLICT`, not recomputed, not resent); late receipts converge by revision | **Implemented** `90b43cb` | `sharedOps.ts` (`out`, `withdrawAll`, `next`), `surface.ts` `applyState` / `concurrent`; `FrameResult.droppedOperations` is the "unsaved draft" hand-back. Step 3 kept pending operations on top of a newer snapshot: gone. Hand-derived: "6 (pending overlay)" x4 | A host that never answers the request that is out stalls the surface's queue (bounded: 32, then `STATE_QUEUE_FULL`): there is no timeout. See DECISION NEEDED 5 |
| 7 | Clock: paused while hidden / background, `maxCatchUpMs` 0 by default, host may choose 0..1000; overdue interval once. reducedMotion: do not claim it until wired | **Implemented** `b4f5f6d` (clock); reducedMotion **NOT implemented** | Default 0 (was 1000); a value outside 0..1000 is brought into the range; `capabilityManifest(..., hostDefaults)` can state `maxCatchUpMs`. Hand-derived: "7 (clock)" | reducedMotion is stored and changes nothing: it is `false` in `surface.capabilities()` and a host that asks for it gets `UNSUPPORTED_CAPABILITY`. No "pausable animation" marking, no CSS / SMIL switch in the renderer. Reason: it needs the animation marking the ruling asks for, which is a design step, not a wiring one |
| 8 | Isolation: a runtime per surface in one wasm instance is the stated v1 Web boundary; do not call it per-block wasm / process | **Already matched** (wording checked in README, BENCH.md, demo) | BENCH.md now says that "QuickJS used" is one heap's account, not the browser's total | Linear memory and peak are still not measured; no wasm pool (the ruling makes it optional) |
| 9 | portable-primitives/1: the narrow contract (props, layout, units, SVG), no clamp / cut | **Implemented** `bec5a47` | Protocol `primitives.ts` (+ defaults, units, rules as data), validator `portable.ts`, renderer `portable.ts`, the guide. Hand-derived: `portable-semantic.json` (108 checks), renderer `portable.test.tsx` | No Kotlin run ("TS / Kotlin same value" is half shown). No layout was measured in a browser (jsdom: declared CSS only). Gradient interpolation is the browser's SVG one, not the ruled premultiplied one. `lineHeight` is checked against `fontSize` only inside one style object. The web host's default font is the page's (not stated as numbers unless the host passes `hostDefaults`). Text direction for `start` / `end` is the page's, not a host locale setting |
| 10 | dispatch: one form, `args` always an array, a schema per event, `INVALID_EVENT`; FrameResult shape accepted | **Implemented** `8ceb7d9` | `EVENT_ARGUMENTS`, `checkHandlerArguments`; `DispatchInput.event` is gone; `surfaceGeneration` checked when given. Hand-derived: "10 (dispatch and INVALID_EVENT)" and `eventArguments` (40 cases) | "The input limit is shown while editing": only once it is passed (the field keeps the text, `aria-invalid`, and the frame says "longer than 4000 characters"). No `maxLength` is set (it would cut an input method's text) |
| 11 | Host envelope: `surfaceGeneration` etc.; TS and schema say the same; complete-frame vectors | **Implemented** `ccc2a66` | `HostEnvelope.surfaceGeneration`; the `runtimeEpoch` comment; a test keeps the type's fields and the schema's properties equal; `semantic.json` `envelopes` (10 cases); session scenario "11 (host envelope)" x2 | "Changing the catalog needs a new instance": true by construction (a surface has one), nothing renegotiates |
| 12 | The `r` segment: fixed component-return boundary, three segment kinds, vectors | **Already matched** in code; written down and vectors added `ccc2a66` | Protocol README grammar; `semantic.json` `idCases` (nested components, fragment, explicit key `r` and `n:0`, a returned list) | - |
| 13 | Rejected frame: the picture may stay but must be read-only and say so; no replay; one full-snapshot recovery for references only | **Implemented** `b4f5f6d` | `inertReason` (`frame-rejected`); the guest keeps ticking and the next valid frame restores; the renderer marks and explains. Hand-derived: "13 (rejected frames)" | The optional committed-handler-table optimisation is not done (the ruling says not to claim it) |
| + | A legal `root: []` is committed; `EMPTY_TREE` must not swallow it | **Implemented** `b4f5f6d` | Committed also in a preview; only a preview whose source does not compile strictly as it stands keeps the old tree (`EMPTY_TREE`). Hand-derived: "extra (empty root)" | See DECISION NEEDED 7 |
| + | Capabilities are not accepted and ignored | **Implemented** `b4f5f6d` | `SUPPORTED_CAPABILITIES`, `surface.capabilities()`, a diagnostic for an unimplemented one, a guest `useAction` that throws `UNSUPPORTED_CAPABILITY`, `capabilities: { sharedState: false }` switches off | No `useAction`, no ESM, no result callback (not started, as asked) |
| R | Remote resources do not bypass the host (arrived during the step) | **Implemented** `9bab7c4` | Validator `openMode.ts` "RESOURCES", prop kind `resource`, `RESOURCE_BLOCKED`, `MAX_DATA_IMAGE_CHARS`; `SurfaceHost.resolveResource`, `SproutHostAdapters.resolveResource`; demo sample + toggle. Hand-derived: `resources-semantic.json` (14 cases) | CSS is never resolved (always denied), also with a resolver. The renderer does not check URLs a second time (it draws the validated tree). A resolver's answer is only refused when it is a script URL. Never watched in a browser's network panel |
| - | Performance record (appended to the ruling) | Bench re-run once | `packages/session/BENCH.md`; step 3's numbers kept in `scripts/bench-history.md` | Desktop only, no renderer, no Android |

## What changed for a caller (breaking)

- `surface.dispatch({ ..., args })`: `event` is gone; arguments are checked, not cut.
- `Effect` `initState`: `defaults` + `schemaVersion` instead of `state`. `proposeState`: at most one out; the next one is an effect of the `applyState` call that confirms it.
- `host.newId` must return ids that never repeat; default ids are `<sessionInstanceId>.<n>`.
- `FrameResult.inert` is also true for a rejected frame and a replaced source (`inertReason`); `FrameResult.droppedOperations`.
- `Prepared.sessionInstanceId`; `prepare({ budget, sessionInstanceId })`; `Surface.inertReason()`, `Surface.capabilities()`.
- `limits.maxCatchUpMs` default 0, at most 1000.
- Validator: `boundHandlerArguments` -> `checkHandlerArguments`; a `string` prop over its max and a `number` prop out of range are DROPPED (every catalog); `capabilityManifest` has `portable` and `hostDefaults`; `ValidateOptions.resolveResource`.
- Renderer: `Dispatch` returns a boolean; `MAX_SVG_WIDTH` is gone (an svg is not capped or scaled); `eventFields(event, kind)`.
- Portable programs: sizes and coordinates are numbers; colours are hex / `currentColor` / black / white / transparent. `cx="12"`, `fill="tomato"`, `padding: "1em"`, `margin`, `flexGrow` are dropped with `PROP_DROPPED`. The guide says so and its example was rewritten.
- web-open/1: a remote `<img>` is its alt text unless the host resolves it.

## Hand-derived vectors, and the two times a vector was wrong

`portable-semantic.json`, `resources-semantic.json`, `session-semantic.json` and the new
parts of `semantic.json` were written from the rulings' text before being run. They were
typed through a helper that only stores literals (and repeats a character for the long
strings); no expectation in them was computed. Outcomes of the first runs:

- A frame in `portable-semantic.json` ("transforms and events of a drawing") was typed
  with its event object in the `g` field: malformed input, corrected.
- "an instance is kept only if ..." first expected a declarations-only preview to keep
  its instance at finish. Such a preview is loaded statement by statement, which ruling 1
  names as a reason to rebuild: the vector's premise was wrong and it says so now.
- `resources-semantic.json` found a real gap: a `data:image/` URL over the limit was
  dropped as a too-long attribute (`PROP_DROPPED`, the `<img>` left without `src`)
  instead of blocked with its fallback. Fixed in the validator.
- The preview case of "a legal empty tree ..." led to the rule under DECISION NEEDED 7
  (a renderer test showed an unfinished prefix blanking the previous picture).
- Everything else passed on the first run.

## DECISION NEEDED (step 5; the stricter reading is implemented in each)

1. **RULED in DECISIONS-step5: stays as implemented.** **A digit string is not a number under portable/1** (`cx="12"`, `width="100"` are
   dropped). The ruling excludes px / % / em / auto / calc strings for box lengths and
   says "number"; it does not mention plain digit strings, nor strings for SVG
   coordinates. Other reading: `"12"` is 12. Agents write `cx="12"` all the time.
2. **RULED in DECISIONS-step5: stays (a contradictory combination rejects the style; an unknown single property drops only itself). NOT DONE from the ruling: borders in the fixed-size check, min/max against width/height.** **An invalid combination drops the whole `style` prop.** Other reading of "reject the
   corresponding style": drop only the properties involved. Also mine: padding is
   compared with `width` and `maxWidth` (`height`, `maxHeight`); borders are not counted.
3. **RESOLVED in step 6 (ruled: one inline item for any mix; implemented).** **Text items**: a run of strings is one item and a run of spans is one item, so
   `text <span>x</span> text` in a div is three items. Other reading: any run of strings
   and spans is one inline text item.
4. **RULED in DECISIONS-step5 (controlledProps, whole frame rejected, Input 4000): NOT DONE, see step 6.** **No cutting or clamping in ANY catalog**, not only in the primitives (the ruling's
   last bullet of 9b read broadly). Consequence: raft-ui `Input` has `value: str(2000)`
   while a change event carries up to 4000 characters, so a controlled field between
   2001 and 4000 characters loses its `value` prop. Other reading: primitives only.
5. **RULED in DECISIONS-step5: stays; the uncertain state and the fence exception are NOT DONE in the session, see step 6.** **One write out per surface includes a request whose overlay was withdrawn**: nothing
   else is sent until it is answered. Other reading: after a concurrent snapshot the next
   write may go at once (two requests in flight).
6. **RULED in DECISIONS-step5 (the conservative reading stands; a repeated finish is idempotent: implemented in step 6).** **No reuse of an instance at finish after an event or a tick** (ruling 1). Other
   reading (step 4's): keep it when all it ever ran is the strict program.
7. **An empty tree in a preview is committed only when the source so far is a complete
   program** (it compiles strictly); otherwise the old tree stays (`EMPTY_TREE`). Other
   readings: always commit (an unfinished `return` blanks the previous picture for a
   moment), or never in a preview (a legal clearing is swallowed until finish).
8. **Canonical forms are mine**: `#rrggbbaa`, the transform text, `"x y w h"`, font weight
   as a number, colour names case-sensitive, coordinates within +-1,000,000, a
   `data:image/` limit of 8000 characters, `type` / `key` / `code` at most 64.
9. **RESOLVED in step 6 (ruled: paint nothing; implemented).** **A `url(#id)` that names no gradient drops the prop** (the shape then has the default
   fill `currentColor`). Alternative: paint nothing.
10. **`source-replaced` is inert**: the previous picture dims as soon as a new revision
    starts streaming. Alternative: only say so, without the inert styling.
11. **An image with one blocked candidate (`srcSet`) is replaced whole**; a relative URL is
    never offered to the resolver; a resolver's answer is trusted except for script URLs.
12. **RESOLVED in step 6 (ruled: refuse; implemented as ConfigurationError).** **A host's `maxCatchUpMs` outside 0..1000 is brought into the range** silently (it is
    host configuration, not guest data). Alternative: refuse to create the surface.
13. **RESOLVED in step 6 (ruled: it carries one; implemented).** **`initState` carries no operation id** (the answer is a snapshot).
14. The catalog's `tspan` cannot be used any more: a primitive `text` holds strings only.
15. Still open from step 4: 1, 2, 6 to 9, 11 to 13 of that list. Its items 3, 4, 5 and 10
    are answered by rulings 1, 9 and the resource ruling.

## Not done in this step

- Everything in the last column of the table.
- No browser, no Kotlin, no Android; the demo was built and not opened.
- `packages/compiler` did not change: `compiler.iife.js` was not rebuilt.
- The protocol's catalog JSON Schema was still not run against `RAFT_UI_CATALOG`.
- No test removes a defence and shows the corresponding case failing.

## Tests (step 5)

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory, one
file at a time, after the last source change. **763 tests in 33 files, all passing, no
failures** (step 4: 541 in 28).

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiImports.test.ts` | 36 / 36 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/protocol/tests/protocol.test.ts` | 16 / 16 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 20 / 20 |
| `packages/validator/tests/portableSemantic.test.ts` | 108 / 108 |
| `packages/validator/tests/resourcesSemantic.test.ts` | 14 / 14 |
| `packages/validator/tests/semantic.test.ts` | 17 / 17 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 56 / 56 |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 |
| `packages/runtime/tests/genuiFrame.test.ts` | 13 / 13 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/session/tests/contract.test.ts` | 60 / 60 |
| `packages/session/tests/frameGate.test.ts` | 6 / 6 |
| `packages/session/tests/semantic.test.ts` | 12 / 12 |
| `packages/session/tests/sessionCapabilities.test.ts` | 3 / 3 |
| `packages/session/tests/sessionEffects.test.ts` | 14 / 14 |
| `packages/session/tests/sessionEvents.test.ts` | 15 / 15 |
| `packages/session/tests/sessionSemantic.test.ts` | 70 / 70 |
| `packages/session/tests/sessionSource.test.ts` | 17 / 17 |
| `packages/session/tests/sessionStreaming.test.ts` | 64 / 64 |
| `packages/session/tests/sessionTimers.test.ts` | 8 / 8 |
| `packages/renderer-react/tests/host.test.tsx` | 12 / 12 |
| `packages/renderer-react/tests/input.test.tsx` | 8 / 8 |
| `packages/renderer-react/tests/portable.test.tsx` | 6 / 6 |
| `packages/renderer-react/tests/surface.test.tsx` | 20 / 20 |
| `packages/catalog-raft-ui/tests/catalog.test.ts` | 14 / 14 |
| `packages/catalog-raft-ui/tests/render.test.tsx` | 7 / 7 |

Typecheck: `tsrs --noEmit -p tsconfig.json` passes in the seven packages and in `demo`.
The six changed packages build (`pnpm run build` in each). Demo:
`NODE_OPTIONS=--max-old-space-size=2048 timeout 600 pnpm exec vite build`, run once, built
in 976 ms, no errors (the `"use client"` warnings of step 4 again); `index-*.js` 758,794
bytes (223,570 gzip; step 4: 731,526 / 214,642).

Bench (`pnpm run bench`, once): no material change against step 3. p95, step 3 -> now:
appendSource large / 64 3.40 -> 3.37 ms; finishSource large 6.69 -> 6.52 ms, small
2.78 -> 3.01 ms; dispatch large 2.76 -> 2.74 ms (still over the 2 ms draft target);
tick (242 nodes) 1.80 -> 1.78 ms; one-shot large 4.16 -> 4.08 ms; `createSurface`
p50 2.08 -> 2.21 ms (p95 2.95 -> 3.85 ms, 40 samples); QuickJS heap per surface
176 -> 181 KiB (the guest runtime grew). One run each: differences of this size are noise.

---

# Notes for step 4 (web renderer, raft-ui catalog, demo; three changes to existing packages)

Design source: SPEC-latest (v0.5) sections 2, 3, 7, 8, 9, 12, 14, and the architect's ruling
on finishSource that arrived during this step. Prototype source: slock `64956a559d`,
`packages/web/src/features/genui` (`GenUI.tsx`, `registry.tsx`, `svgRegistry.tsx`,
`GenUIBlock.tsx`, `genui.css`, `AGENT_GUIDE.md`, `agentGuideReference.ts`, the lab page).
**Where the step 3 notes below say something else about finishSource, the status
"error", or the compiler being byte-identical, this section holds.**

**Not run in a browser.** Renderer and catalog: jsdom tests through the real session,
validator and QuickJS. Demo: `vite build` once, never opened. No Kotlin. No real model API.

## What exists

| Where | What |
|---|---|
| `packages/renderer-react` | `SproutSurface`, `SproutFrame`, `createSourceStream`, `createTickScheduler`, `browserEnvironment`, `useTextInputGuard` / `GuardedTextInput`, `eventFields` / `toHandlerArgs`, `useSproutSurface`, `renderTree`. README.md, section "Renderer". |
| `packages/catalog-raft-ui` | `RAFT_UI_CATALOG` (data), `RAFT_UI_RENDERERS` / `createRaftUiComponents`, `agentGuide` / `componentReference` / `elementReference`. Its README has the CSS a host loads. |
| `demo/` | The page; `demo/README.md` has the build sizes and the section 12 table. |
| `packages/compiler/README.md` | New: what is rewritten, the import forms, `hoist`. |

## Changes in existing packages, and why

1. **Validator: an explicit `null` item is `INVALID_NODE`** (`validate.ts`, `walk`). It
   was skipped silently; decision 15 says null is never a way to leave something out.
   `undefined` (not JSON; only a host-built array can hold it) is still skipped. Vector
   "items that are not nodes" (`invalid.json`) now expects three `INVALID_NODE` for
   `root: [7, {no type}, "text", null]`; no other vector had a null item (the three
   other `null`s in the vectors are `p` / `e` / `c: null`, already invalid). The guest
   never sends one (`sandboxRuntime.ts` leaves null children out before it serializes).
2. **Compiler: an import keeps its bindings** (`emit.ts` `importStatement`,
   `completeModule`; `streamCompiler.ts` passes `realLength`). Table in
   `packages/compiler/README.md`. The statement's `names` are its local bindings, so the
   guest's statement loader carries them to later statements. An import emits nothing
   until its module string is closed in the real text. `export ... from` still emits only
   `require("m");`, now under the same completeness rule. Sources without an import
   compile to the same bytes as before: checked once by hand against the previous build
   (every third prefix of the 25 corpus / adversarial / cell fixtures, with no cells, with
   hoisted cells and with `hoist: false`: `JSON.stringify` of every result equal, and
   `compileStrict` equal); that comparison is not a kept test. Kept: the existing 57 + 18
   tests, which pin outputs.
   **The fork of the parser changed** (`sucrase/parser/plugins/typescript.ts`,
   `tsParseImportSpecifier` / `tsParseExportSpecifier`, recorded in `VENDORED.txt`): in
   tolerant mode `import {` at the end of the input threw a TypeError (the function marked
   tokens by counting back from the end of the list after names that had not arrived). It
   returns when a name is missing. This was a bug before this step: any stream that
   contained a named import hit it at that prefix.
   `dist/compiler.iife.js` 274,487 bytes (was 271,564), 40,419 gzip;
   `compiler.iife.min.js` 95,141 (was 93,846), 23,867 gzip. Not loaded into QuickJS again
   after the change.
   The guest's `require` is still the stub that rejects every name: a program with an
   import fails at load with the same message as before. Nothing else was done for ESM.
3. **Session: finishSource is a transaction into a new guest instance** (`surface.ts`
   `finish`; the ruling). See "Decided" below.
4. Root `package.json`: `build` runs the packages only (`--filter "./packages/*"`), so
   that it does not start the demo's `vite build`. `pnpm-workspace.yaml`: `demo` is a
   workspace project; pnpm itself added `@botiverse/raft-ui@0.102.2` to
   `minimumReleaseAgeExclude` at install (the release is newer than the default minimum
   age). pnpm also reports "Agent skills awaiting approval: @botiverse/raft-ui"; they
   were not approved and are not used.

## Decided in this step (architect's ruling on finishSource)

This replaces step 3's change 1 and its DECISION NEEDED items 1 and 2.

| Ruling | Implemented | Remains |
|---|---|---|
| The strict program runs in a new instance whenever the surface's guest executed an incomplete prefix or was loaded statement by statement, also after a click in the preview | `executed`: null / `{ code }` / "mixed", per instance, set before every load (also one that fails). `finish` makes a new instance unless the reuse rule holds. The `interacted` exception is gone | - |
| Reuse only if the instance executed nothing but that same strict output, and versions / initial state baseline match | Reuse needs: `executed.code === strict code`, loaded whole, its render is the frame on screen, the handler table is current, no reference table, and the shared state the guest holds equals the session's view (JSON) | A person's events on a preview that was loaded whole from exactly the final bytes do not prevent reuse (the handlers that ran are the strict program's). Compiler / runtime / catalog versions cannot differ within a surface, so nothing compares them |
| Transactional: first frame of the new instance built and validated first, then the old one replaced | The old instance's fields are put aside, the candidate is created (next epoch, shared view loaded), loaded, rendered, validated (`show`); on success the old block is disposed; on failure the candidate is disposed and every field restored, epoch included | Two instances are alive during the switch (about one `createSurface`, 2 ms in BENCH.md, not measured again) |
| On failure: keep the old picture, `final-invalid` with diagnostics, DISABLE the old tree's interactions, a flag for the renderer | `FrameResult.inert`, `Surface.inert()`; `staleEventReason` refuses every event of an inert surface; `tick` does not reach the guest; `applyState` / `applyResult` update the session's state and draw nothing; nothing is armed. A new source revision ends it | See DECISION NEEDED 3: what "failure" includes, and what the old instance is for |
| Preview-local state may reset; confirmed shared state re-injected; no heap migration | The new instance starts with `shared.view()` (confirmed state plus pending operations) | - |
| A new runtimeEpoch on the switch | `createGuest` assigns it; a failed candidate's number is given back (the next instance gets it; no frame of the candidate was ever committed) | - |

`SurfaceStatus` lost `"error"`: a finished program that cannot load or render is
`final-invalid` (the ruling's wording). Tests changed: `sessionSource` "the finished
program starts from a new guest, unless a person used the preview" was rewritten to the
rule; "a finished program that cannot render is status error" became the transaction
test; three tests added. BENCH.md was not regenerated.

## Renderer: behaviour, and where it differs from the prototype

- One `Surface` per mounted `SproutSurface`, made in a layout effect and disposed in its
  cleanup (StrictMode: made, disposed, made again). A change of engine, surface id,
  generation, catalog object, profile, limits (by JSON), compiler options, scheduling or
  environment makes a new surface.
- Commit: see README "Renderer". The prototype also used `flushSync` for the source when
  it came from a frame callback; here that is the `coalescePerFrame` path (`host.onFrame`).
- Event handlers do not close over a frame: at event time the renderer sends the node's
  own binding (`h`, `e`) and the revision of the frame it committed last. That is what
  lets a kept node's React element be reused across frames (an element cache by node
  object, as in the prototype) without sending an old `frameRevision`.
- The tick scheduler is the renderer's (`scheduler.ts`), reading `surface.schedule()`
  after every call; the session is given no `host.scheduler` (it would arm itself too).
  `host.onFrame` is used only for a coalesced source update.
- Link interception is at the tree's root in the capture phase (`click`, `auxclick`), for
  every `<a>` whatever drew it, and `submit` likewise. The prototype handled only
  open-mode `<a>` / `<form>` and let a catalog `Link` open a new tab itself.
- The frame's styles are inline (`SproutFrame.tsx`), so the wall does not depend on a
  stylesheet. `overflow: clip` (as asked) instead of the prototype's `overflow: auto;
  max-height: 80vh`: content taller than `maxHeight` is cut, not scrolled.
- Notices and the error state are English text with `renderNotice` / `renderProblems`
  for a host's own (the prototype used the app's translations).
- A catalog component with no implementation in the map is a notice
  (`UNSUPPORTED_CAPABILITY`, reported with kind "renderer"), not a crash.
- Inert: `data-sprout-inert` on the frame, the HTML `inert` attribute and
  `aria-disabled` on the tree, reduced opacity; `dispatch` refuses and reports
  `STALE_EVENT` (kind "renderer") without calling the session.

## Spec points NOT implemented (renderer, catalog, demo)

- **Section 7, resources.** Under `web-open/1` an `<img src="https://...">` (and `srcSet`,
  `poster`, any other URL attribute the floor allows with http(s)) is loaded by the
  browser directly: a network request the host does not see, i.e. a way to signal out.
  There is no resource policy, proxy or allow-list. A CSS `url()` that is not
  `data:image/` and `@import` are refused by the validator (so no remote fonts or
  background images); element URL attributes are not. `portable/1` has no `img`.
- **Section 7, real gestures.** The renderer does not check `event.isTrusted`: whatever
  reaches a React handler is dispatched. The guest cannot synthesize a DOM event; other
  script in the host page can.
- **Section 7, input methods.** Implemented for `<input>` text types and `<textarea>` under
  `web-open/1` and for a catalog field that uses `useTextInputGuard` (raft-ui `Input`
  does). The renderer cannot impose it on a catalog component that does not. Selection
  is left to the browser (nothing writes the value during a composition); it is not
  restored after a remote update outside a composition. `contenteditable` is not handled.
- **Section 7, focus / accessibility.** Keys keep the DOM node (so focus and caret stay);
  nothing else: no focus restoration when a focused node disappears, no announcement of
  updates, no check with assistive technology.
- **Section 3 / 10.** `reducedMotion` is not read from the page and not passed. No work
  cap across the blocks of a page. "Input to visible" is not measured: `onTiming` gives
  the session call and the React commit, not the paint.
- **Section 9.** Only the frame and "a block fails alone". No Markdown / fence glue
  (`genuiSource.ts` is still not taken), no cards, no Artifact.
- **Section 8.** No module table, no esm.sh, nothing beyond the compiler's bindings.
- **Section 12.** `demo/README.md` grades every row; none is fully covered.
- The prototype's block chrome (view source, replay, replay speed) and its lab harness
  (`labRun.ts`: side-by-side compiler modes, the stress run) are not ported.
- No test removes a defence and shows the corresponding case failing.

## DECISION NEEDED (new in step 4)

1. **Default import = `require("m").default`.** A module table must give every module a
   `default` for `import X from`; `require` is called once per clause (`import X, { a }`
   calls it twice) and must be idempotent. Alternative: an interop helper in the guest.
   This is the ESM loader's contract to confirm.
2. **The stream handle and `finishSource` semantics are provisional.** `reset()` is a new
   source revision; a stream that simply stops stays "preview" for ever (no timeout, no
   "abandoned" state); the handle keeps the whole text so late mounts can start. All of
   it waits for the transport contract (stream ids, reconnect, digest).
3. **What makes a surface inert, and what the old instance is for.** The ruling lists
   strict compile error, runtime error and invalid frame; I also made a digest / length
   mismatch inert (same status). While inert the old instance is kept alive and never
   called (no tick, no state render): it could be disposed at once instead. Its timers
   and animations stop where they were.
4. **Reuse after interaction** (see the table): allowed when the instance only ever ran
   the final bytes. Confirm, or forbid reuse after any event.
5. **The portable primitive schema's content is still my proposal** (step 3, item 9), and
   the web renderer now gives it a meaning that is the browser's: a number in a `length`
   style property is px, but `lineHeight` as a number is a multiplier in CSS (React does
   not add px); `alignItems: "start"` is CSS `start`. Nothing says what Kotlin does with
   the same values. Also: `<title>` is not a primitive and `svg` has no `ariaLabel` in
   its schema, so under `portable/1` a drawing gets its accessible name only when a
   catalog registers `title` (catalog-raft-ui does).
6. **`@genui/catalog-raft-ui` depends on `@genui/renderer-react`** (the `RendererMap`
   type and `useTextInputGuard`), not only on raft-ui and the protocol as asked.
   Alternative: move the hook and the type to a small package both use.
7. **Composition: the guest hears nothing until compositionend** (one change with the
   final value). Alternative: send intermediate values and only refuse to write the field.
8. **Defaults when the host gives no adapter:** shared state is accepted into a state of
   the mount (so a block works alone); an action is answered "unhandled"; a link does
   nothing. Alternative for state: deny.
9. **Which diagnostics a person sees.** The frame's status line shows a fixed list of
   codes (`PROBLEM_CODES` in `SproutSurface.tsx`); the rest only reach `onDiagnostics`.
   A streaming block hides compile errors of its prefix.
10. **`web-open/1` and remote images** (above): allow, proxy, or refuse.
11. **`className` under `web-open/1`** passes (the prototype's rule): generated content
    can use any class the host page ships, inside the wall.
12. **`overflow: clip` vs a scrolling block** for content taller than the frame allows.
13. **Catalog version string** `0.102.2+1` (raft-ui's version `+` the catalog's revision),
    and that the catalog carries no open policy of its own.

## Depends on a decision that is still open

- `finishSource` on the handle, `reset`, digest: item 2 above and the transport contract.
- The portable primitives' props and what they mean on each platform: item 5 and step 3's
  item 9. The renderer's `renderPrimitive` and the guide's "Elements" list follow
  `PORTABLE_PRIMITIVES` and change with it; the vectors are not frozen.
- Effect origins (step 3, item 4) decide what the demo's "a timer may not open a link" shows.
- `dispatch` input and `FrameResult` shapes (step 3, item 10): the renderer is written
  against them; `inert` was added to `FrameResult` in this step.
- The isolation level (step 3, item 8): the demo's "memory bomb" claim holds for a
  runtime per surface in one WebAssembly instance, which is what exists.

## Tests

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node
v24.22.2, vitest 5.1.0, jsdom 27.4.0, react 19.3.1), after the last source change of
this step. 541 tests in 28 files, all passing.

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiImports.test.ts` | 36 / 36 (new: every import form one-shot, strict and tolerant; at every prefix with no cells, hoisted cells and `hoist: false`; the bindings' values; names; a half-written module is never asked for) |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (26 s; one expected output changed: the import case) |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/protocol/tests/protocol.test.ts` | 15 / 15 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 20 / 20 |
| `packages/validator/tests/semantic.test.ts` | 7 / 7 (2 new: null in root, null in `c`) |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 55 / 55 |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (34 s) |
| `packages/runtime/tests/genuiFrame.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (17 s) |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/session/tests/contract.test.ts` | 60 / 60 |
| `packages/session/tests/frameGate.test.ts` | 6 / 6 |
| `packages/session/tests/semantic.test.ts` | 12 / 12 |
| `packages/session/tests/sessionEffects.test.ts` | 13 / 13 |
| `packages/session/tests/sessionEvents.test.ts` | 15 / 15 |
| `packages/session/tests/sessionSource.test.ts` | 17 / 17 (was 14: the finish rule, the transaction, shared state in the new instance, a one-shot failure) |
| `packages/session/tests/sessionStreaming.test.ts` | 64 / 64 (7 s) |
| `packages/session/tests/sessionTimers.test.ts` | 7 / 7 |
| `packages/renderer-react/tests/surface.test.tsx` | 20 / 20: mount and frame, synchronous click, a corpus fixture, new source, StrictMode, the stream handle (every chunk committed in the push, late mount, duplicate / gap, coalescePerFrame), stale event, inert after a failed finish, notices, dropped props, error containment (compile error, a component that throws, a handler that throws, an engine that fails), unmount |
| `packages/renderer-react/tests/input.test.tsx` | 7 / 7: typing, the input-method rule with compositionstart / compositionend and a remote update in between, unmount mid-composition, web-open fields, the `$event` payload |
| `packages/renderer-react/tests/host.test.tsx` | 10 / 10: link interception (tree anchor, catalog anchor, auxclick, raft.openLink, blocked URL, form), web-open inside the frame (scoped CSS, refused tags, dropped attributes), portable primitives, shared state (default, two surfaces on one store, a conflict), actions, timers, frames, visibility |
| `packages/catalog-raft-ui/tests/catalog.test.ts` | 14 / 14: identity, equality with the prototype's registry data, the SVG split, merge and manifest, catalog <-> renderer map, the guide lists exactly the catalog (both profiles, and after a change to the catalog), the guide's example renders and animates, the corpus against the catalog |
| `packages/catalog-raft-ui/tests/render.test.tsx` | 7 / 7: Button, Input (with the input-method rule), Checkbox / Switch / Tabs, Link, Progress / Table / Badge / Avatar / Card / Separator / Grid / Box / Heading, SVG, the form and dashboard fixtures under both profiles |

What these tests are not: jsdom has no layout, no paint, no `inert`, no real input
method and no real `IntersectionObserver` (the tests inject visibility). The wall's
styles are asserted as style values, not as an effect on pixels.

Typecheck: `tsrs --noEmit -p tsconfig.json` passes in the seven packages and in `demo`.
`pnpm run build` builds the seven packages. Demo: `timeout 600 pnpm exec vite build` with
`NODE_OPTIONS=--max-old-space-size=2048`, run once, built in 1.1 s, no errors.

## Not done in this step

- Everything under "Spec points NOT implemented".
- Kotlin, `packages/state-action`, `packages/esm-loader` (a teammate's), server
  persistence, a real model API: out of scope, not touched.
- The demo was not opened; no number in its timing readout has been seen by anyone.
- `packages/session/BENCH.md` is from step 3 (before the finish transaction).
- `compiler.iife.js` was not loaded into QuickJS after the import change.
- The protocol's catalog JSON Schema was not run against `RAFT_UI_CATALOG`.

---

# Notes for step 3 (session; the 17 protocol decisions)

Design source: SPEC-latest (v0.4) sections 2, 3, 4, 6, 10 for the session; the architect's
17 rulings (DECISIONS-17, "v5 section 14") for the protocol. Prototype source: slock
`64956a559d`, `packages/web/src/features/genui` (`GenUI.tsx`, `frameGate.ts`,
`sharedState.ts`, `tickBudget.ts`). **Where the step 2 or step 1 notes below say something
else, this section holds** (in particular: what `runtimeEpoch` is, the form of a node id,
which tags are kind "p", how a missing reference is reported).

## What exists

`packages/session` (`@genui/session`), no React, no DOM types (its build uses
`lib: ["ES2022"]`), timers and clock injected:

| File | What it is |
|---|---|
| `src/prepare.ts` | `prepare(options)`: the one async entry. Default: `initEngine` of `@genui/runtime` (wasm QuickJS, asm.js fallback) and a guest factory that gives every surface its own QuickJS runtime. `options.runtime` injects another `GuestRuntimeFactory` (an engine that is not wasm); `options.compiler` another compiler. |
| `src/surface.ts` | `SurfaceImpl`: the orchestration of `GenUI.tsx` (`runSource` -> `runPreview` / `finish`, `readTree` -> `read`, `dispatch`, `arm` / `runTick` -> `arm` / `tick`, the visibility effect -> `setVisibility`, the shared-state effect -> `applyState`). |
| `src/eventValidity.ts` | `staleEventReason`: the one function that decides whether an event may reach the guest. `collectBindings`. |
| `src/sharedOps.ts` | The guest's whole-object write -> per-key `set` operations (the mapping is written out at the top of the file); `SharedState`: confirmed snapshot + bounded pending list, accept / rollback. |
| `src/frameGate.ts`, `src/scheduling.ts` | The prototype's `FrameGate` (clock always injected) and the policy objects `immediate()` (default) / `coalescePerFrame(clock)`. |
| `src/types.ts` | The public types (`Surface`, `FrameResult`, `Effect`, `StateReceipt`, `SurfaceHost`, `SurfaceLimits`, ...). |
| `scripts/bench.mjs`, `BENCH.md` | The measurement script and its last output. |

## Behaviour, and where it differs from the prototype

Kept from the prototype (the spec is silent or agrees): the compile modes `incremental`
(default on) and `cells` (default off; "stream-full" is `incremental: false`; the legacy
compiler is not taken); a chunk that changes no compiled code does not reach the guest;
with cells nothing is loaded before the default export; a program with a top-level
statement, or a finished statement that needs a later one, is loaded whole on every
update; a streaming render with an empty tree keeps the tree that is there
(`EMPTY_TREE`); a failed compile / load / render keeps the last tree and is a diagnostic;
`TickBudget` (200 ms per rolling second, back-off after an interrupt); an interval that
fell behind runs once; limits 32 MiB / 256 KiB / 50 ms per call; `raft` is still the
guest global and no hook returns anything different.

Changed, with the reason:

1. **finishSource starts a new guest instance** unless (a) the strict output is
   byte-identical to a program that was loaded WHOLE and whose render is the frame on
   screen (then nothing runs: reuse), or (b) a person's event reached the guest during
   this revision's preview (then the instance and their local state are kept and the
   strict program is loaded into it; if it cannot render there, a new instance is used
   after all). Reason: the test this step was asked for, "streaming equals one-shot", is
   false with the prototype's in-place load. A guest that ran prefixes of a program can
   hold state only a prefix could make: `seen.current = seen.current || 1` is, one
   character earlier, `seen.current = seen` (fixture `hooks`, 16-character chunks: the
   finished tree was "Objects are not valid as a UI child"). Cost: about what
   `createSurface` costs (2 ms here, BENCH.md), and local state / animations of an
   untouched preview restart at finish. A program loaded by statements is never reused,
   even with identical bytes: the statement loader differs from the whole load for a name
   reassigned by a closure of its own statement (sandboxRuntime.ts, "a program that
   arrives statement by statement").
2. **A new source revision is a new guest instance** under a new runtime epoch (decision
   6: "换 source ... session 更新运行世代"). The prototype reset the stream compiler and
   kept hook state by path. The tree on screen stays until the new instance renders; its
   handlers are stale at once.
3. **Effects.** The prototype called `onSharedWrite` / `onReply` / `onOpenLink` from
   anywhere, at once. Now they are `effects` of the call's `FrameResult`, and by origin:
   - before the strict program of the revision has rendered (preview, `final-invalid`,
     `error`): nothing leaves, nothing is queued (`EFFECT_SUPPRESSED`); a shared-state
     write is taken back in the same call (`__sharedLoad` of the session's view, one more
     render), so the tree never shows a value that was not sent;
   - from a render or a module body (also the render after `applyState`): nothing leaves;
   - from a timer: shared-state writes leave, `raft.reply` / `raft.openLink` do not;
   - from an event: all leave. `raft.openLink` with a URL that is not http(s) is `LINK_BLOCKED`.
4. **Shared state.** `__sharedWrite(whole object)` -> one `{ op: "set", key, value }` per
   key whose JSON differs from the session's view (`src/sharedOps.ts`); a setter that
   stores an equal value sends nothing. One `proposeState { operationId, baseRevision,
   operations }` per call, `baseRevision` = the confirmed revision the surface held.
   Pending operations are bounded (32; over it `STATE_QUEUE_FULL`, taken back).
   `applyState`: `accepted` removes the operation and takes the snapshot as the base (later
   pending operations stay on top); `conflict` takes the server's snapshot and drops the
   operation and every later one (`STATE_CONFLICT`, ids in the message); `denied` drops
   them and keeps the base; `snapshot` is a newer confirmed state (older: `STALE_RECEIPT`).
   After a successful finish with no saved state (revision 0) the defaults of the
   program's `useSharedState` keys come out once as `initState { expectedRevision: 0 }`
   (guest: `__sharedDefaults`). The prototype's debounce, HTTP and socket are not here.
5. **Time.** `tick(nowMs)` on `host.now()`; `host.scheduler` + `host.onFrame` make the
   surface arm itself (the prototype's `arm`). `setVisibility({ visible, foreground })`:
   while either is false no tick reaches the guest (`NOT_VISIBLE`) and the guest's clock
   stands still; on return it goes on from where it stood plus at most `maxCatchUpMs`
   (1000). The prototype resumed on the real clock (an unbounded jump for an animation
   that reads `performance.now()`).
6. **Scheduling.** Default immediate, as the spec requires. `coalescePerFrame(clock)`:
   text is taken at once (offsets answered by the call), compile and render run once in
   the next frame (200 ms fallback timer) and go to `host.onFrame`; `finishSource` cancels
   what waits and runs at once.

### Where the epoch is produced and consumed

| | Where |
|---|---|
| Assigned | `packages/session/src/surface.ts`, `createGuest()`: `epoch: ++this.runtimeEpoch`. Called from the constructor and from `resetGuest()` (a new source revision: `startRevision`; a finish that starts clean: `finish`). Nowhere else. |
| Told to the guest | `BlockOptions.epoch` -> `packages/runtime/src/sandbox.ts` (`__epoch`, after `__defineHosts`) -> `sandboxRuntime.ts` variable `runtimeEpoch` (default 1 for a block made without a session). |
| Written | `sandboxRuntime.ts`: `renderTree` (`frame.runtimeEpoch`) and `serializeProps` (`e` of every binding). `codeVersion` (program loads) is separate and never leaves the guest. |
| Checked for shape | `packages/validator/src/validate.ts` (envelope: exact integer) and `openMode.ts` `checkBinding` (binding). |
| Compared | `surface.ts` `show()`: a frame is committed only if its `runtimeEpoch` is the current instance's and its `frameRevision` is later than the last one accepted. `eventValidity.ts` `staleEventReason`: rules 3 and 5. `shareTree` compares `e` objects when it decides whether a node is unchanged. |
| Handed out | `SurfaceFrame.envelope.runtimeEpoch`; a renderer sends it back as `DispatchInput.epoch`. |

Node ids are opaque to the session: they are map keys in `collectBindings` and nothing else.

## Changes in the other packages

`@genui/runtime`:

- `sandbox.ts`: `BlockOptions.isolated` (a QuickJS runtime per block: `newLimitedRuntime`
  with its own deadline object, memory limit, stack size; disposed with the block),
  `memoryLimit`, `maxStackSize`, `budgetMs`, `epoch`; `SandboxBlock.sharedDefaults()`,
  `SandboxBlock.memory()`. The module-level shared runtime is still what `createBlock`
  uses without `isolated`.
- `sandboxRuntime.ts`: `__epoch` / `runtimeEpoch` (decision 6); `__sharedDefaults` (records
  the initial value of each `useSharedState` key a render read); node id segments
  `n:<index>` / `k:<escaped key>`, a duplicate key takes `n:<index>` (decision 4);
  `references.baseFrameRevision` (decision 13).

`@genui/protocol`, `@genui/validator`: see the decisions table.

## Isolation: per-surface runtime, NOT per-surface WebAssembly instance

Done: every surface of the default factory has its own QuickJS runtime (`JSRuntime`): its
own heap accounting and memory limit, stack limit, interrupt deadline, garbage collector,
atoms and globals. `tests/sessionEvents.test.ts` shows a 2 MiB surface running out of
memory while its neighbour, and the neighbour after it is disposed, go on. The change in
`sandbox.ts` was small (listed above).

Not done, and not hidden: all runtimes are created in the ONE WebAssembly module instance
that `prepare` loaded. They share its linear memory, which grows in steps and never
shrinks, and a fault of the engine itself (not of agent code) is shared. A wasm instance
per surface is possible (`newQuickJSWASMModuleFromVariant` per surface) but is
asynchronous, so it would have to be a pool filled in `prepare`; its cost was not measured.

## Decided (Cody, v5 section 14)

| # | Ruling (short) | Implemented | Remains |
|---|---|---|---|
| 1 | The ten tags are `portable-primitives/1` | `PRIMITIVE_TAGS`, `PRIMITIVES_VERSION`, `PORTABLE_PRIMITIVES` (`protocol/src/primitives.ts`), `schema/genui.primitives.v1.json`; other SVG names only through a catalog, kind "c" | No renderer implements them yet |
| 2 | "p" has its own schema under `portable/1`; `web-open/1` is explicit; the host fixes the profile | `Profile`; `ValidateOptions.profile`, `SurfaceOptions.profile` (default `portable/1`); portable: primitive schema with a `style` prop kind (listed properties), unknown props / style properties / events dropped one by one with `PROP_DROPPED` / `EVENT_DROPPED`; web-open: every native tag is "h" under the open policy; the guest's `g` is never read; `vectors/portable.json` | **The content of the primitive schema is my proposal** (box style: flex, size, spacing, border, text; `id`, `ariaLabel`, `hidden`; SVG = the prototype's strict set): needs review before vectors freeze. No layout semantics beyond the property names. `validateFrame` without `profile` still defaults from `catalog.open` (for callers that only have a catalog); the session always passes one |
| 3 | `root` is an array; empty is legal | Empty root is not rejected and has no diagnostic (vector "an empty root") | The session still keeps the previous tree when a STREAMING render is empty (`EMPTY_TREE`, prototype behaviour); a finished empty tree is committed |
| 4 | Full-path ids, `n:` / `k:` with JSON-Pointer escapes, unique in the whole tree, never cut, over 1000 code points rejects | Guest writes them; validator: opaque, whole-frame uniqueness (references expanded, a kept part carries its id list), no id / duplicate / too long -> frame `rejected` (`INVALID_FRAME`, `LIMIT_EXCEEDED`); session keeps the previous frame | A third segment `r` (what a component returned) exists besides `n:` and `k:` (two components at one path would otherwise share hook state); listed below |
| 5 | Handler id: signed 32-bit, opaque, validated with surface / epoch / frame / node / event name | `checkBinding` (int32); `dispatch({ surfaceId?, epoch, frameRevision, nodeId, name, handler })`; `staleEventReason` | - |
| 6 | `runtimeEpoch` by the session, not per load | See "Where the epoch is produced and consumed" | - |
| 7 | `frameRevision` from 1 per epoch; only monotonic frames of the current epoch; exact integers | `show()` check; validator `isCount`; session inputs (`revision`, `offset`, receipts) refuse non-integers | - |
| 8 | Event names declared; web-open has an allow-list; arguments by schema | Catalog `events`, primitive `events`, `OpenPolicy.events` (default `WEB_OPEN_EVENTS`); the regex is gone | **Arguments are not checked per event**: `boundHandlerArguments` bounds every event the same way (24 fields, strings cut at 4000) |
| 9 | Bare `t`; identity = catalog id + version + `t`; a name twice is an error | `Catalog.id` / `version`, in the validated envelope and the session's (`catalogId`, `catalogVersion`, `profile`); `mergeCatalogs` throws `CatalogError` on a duplicate or reserved name | No alias mechanism (local JSX name -> `t`) beyond registering under another name; nothing invalidates a session when a catalog changes other than making a new surface |
| 10 | Guest 8 / host 32 diagnostics, exact counters, origin, structural ones kept | `Diagnostic.origin`, `stats.guestDiagnostics` / `hostDiagnostics` / `diagnosticsOmitted`; frame-level diagnostics replace the last when full; messages cut by code points | - |
| 11 | `$notice` reserved; a guest cannot send `$` types | Guest node with a `$` type -> `INVALID_NODE`; a catalog cannot register one (`mergeCatalogs`, catalog schema) | Inside `<svg>` a refused node still gives only the diagnostic (no notice node); "shown in the block's host diagnostic area" is the renderer's |
| 12 | `UNKNOWN_COMPONENT` / `UNSUPPORTED_CAPABILITY` / `INVALID_NODE` / `INVALID_FRAME` / `UNSUPPORTED_PROTOCOL` apart | As in the protocol README's table; identity or envelope problems reject the frame, a refused component is a local notice | A tag that is not a plain name (`my-element`) and a tag under the floor (`script`) are both `UNSUPPORTED_CAPABILITY` |
| 13 | References optional; `baseFrameRevision`; atomic; `needsFullSnapshot`; bounded | Guest emits the base; `TreeRefs` stage / commit / rollback, a part id once per epoch; `validateFrame` never throws (`MISSING_REFERENCE` / `FRAME_BASE_MISMATCH` + `needsFullSnapshot`); session: one full snapshot, then references off for the surface; off by default (`compiler.cells`) | The table is not keyed by catalog / profile: a surface has one of each for life |
| 14 | Guest diagnostics optional, strictly checked, kept apart | Code, phase, message checked; `origin: "guest"`; nothing is derived from them | - |
| 15 | `p` / `e` / `c` may be absent, never null; `maxFrameBytes` 1 MiB, `maxItems` 5000 | `INVALID_NODE` for null / wrong type; `MAX_ITEMS` counts nodes and texts, references expanded; `parseFrameText` (UTF-8 bytes, before parsing), `SurfaceLimits.maxFrameBytes` | **Still cut silently**: a `string` prop at its schema's `max`, an event's string fields at 4000 (both the prototype's). `MAX_NODES` is now implied by `MAX_ITEMS` |
| 16 | The catalog is the source; a generated manifest | `capabilityManifest(catalog, profile)` (catalog identity, profile, primitives, components, events, limits) | **No manifest file and no schema for it.** No session capabilities (actions, modules) in it. No cross-language vectors for URL / regex semantics |
| 17 | Phases `state` / `action` / `module`; the listed codes | `DIAGNOSTIC_CODES` / `DIAGNOSTIC_PHASES` and the schema; the session's codes are protocol codes; unknown codes are kept, not renamed | `MISSING_SURFACE_ID`, `DUPLICATE_SURFACE_ID`, `MODULE_NOT_READY`, `MODULE_ASYNC_INIT_UNSUPPORTED` are in the list and nothing here makes them (host adapter / ESM loader) |

Also from the ruling's "必要修正": string limits count code points (`validator/src/text.ts`:
ids, names in messages, diagnostic messages, `string` and `pattern` props) and byte quotas
count UTF-8; NaN / Infinity / fractions / unsafe integers are refused for revisions, epochs,
part ids and handler ids; `__proto__` / `constructor` / `prototype` are never keys (props,
style, events, attributes, shared-state keys). Not converted to code points: the
open-mode attribute and style value length checks (UTF-16 units, which is stricter).

## Spec points of the session that are NOT implemented

- Section 3: `capabilities` is accepted and not read. No `moduleManifest`, no ESM. There is
  no `useAction` in the guest: `applyResult` only closes the request and applies a state
  snapshot the receipt may carry; a result does not reach the program.
- Section 4: the session takes text (UTF-16 offsets); UTF-8 decoding state, `streamId` and
  reconnects are the transport adapter's. Segments that arrive out of order are not
  buffered: a gap is refused and the host sends the missing text (or the whole text so far
  with `setSource`). `digest` is checked only when the host gives a synchronous
  `host.digest` (otherwise `SOURCE_DIGEST_UNCHECKED`); `length` always is. "Keep local
  state only when component identity and hook signature are compatible" is not a check:
  see change 1.
- Section 6: no viewer state, no `schemaVersion`, no explicit path patch, no "save and
  submit" atom; dropped operations are named in the diagnostic and not kept as a draft.
  Action results: see section 3.
- Section 7: promise jobs are never run by the host (`executePendingJobs` is not called),
  so a `then` callback never runs; that is a bound, not a design. Host callbacks are
  bounded only by the 4000-character argument cut.
- Section 10: no work cap across the surfaces of a page; the compiler has a source size
  limit (`maxSourceChars`) and no operation budget; `reducedMotion` is stored and changes
  nothing; input-to-visible time cannot be measured without a renderer.
- No Kotlin run of anything. No renderer.

## DECISION NEEDED (new)

1. *(Ruled in step 4, see the top of this file.)* **Finish = a new guest instance** (change 1): correct final product, at about 2 ms and
   a restart of untouched local state. The spec's rule (reuse on identical bytes) is
   implemented only for programs loaded whole. Alternative: reuse statement-loaded programs
   too and accept that a prefix can corrupt state.
2. *(Ruled in step 4: the exception was removed.)* **A person's interaction in the preview keeps the instance** across finish (their
   state survives, the product may then differ from one-shot). Alternative: always reset.
3. **A suppressed preview write is taken back at once** (the click visibly does nothing)
   rather than shown locally until finish.
4. **Effect origins** (change 3): may a timer write shared state? may an effect (`useEffect`) ever?
5. **`initState`** as an effect with the guest's defaults, answered with a `snapshot`
   receipt; `operationId` / `requestId` default to `<surfaceId>/<n>` (unique per mount only;
   `host.newId` for real ones).
6. **Pending operations stay on top of a newer `snapshot` / `accepted` state** for display
   until their own receipt comes.
7. **`maxCatchUpMs` = 1000** and a clock that stands still while frozen; what `reducedMotion` should do.
8. **Isolation level**: a runtime per surface in one wasm instance (above).
9. **The primitive schema's content** (decision 2, "Remains").
10. **`dispatch` input** (`name`, `nodeId`, `event` / `args`) and **`FrameResult`** (`changed`,
    `frame: { envelope, tree, stats }`, `deferred`) are this step's shapes, not the spec's sketch.
11. **Envelope fields added to the schema**: `surfaceGeneration`, `catalogId`, `catalogVersion`, `profile`.
12. **The `r` id segment** (decision 4, "Remains").
13. **A rejected frame leaves the handlers of the tree on screen dead** (the guest already
    replaced its table): events are `STALE_EVENT` until the next committed frame. Alternative:
    ask the guest to render again.

## Tests

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory
(node v24.22.2, vitest 5.1.0), after the last source change of this step:

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (25 s) |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/protocol/tests/protocol.test.ts` | 15 / 15 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 20 / 20 |
| `packages/validator/tests/semantic.test.ts` | 5 / 5 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 55 / 55 |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (33 s) |
| `packages/runtime/tests/genuiFrame.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (16 s) |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/session/tests/sessionStreaming.test.ts` | 64 / 64 (7 s): 21 sources x 3 compile modes, whole vs 16 / 64 / 256 chunks |
| `packages/session/tests/sessionSource.test.ts` | 14 / 14: duplicate, gap, conflict, limit, frame quota, envelope, reuse vs reload, final-invalid, digest |
| `packages/session/tests/sessionEvents.test.ts` | 15 / 15: the validity rule, retained part after an append, replaced tree, epoch change, dispose, isolation |
| `packages/session/tests/sessionEffects.test.ts` | 13 / 13: preview suppression, per-key operations, accepted / conflict / denied / snapshot, queue bound, actions, origins |
| `packages/session/tests/sessionTimers.test.ts` | 7 / 7: tick, self-arming, visibility freeze / bounded resume, budget pause |
| `packages/session/tests/frameGate.test.ts` | 6 / 6: the prototype's 3 FrameGate tests, the two policies |
| `packages/session/tests/semantic.test.ts` | 12 / 12 (hand-derived events) |
| `packages/session/tests/contract.test.ts` | 60 / 60: real guest frames, trees and envelopes against the JSON Schema |

Typecheck: `tsrs --noEmit -p tsconfig.json` (tsrs 0.18.0-ts7.1.0-dev.20260929, the version
slock's root `package.json` pins) passes in all five packages. It was introduced in this
step; the tsc results recorded for steps 1 and 2 below are tsc results. `pnpm -r run build`
(esbuild + `tsc` for declarations) builds all five.

Test changes in existing files: `genuiFrame` / `genuiRuntime` literal ids and epochs;
`genuiCells` reads `needsFullSnapshot` instead of catching `MissingPartError` and clears the
table with `TreeRefs.clear()`; `genuiOpenMode` gives each test node its own id, expects
kind "h" under web-open and "p" for div / span under portable (one test rewritten, five added).

## Not done in this step

- Everything under "Spec points ... NOT implemented" and the "Remains" column.
- `packages/state-action`, `packages/esm-loader`: not in this checkout, not touched.
- The bench has no timer sample from the fixtures (it uses one written for it), reports no
  peak memory and no wasm linear-memory size.
- `validateFrame` vectors for the session-level behaviours (source offsets, effects) do
  not exist as JSON: they are tests of this implementation only.

---

# Notes for step 2 (protocol, validator, the guest emits genui.tree/1)

(Written at step 2. Step 3 changed: `runtimeEpoch`, node ids, kinds / profiles, references, the vector format. See above.)

Design source: SPEC-v3 sections 2, 3 ("JSON 树契约") and 7, plus the architect's v4
decision on node kinds. Prototype source: slock `64956a559d`, `packages/web/src/features/genui`.
The step 1 notes follow below, unchanged; where they say the runtime sources are
byte-identical to the prototype, that held until this step (the compiler's still are).

## Decided (not open)

- **Node kind `g` has exactly three values**: `"c"` registered catalog component, `"p"`
  cross-platform primitive, `"h"` web open-mode HTML / CSS extension element.
- **Text children are bare strings.**
- **The validator sets `g`** from the catalog and the open policy; the guest's value is
  not read at all. Rule (`validate.ts`, `kindOf`): a tag in `PRIMITIVE_TAGS` is `"p"`; any
  other node that came through the open policy is `"h"`; any other node that came
  through a catalog entry is `"c"`. The guest still writes a `g` (the schema requires
  one): `"c"` for a host component marker, `"p"` / `"h"` for a lower-case tag by the same tag list.
- A renderer that meets `"h"`, or a `"c"` type it does not implement, can fall back
  deterministically: what the validator refuses is a `$notice` node whose only child is a text.

## Wire format: old -> new

Every change to `packages/runtime/src/sandboxRuntime.ts`:

| | Prototype | Now |
|---|---|---|
| What a render returns (`__render`, `__dispatch`, `__sharedLoad`, `t` of `__tick`) | JSON of an array `[header?, item*]` | JSON of `{ protocol: "genui.tree/1", runtimeEpoch, frameRevision, references?, diagnostics?, root: [item*] }` |
| `runtimeEpoch` | - | new field: the existing `codeVersion` (successful `__load` / `__loadParts` calls) |
| `frameRevision` | - | new counter `frameSeq`: frames that came out; a render that throws takes none |
| Node | `{ t, k, p, c }` | `{ i, g, t, p, e?, c }` (key order as written) |
| Node key / id | `k`: path relative to the nearest host element (`"0"`, `"k:a"`, `"0/r/2"`) | `i`: the full path from the root, the one that already keyed hook state (`"/0/r"`, `"/0/r/k:a/r"`). `k` is gone. |
| Kind | - | `g`: `"c"` for `{ $host }` types, else `"p"` if the tag is in the primitive list, else `"h"` |
| Handlers | in props: `p.onClick = { $fn: id }` | out of props: `e.click = { h: id, e: runtimeEpoch }`. `e` is absent when the node has no handler. The id numbering is unchanged (0.. by position, children before their parent; negative inside a kept part). |
| Event name | the prop name | the prop name without `on`, first letter lowered (`eventName`) |
| A function under a prop name that is not `on` + capital letter (`render`, `onclick`) | sent as `{ $fn }` (the host dropped it) | not sent, no handler id is taken; the frame gets a `PROP_DROPPED` diagnostic |
| Duplicate React key among siblings | made unique with `#index`, silently | the same, plus a `DUPLICATE_KEY` diagnostic |
| `diagnostics` | - | new: at most 8 per frame (`note`), only for what was rendered in that frame (a kept part is not walked again, so it reports nothing again) |
| Reference mode header | first array item `{ $e: refEpoch }` | envelope field `references: { epoch: refEpoch }`; present exactly when references are on |
| Part definition | `i: id` on the node | `d: id` on the node (`i` is now the node id) |
| Reference | `{ r: id }` | unchanged |
| `__tick` result | `{ t: tree or null, r, n, c }` | `{ t: frame or null, r, n, c }` |

Not changed: the guest global `raft`, hooks, cells, timers, shared state, `__dispatch(id, argsJson)`
and its argument format (`$event`), the handler tables, when a ref epoch ends, limits.

`packages/runtime/src/sandbox.ts`: comments only, plus `import type { GuestFrame }` and the
exported type `TickResult`. It returns the guest's JSON text as it is (no parse on the
hot path). **The host envelope fields are not added here**: marked `TODO(session step)` in
the file header. `validateFrame` takes them as `options.envelope` and returns the complete
`envelope`. `dispatch()` still takes a bare handler id and nobody checks a binding's epoch
or the frame revision yet; that check belongs to the session.

## Validator: differences from the prototype's `validateTree`

- Input is a frame; the envelope is checked first (`UNSUPPORTED_PROTOCOL`, `INVALID_FRAME`: empty tree, `envelope: null`).
- The registry is the `catalog` argument. Open mode is on when the catalog has `open` (it was `options.open`).
- Output node is `{ i, g, t, p, e, c }` (it was `{ t, k, p, c, o? }`); `o: true` became `g: "h"` or `"p"`.
- `$unknown` (`p.name`) and `$notice` (`p.code` `tooDeep` / `tooLarge`, `p.limit`) are one type now:
  `$notice`, kind `"c"`, `p.code` a diagnostic code, the English text fallback as the only child.
- Everything that was only counted is also a diagnostic. `stats` has `droppedEvents` and `diagnosticsOmitted` in addition.
- Handlers: the `handler` prop kind is gone; a component lists `events`. In open mode an event name must match
  `^[a-z][A-Za-z]{1,40}$` (the prototype's `on[A-Z][A-Za-z]{1,40}` without `on`); any `on*` attribute left in props is a string handler and is dropped.
- A reference in a frame when no `TreeRefs` was given throws `MissingPartError` (the prototype would have shown an unknown node).
- A node without a string `t` is an `INVALID_NODE` notice (it was `$unknown` with the name `?`).
- A registered name in the wrong place (svg child outside svg, component inside svg) is `UNSUPPORTED_CAPABILITY`, an unregistered capitalised name `UNKNOWN_COMPONENT`.
- `propSchema`: a pattern's `chars` is the regex source text (a catalog is JSON). `openMode`: the lists are a policy object; `WEB_OPEN_POLICY` is the prototype's.
- `scopeCss.ts` and `motion.ts` are byte-identical. Neither they nor `openMode.ts` need the DOM. `isSafeUrl` and `openUrl` call `new URL(...)`
  as in the prototype: the WHATWG URL parser is the validator's one platform dependency (declared in `src/url.d.ts`; a Kotlin port needs an equivalent).
- Kept as it was, on purpose: unknown inside `<svg>` gives no notice node (only the diagnostic); a children array below level 40 is too deep even when empty;
  string cut / number clamp rules; `ariaLabel` from `<title>`; ids prefixed; `<a>` gets `target` / `rel`.

## DECISION NEEDED

The 17 items that were listed here were ruled on (DECISIONS-17): they are in the table
"Decided (Cody, v5 section 14)" of the step 3 notes above, each with what was implemented
and what remains.

## Tests

Brought back from the prototype (bodies changed only for the encoding; each file says how):

| Prototype | Now |
|---|---|
| `tests/genuiCells.test.ts`: "every prefix: the tree with cells is the tree without" (21 sources + "the cells do skip work"), "cells under state, handlers, effects and timers" (7) | `packages/runtime/tests/genuiCells.test.ts` |
| `tests/genuiOpenMode.test.ts` (whole file) | `packages/validator/tests/genuiOpenMode.test.ts` |
| `tests/genuiStreamCompiler.test.ts`, `describe("shareTree")` | `packages/validator/tests/shareTree.test.ts` (+1 test for kind / id / epoch) |

Still skipped: `describe("FrameGate")` (session step); the react-markdown, legacy-repair and agent-guide tests (as in step 1).

Changed runtime tests: `genuiRuntime`, `genuiTimers`, `genuiSharedState` read `.root` of the frame and `e.<event>.h` instead of `p.<prop>.$fn`; two literal trees were rewritten.
`genuiStreamCompiler` compares the frames' `root` (two blocks that reach the same program by different ways do not count loads alike).
New: `packages/runtime/tests/genuiFrame.test.ts`, `packages/protocol/tests/protocol.test.ts` (ajv, draft 2020-12, a devDependency of that package only), `packages/validator/tests/vectors.test.ts`.

Results, each as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0), after the last source change:

| File | Tests passed |
|---|---|
| `packages/protocol/tests/protocol.test.ts` | 13 / 13 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 14 / 14 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 37 / 37 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (27 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiFrame.test.ts` | 7 / 7 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (17 s) |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (35 s) |

`tsc --noEmit -p tsconfig.json` passes in all four packages; `pnpm -r run build` builds all four.

Checked once by hand, not an automated test: every frame the guest produced while streaming the 13 corpus and adversarial sources with cells and references on passed `genui.tree.v1.schema.json`, and every validated tree passed `$defs/validatedItems` (the runtime package has no JSON Schema validator among its dependencies).

## Not done in this step

- Session, renderers, state / actions, ESM loading (out of scope).
- The host envelope fields are not stamped by `sandbox.ts`, and stale events are not refused (session step).
- No Kotlin run of the vectors. Their expected values come from this validator (`scripts/write-vectors.mjs`) and were read case by case, not derived independently.
- No measurement of what the longer ids and the envelope cost per frame.
- `packages/protocol/vectors/limits.json` is 389 KB (two frames of 5000 nodes).

---

# Notes for step 1 (faithful move)

Source of truth: slock repo, commit `64956a559d`, `packages/web/src/features/genui` and
`packages/web/tests`. Paths below are relative to `packages/web/` there.

## Deviations from the prototype source

Library sources: **none**. Checked with `diff -r` / `cmp` against the files at the commit:

- `packages/compiler/src/{streamCompiler.ts,emit.ts,sucrase/**}` = `src/features/genui/stream/**`, byte-identical (the relative imports between them did not need to change because the directory moved as a whole).
- `packages/compiler/src/streamText.ts`, `packages/runtime/src/{sandboxRuntime.ts,sandbox.ts,tickBudget.ts}`: byte-identical.

New files (not in the prototype):

- `packages/compiler/src/index.ts`: re-exports `StreamCompiler`, `compileTolerant`, `compileStrict`, the types `StreamCompileResult`, `CellOptions`, `CellDefinition`, `CompiledStatement` (everything `streamCompiler.ts` exports) and `streamDisplayText`.
- `packages/runtime/src/index.ts`: `export *` of `sandbox.ts` and `tickBudget.ts`, and `SANDBOX_RUNTIME`.
- Build scripts, `package.json`, `tsconfig*.json`, `vitest.config.ts`.

Things that are not source changes but are choices of this step:

- The IIFE global is named `GenUICompiler` (the name the earlier benchmark, `bench-compiler/compiler-only.ts`, used). It additionally carries `streamDisplayText` because the bundle is built from the package entry.
- `dist/index.js` of each package is bundled by esbuild rather than emitted by tsc: the prototype's imports have no file extensions (`moduleResolution: bundler`), and adding them would have touched every vendored file.
- `tsconfig` flags are the prototype's (`strict`, target ES2022, bundler resolution). The compiler is checked with `lib: ["ES2022"]` and `types: []`; the runtime with `lib: ["ES2022", "DOM"]` because `sandbox.ts` uses `performance.now()` and `console.error`.
- `vitest` resolved to 5.1.0 (`^5.0.3` as in the prototype), `typescript` 6.0.3, `esbuild` 0.28.2. `testTimeout: 0` / `hookTimeout: 0` / `pool: "forks"` as in the prototype's config; `maxWorkers: 1` is also set in the config files.

## Cut dependencies

None were needed: `streamCompiler.ts`, `emit.ts`, the parser fork, `streamText.ts`, `sandboxRuntime.ts`, `sandbox.ts` and `tickBudget.ts` import nothing app-specific at the commit. `sandbox.ts` imports only `quickjs-emscripten-core` (and, dynamically, the two `@jitl` variants) and `./sandboxRuntime`. So no injected interface was introduced.

Kept as it is, to be looked at in later steps (not changed here, because that would be a redesign):

- The guest global is still called `raft` (`raft.reply`, `raft.openLink`), and `BlockCallbacks` still has `onReply` / `onOpenLink`. They are already callbacks injected by the caller, with no import of the app; only the name is app-flavoured.
- `sandbox.ts` keeps module-level state (one shared QuickJS runtime, one deadline) and calls `console.error` when a host callback throws.
- The parser fork keeps module-level singleton state (one parse at a time).

## Left out

- Legacy compile path: `compile.ts` (`compilePartial`), `repair.ts`, the npm `sucrase` dependency. The streaming compiler does not import them. The 9-line `compile` function alone is copied into `packages/runtime/tests/helpers/legacyCompile.ts` because the prototype's runtime tests load their sources with it and the streaming test uses it as the reference; `sucrase@3.35.1` is a devDependency of `@genui/runtime` for that only.
- Everything else in the feature directory (registry, validators, shareTree, frameGate, open mode, CSS scoping, motion, GenUI components, shared-state store, replay, lab): later steps.

## Tests

Changes in ported tests are import paths, plus the removal of the blocks listed as skipped. Test bodies are unchanged.

| Prototype test file | Ported | Skipped, and why |
|---|---|---|
| `tests/genuiStreamCompiler.test.ts` | `compileTolerant` cases, `StreamCompiler` freezing, "every prefix: valid JavaScript, incrementally the same" -> `packages/compiler/tests/`. "every prefix: the tree never shrinks ... the end is the reference's" -> `packages/runtime/tests/` (needs the sandbox; `@genui/compiler` is a devDependency there). | `describe("shareTree")` (2 tests): `shareTree.ts` and the `VNode` type of `registry.tsx` belong to the protocol step. |
| `tests/genuiCells.test.ts` | `describe("the emitter: which elements become cells")` -> `packages/compiler/tests/`. | "every prefix: the tree with cells is the tree without", "cells under state, handlers, effects and timers": their `Streamer` needs `validateTree`, `TreeRefs`, `MissingPartError`, `HOST_COMPONENT_NAMES` (`registry.tsx`, imports React and raft-ui) and `shareTree`. `describe("FrameGate")`: `frameGate.ts` is not in this step. **Consequence: the guest's cells and references (`__c`, `__f`, `__delta`, `cellStats`, `render(true)`) are moved but have no test here until the validator step.** |
| `tests/genuiStreamText.test.ts` | `describe("streamDisplayText")` -> `packages/compiler/tests/`. | "a genui fence in a message that is still arriving": needs react, react-dom/server, react-markdown and `genuiSource.ts`. |
| `tests/genuiRuntime.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiTimers.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiSharedState.test.ts` | `describe("useSharedState")` -> `packages/runtime/tests/`. | `describe("genuiBlockIndexAt")`: tests `genuiSource.ts`. |
| `tests/genuiStreaming.test.ts` | - | react-markdown, `genuiSource.ts`, legacy `compilePartial`. |
| `tests/genuiRepair.test.ts` | - | legacy path only. |
| `tests/genuiOpenMode.test.ts` | - | registry, open mode, CSS scoping, motion. |
| `tests/genuiAgentGuide.test.ts` | - | registry and the agent guide. |

Fixtures: `tests/fixtures/genuiExamples.ts` (one import path changed), `lab/largeSource.ts`, `lab/adversarialSources.ts`, copied to `test-fixtures/`. `lab/cellSources.ts` and `lab/labSources.ts` are only used by the skipped parts.

## Test results

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0).

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (26 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (15 s) |

`tsc --noEmit` passes for both packages (sources and tests).

Bundle: `packages/compiler/dist/compiler.iife.js` 271,564 bytes (39,807 gzip); `compiler.iife.min.js` 93,846 bytes (23,457 gzip). Both were loaded once into a QuickJS context (quickjs-emscripten 0.32.0, wasm) by hand: `GenUICompiler.compileStrict` and `new GenUICompiler.StreamCompiler(true, {}).update(...)` gave the outputs the tests expect. That check is not an automated test yet.
