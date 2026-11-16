# Engine snapshots of the pre-merge state engine

Data a demo server wrote with the OLD state engine (`@sprout-ui/state-action` 0.1.0 as it was
at commit `02a7965`, before the rewritten engine and its V2 snapshot format were merged).
They exist so that the migration to the new format can be tested against files the old
engine really produced, and against the requests that produced them.

Two kinds of file are here.

## The `legacy-*` fixtures: whole data files, made by a script

Each fixture is two files:

| file | what it is |
| --- | --- |
| `<name>.json` | `sprout-demo.json` byte for byte as the old server left it: one line, `{ "format": 1, "engine": "<JSON text>", "host": { ... } }`. `engine` is a STRING holding the engine's own snapshot (`{ actionSeq, outbox, records }`); `host` is the demo host's records (`surfaces`, `deliveries`, `turns`, `generateSeq`, `known`, `messages`, `messageSeq`, `logId`). |
| `<name>.ledger.json` | how it was made: the old commit and the sha256 of the server build that ran, every request that was sent (method, path, body) with the status and body the OLD server answered, how each server process was stopped, what was checked in the saved file (`checkedInTheSavedFile`, with the field names), and for the two killed ones what the old server did when started again on a copy (`restartControl`). |

They are produced by `demo-server/scripts/make-legacy-fixtures.mjs`, which starts the old
checkout's BUILT server (`demo-server/dist/server.mjs`, scripted provider, no model) on a
temporary data directory and drives it over HTTP:

```
node demo-server/scripts/make-legacy-fixtures.mjs --old=<path to a checkout at 02a7965, built> --out=test-fixtures/engine-snapshots
```

(`--only=quiet,unfinished-action,generate-running` makes some of them; `--keep-temp` keeps
the temporary directories.) The script only reads and runs the old checkout. It checks
every answer it relies on and stops without writing a fixture when one is not as expected.

All inputs are synthetic. The same conversation opens every fixture (requests 1 to 11 of each
ledger), in the scope `channel-generative-ui`, by the viewers `fixture-a` and `fixture-b`:

1. two chat messages, each answered with an interface: `a to-do list` (surface `ui-1`) and
   `a counter` (surface `ui-2`);
2. on `ui-1`: an `init`, two `set`s (revisions 1, 2, 3), a write by the other viewer on
   revision 1 (answered `conflict`, revision stays 3), and the second `set` sent again with
   the same `operationId` and body (the same answer, revision stays 3);
3. the action `reply` with `{ "text": "summarize" }` (requestId `act-req-1`): accepted
   (`queued`, actionId `act_1`), delivered, finished. The scripted agent reads the state and
   patches `summary` (revision 4); its reply is the message `r_act_1`;
4. the same action sent again: `duplicate`, the same `act_1`;
5. a read of the state and of the message log (what a migrated file must still answer).

Nothing was ever written to `ui-2`: it is in `host.surfaces` and in the message log, and has
NO record in `engine.records`.

### `legacy-quiet.json`

The conversation above, then the server was stopped with SIGTERM (exit 0); every turn had
finished. In the file: all three answers `done`; `host.deliveries.act_1` is `done` with one
attempt and a journal of two tool calls (`read_state`, `patch_state`); `ui-1` is at revision
4 with 4 operation results and 1 action receipt. The four results are the `init`, the two
`set`s and the AGENT's patch (stored under the operation id `agent:demo:act_1:patch:2`). The
conflicting write `op-stale-1` left NO record: the old engine keeps a result only for a
write it accepted, so that id is still unused in the file (the ledger has the `conflict`
answer it got).
`engine.outbox` still HOLDS `act_1`: the old host leaves a delivered entry out only in a
write that comes after the one that recorded the delivery, and no such write followed. An
entry in the outbox whose delivery is `done` is settled, not pending.

### `legacy-unfinished-action.json`

The conversation, one more `set` (revision 5), a clean stop; then the same old server was
started again on the same file with slow answers (`SPROUT_SCRIPTED_DELAY_MS=5000`), a second
`summarize` action was sent (requestId `act-req-2`, answered `queued`, actionId `act_2`), and
the process was killed with SIGKILL while that action's turn was running. What shows the
action as accepted and not finished:

- `engine.outbox` has the entry `act_2` (and only it: `act_1` was left out by the later writes);
- `host.deliveries.act_2`: `status` `"running"`, `attempts` 1, and a `journal` of the turn's two
  tool calls. The second one, the patch of `summary` on revision 5, is already APPLIED: `ui-1`
  is at revision 6 in the file;
- `host.messages[...]` `r_act_2`: `status` `"running"`, empty `text`, the two tool lines;
- `host.turns[...]` `act_2`: `"running"`.

Restart control (in the ledger; the restarted copy is not kept): the old server delivers
`act_2` again, once. The second run gets its two tool calls answered from the journal, so the
state stays at revision 6; the delivery ends `done` with `attempts` 2, the reply `r_act_2`
ends `done` with its text, and the same action sent again is a `duplicate` of `act_2`.

### `legacy-generate-running.json`

The conversation, a clean stop; then the old server was started again with slow answers
(`SPROUT_SCRIPTED_DELAY_MS=400`), a third chat message was sent (`m-fixture-0003`), and the
process was killed with SIGKILL while its answer `a_3` was being written (a reader had been
sent 72 characters by then). In the file: `a_3` has `status` `"running"`, empty `text` (an
answer's text is saved with the end of its turn), no `source`, `sourceRevision` 0 and the
surface `ui-3`, which is in `host.surfaces` and has no record in `engine.records`;
`host.generateSeq` is 3.

Restart control (in the ledger): the old server ends that answer at once as `failed` with the
error `the server restarted while this answer was being written` (version 2, still no text)
and does not run it again; the same message sent again is a `duplicate` that returns the
failed `a_3`.

### What is fixed and what is not

Fixed by the script: the scope, the viewers, every `clientMessageId`, `operationId` and
`requestId`, the gesture claim, the order of the requests; and with them the server's own
ids (`u_N`, `a_N`, `ui-N`, `act_N`, `r_act_N`), revisions and outcomes.

Not fixed, different in every run: every `at` (the old server's clock; there is no way to
set it from outside), `host.logId` (random, made with the file), and so the bytes and the
sha256 of each data file. A test should compare ids, revisions, states and outcomes, not
bytes. Exactly when the SIGKILL lands is not fixed either; the script waits for the state it
wants to be in the file first (the running delivery with both journal entries; some of the
answer sent), so the fields named above are the same in every run.

No secret is in these files: the access token of a run lives in a temporary file outside
the data directory and is deleted, and the script refuses to write a fixture or a ledger
that contains a run's token, any string of 32 or more hex characters or 43 or more base64
characters, or a token or secret by name. (The ledger's own three hashes, the commit, the
build's sha256 and the data file's sha256, are written on purpose.)

### Limits

- One old build, one provider (scripted). No model turn, no `oar` session state.
- One conversation shape: two message surfaces, one of them never written; one action
  kind (`reply`); no `saveOperations` (save-and-submit) action; no denied write; no surface
  with a generation above 1; no new source revision of an interface (`revises`).
- The requests went straight to HTTP, not through the page: operation ids are short
  readable names, not the page's generated ones, and the gesture claim is a constant.
- The slow phases use another setting of the scripted provider than the fast ones; the
  setting is not stored in the file and changes nothing in it but timing.
- The "old engine identity" the ledger records is the package name and version, the commit
  and the sha256 of the server build; the old engine's snapshot carries no version field
  of its own (`format: 1` is the demo host's file format).

## `premerge-v1.sanitized.json`: the engine part of the live demo's file

Not made by the script, and not a whole data file: it is ONLY the engine's snapshot
(`{ actionSeq, outbox, records }`, what the `engine` string of a data file holds), taken
from the file the live demo's pre-merge server wrote, and it is pretty-printed JSON.
It has 8 surfaces in three scopes (revisions 1 to 5), 21 operation results (all `accepted`),
5 action receipts (all `queued`), `actionSeq` 5 and an EMPTY `outbox`.

Before it was committed, free text was replaced: consistently, by one deterministic rule,
in every place the text occurs (the state, the bodies kept in `fingerprint`s, the stored
outcomes), and the `fingerprint` strings were serialised again compactly with the key order
kept. (That is how its preparation was described; this README's author did not prepare it
and has not checked the rule against the original.)

Its limits:

- it is real data with its real shapes (the page's generated operation ids, several
  viewers, states written by generated interfaces), but it has no host part: no message
  log, no deliveries, no turns. A migration of a whole file cannot be tested with it alone;
- nothing in it is pending (the outbox is empty), and there is no conflict or denial
  among its stored outcomes;
- there is no ledger: the requests that produced it are not known beyond what the
  fingerprints hold, so nothing can be replayed against it except by reading those;
- only free text was replaced. Scope ids, viewer ids and the text interfaces came with
  (their default values) are as they were; some scope and viewer ids contain names;
- the replacement changed the text's content, so anything that depends on the original
  words is gone by design.
