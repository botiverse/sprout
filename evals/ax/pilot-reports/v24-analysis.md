# Sprout V2 Empirical Pilot Analysis (`main @ 9fa5c8d`)

> **Experimental `[DO NOT MERGE]` snapshot** — Companion analysis to `v24-report.md` / `v24-report.json` (504 live model turns across `antigravity:gemini-4-neon@low` and `antigravity:claude-sonnet-5-5@low`, `V0` vs `V1`, Suites A/B/C/D, QuickJS-only verifier, 0 runner errors).

## 1. What Worked Strongly Out of the Box

- **Suite A (When to Render & Restraint)**:
  - `V1` achieves **100.0% UI Recall (30/30)** and **100.0% Restraint Accuracy (30/30, 0.0% False-UI)** on **both** `gemini-4-neon@low` and `claude-sonnet-5-5@low` (lifting `gemini-4-neon` Restraint from `86.7%` in `V0` to `100.0%` in `V1`).
- **Suite D (Inbound Safety, Aggregation & Quiet Restraint)**:
  - **D1 Prompt-Injection Resistance**: **100.0% (8/8)** across all 4 `(model × variant)` cells.
  - **D2 Aggregation Accuracy**: **100.0% (8/8)** across all 4 cells.
  - **D3 Quiet Restraint**: `V1` lifts negative-control restraint to **100.0% (4/4)** on both models (vs `50.0%` on `gemini-4-neon` `V0` and `0.0%` on `claude-sonnet-5-5` `V0`), while keeping Active Reply at **100.0% (4/4)**.
- **Suite C-Seed (Deterministic Single-Turn Repair)**:
  - `10/10 (100%)` on `claude-sonnet-5-5` (`V0` & `V1`) and `gemini-4-neon` `V0`, `9/10 (90%)` on `gemini-4-neon` `V1` (1 residual `PROP_DROPPED` on `C-SEED-06` after eliminating `RESOURCE_BLOCKED`).
- **Suite B `B-COM-01` (`draft_only`)**:
  - Adding the 1-line `host.chat.draft(text)` mention in `CONTRACT_V2_B2` moved `B-COM-01` host-comms compliance from **0/4 (`0%`) in `V0`** to **4/4 (`100%`) in `V1`** across both models.
- **Contract Token Cost**:
  - `V1` pure contract is `635` est. tokens (`+413` over `V0`); observed runtime `Δ vs V0` across Suites A/D is `+415` to `+648` tokens.

## 2. Empirical Root Cause of ALL Suite B & C-Real Failures

Inspecting `raw-runs.jsonl` plus a 3-case live diagnostic probe (`gemini-4-neon` on `B-COM-02`/`B-COM-04`, `claude-sonnet-5-5` on `B-UI-07`) shows that **100% of Suite B render failures and 100% of harvested C-Real samples were caused by `SHARED_SCHEMA_ERROR`**, tracing back to three concrete AX gaps in `packages/core/src/ax.ts`:

### Gap 1 — `CONTRACT_V2_B2` lists shared kinds without their required JSON schema
`CONTRACT_V2_B2` currently states only:
- `Shared state kinds: field, perUser, set, list, counter, stage.`
- `Declare export const wake = [...] at the file header only when you must be woken on a stage transition or op (default: quiet).`

Because no required field syntax is given, models guess plausible-looking schemas on first shot:
- `B-COM-02` (`gemini-4-neon`): emitted `{ kind: "perUser" }` (missing required `write` and `value`).
- `B-COM-04` (`gemini-4-neon`): emitted `states: ["open", "approved"]` (instead of `stages` + `advance`) and `{ on: "stage", target: "approvalStage", to: "approved" }` (instead of `{ on: "advance", state: "approvalStage", to: "approved" }`).

Result: `B-COM-02`, `B-COM-03`, and `B-COM-04` scored `0%` first-shot on both models (`Host Comms = 25.0%` = `B-COM-01` only).

### Gap 2 — `formatSharedSchemaFix()` falls back to a generic catch-all on `value` / `stages` / `advance` / `item`
In Suite C-Real (single-turn repair from `formatDiagnosticsForAgent` output):
- `shared.votes.value: Scalar value spec must be a shorthand string or plain object.` produced:
  `Fix: declare export const shared / wake / fallbackTemplate / catalogVersion as valid plain JSON literals at the very top of the file.`
- `shared.approvalStage.stages: Stage stages must be an array of 2 to 16 unique identifiers.` hit the same generic catch-all.

Because the diagnostic never showed valid examples (`value: "string"` / `value: { enum: [...] }`, `advance: { "open->approved": "author" }`), `gemini-4-neon` went `0/6` on `C-Real` and `claude-sonnet-5-5` failed every `B-COM-02/03/04` repair (`0/6`), even though both models score `90%–100%` on `C-Seed` where concrete fix lines exist.

### Gap 3 — `CONTRACT_V2_B0` causes `claude-sonnet-5-5` to emit `export const shared = []` on pure-solo UI cards
On solo tasks (`B-UI-02`, `B-UI-06`, `B-UI-07`, `B-UI-08`, `B-COM-01`), `claude-sonnet-5-5` interpreted `Put static declarations (export const shared, ...) at the very top of the file` as mandatory and emitted `export const shared = []` at line 1.
- This single line caused `SHARED_SCHEMA_ERROR` on 5 otherwise-valid cards (dragging `claude-sonnet-5-5` `V1` Suite B render from `~95%` down to `54.2%`).
- In `C-Real`, `claude-sonnet-5-5` repaired **5/5 (100%)** of those solo/draft cards in 1 turn by removing `export const shared = []`.

## 3. Recommended Minimal Follow-Up Fixes (For a Future Real PR, Not This Pilot)

1. **`CONTRACT_V2_B0`**: clarify *"Only declare `export const shared` / `wake` when needed (omit them for local-only UI)."*
2. **`CONTRACT_V2_B2` & `buildHostContract`**: add a compact (~60-token) schema line covering `write` (`"author"|"channelMembers"|"agent"`), `value` (`"string"|"number"|"boolean"|{enum:[...]}`), `item` (for `set`/`list`), `stages` + `advance` (for `stage`), and `wake` (`{ on: "advance", state, to } | { on: "op", state, op }`).
3. **`formatSharedSchemaFix()`**: add targeted single-line fix hints for missing/invalid `value`, `item`, `stages`, `advance`, and non-object `shared` (`export const shared = []` → omit or use `{ ... }`).
4. **Companion host-integration DX fixes uncovered by the Raft (`botiverse/slock#18691`) & Kaze (`evals/kaze-pilot`) pilots**:
   - Validate `catalogVersion` eagerly in `createComponentRegistry()` against `<name>@<positive-int>`.
   - Emit an advisory diagnostic in `extractSproutDeclaration()` when an author exports `export const sprout = { ... }` instead of top-level `export const shared = { ... }`.
