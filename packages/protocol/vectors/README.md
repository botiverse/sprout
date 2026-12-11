# Sprout V2 Cross-Platform Protocol Conformance Vectors

Language-agnostic JSON test vectors shared across **Web (TypeScript)**, **Server**, **Android (Kotlin)**, and **iOS (Swift)**.

Every platform implementing `@sprout-build/protocol` MUST execute these six suites and pass 100% of cases with zero divergence:

1. `fractional-index.vectors.json` — Deterministic base-62 ASCII-ordered list order keys (`0-9 < A-Z < a-z`).
2. `schema-validation.vectors.json` — Declarative `export const shared` validation (strict unknown-key rejection, prototype-name blocking, safe-integer-only numbers), `wake` rules (including single-stage shorthand), stage irreversibility, and `validateSchemaUpgrade` (including `entries`/`aggregate` visibility locks, lock-escape & reachability preservation, `prev = null` safety, and wake-rule upgrades).
3. `reducer-ops.vectors.json` — Authoritative 6-kind reducer with **full final snapshot equality** on every scenario, wire-envelope & op-key whitelist validation, non-adjacent stale anchors, deterministic list rebalancing on order-key overflow, `wake` matching, safe integer bounds, and 64 KiB `snapshot_too_large`.
4. `visibility-and-fallback.vectors.json` — `projectSnapshotForViewer` (**full projected snapshot equality**), `projectEventForViewer` (including summary-only anonymous broadcasts), canonical JSON determinism (code-point key order, full escape table), anti-spoofing quoted `renderPlainTextFallback`, emoji code-point truncation, and strict 2-line `formatSharedStateForAgent`.
5. `optimistic.vectors.json` — `projectOptimisticSnapshot` with `ActorIdentity` (**full projection equality**, enforcing write permissions, `itemWrite` ownership, `ifSeq`, envelope/shape validation, non-optimistic `stage.advance`, lock cancellation, and deterministic list rebalancing).
6. `vnode.vectors.json` — Fail-closed Tier 1 VNode whitelist with host `ComponentRegistryPolicy` thin-passthrough rules, controlled SVG attributes, linear $O(n)$ SVG paint validation, safe URLs, and depth/node budgets.

## Cross-Language Determinism Specification

Any implementation in TypeScript, Go, Kotlin, or Swift MUST follow these exact rules so canonical JSON, UTF-8 byte counts, snapshots, events, and fallback text match byte-for-byte:

### 1. String & Key Ordering — Unicode Code-Point Order (= UTF-8 Byte Order)
- All sorted string sequences and map keys (canonical JSON object keys, `lockedStates`, `counts` keys, anonymized `perUser` `entries`, fallback state lines, `pendingStates`, `pendingNodeIds`, VNode slot names) MUST be sorted by **Unicode scalar value (code-point) order**.
- Unicode code-point order is identical to **UTF-8 lexicographical byte order** (native `<` in Go, Rust, Python, and Swift `unicodeScalars`).
- **UTF-16 languages (JS/TS, Kotlin/JVM) MUST NOT use raw UTF-16 code-unit `<`**, because supplementary characters (`U+10000..U+10FFFF`, encoded as `0xD800..0xDFFF` surrogate pairs) sort BEFORE `U+E000..U+FFFF` in UTF-16 but AFTER `U+E000..U+FFFF` in Unicode code-point / UTF-8 order. Vector `cj-02` verifies `"\uE000"` sorts before `"🚀"` (`U+1F680`).

### 2. Numbers — V1 Lossless Safe Integers Only
- V1 shared-state numbers (`field`, `perUser`, `set`, `list.item`, `counter`) MUST be **IEEE-754 safe integers** in `[-9007199254740991, 9007199254740991]` (`±(2^53 - 1)`), lossless in JS `number`, Go `int64`, Kotlin `Long`, and Swift `Int64`.
- Floating-point numbers (e.g. `0.3`, `1.5`, `1e+21`), unsafe integers (`9007199254740992`), `NaN`, `Infinity`, and schema `integer: false` MUST be rejected by schema validation, `applySharedOp`, and `projectOptimisticSnapshot`.
- Canonical formatting: `-0` normalizes to `0` (`"0"`); all other safe integers format as optional `-` followed by plain base-10 ASCII digits with no leading zeros, decimal point, or exponent.

### 3. Canonical JSON String Escaping Table (Strict Single-Line Guarantee)
`canonicalJsonStringify` produces compact RFC 8259 JSON (no whitespace outside strings, keys recursively sorted by rule 1, numbers formatted by rule 2). Every JSON string literal MUST escape characters using this exact table (lowercase hex for `\uXXXX`):

| Input Character(s) | Canonical Output | Reason |
| --- | --- | --- |
| `"` (`U+0022`) | `\"` | RFC 8259 string delimiter |
| `\` (`U+005C`) | `\\` | RFC 8259 escape |
| `U+0008`, `U+0009`, `U+000A`, `U+000C`, `U+000D` | `\b`, `\t`, `\n`, `\f`, `\r` | Standard short JSON escapes |
| Other C0 controls (`U+0000..U+001F`) | `\u00xx` | Includes `\v`, `\x1c..1e` (Python `splitlines()`) |
| DEL & C1 controls (`U+007F..U+009F`) | `\u00xx` | Escapes `U+0085` (NEL, split by Python `splitlines()`) and C1 terminal escapes |
| `U+2028`, `U+2029` | `\u2028`, `\u2029` | Unicode Line/Paragraph Separator (JS & Python `splitlines()`) |
| Bidi controls (`U+061C`, `U+200E`, `U+200F`, `U+202A..U+202E`, `U+2066..U+2069`) | `\uxxxx` | Blocks visual spoofing / Trojan Source reordering |
| Unicode Tag chars (`U+E0000..U+E007F`) | `\udb40\udcxx` | Blocks invisible tag-character LLM prompt injection |
| `U+0000` (NUL) & Lone UTF-16 surrogates (`U+D800..U+DFFF`) | **Rejected** at validation (`\uxxxx` defensive fallback in serializer only) | `U+0000` breaks PostgreSQL `jsonb`; unpaired surrogates are invalid UTF-8 and diverge across JS, Go, and Swift. All schema, value, wire-ID (`opId`/`messageId`/`id`/`afterId`/`beforeId`/`sourceNodeId`), and VNode validators MUST reject both. |
| All other valid Unicode scalar values | Verbatim UTF-8 | Preserves CJK, emoji (valid surrogate pairs), and ASCII readability |

This guarantees that line 2 of `formatSharedStateForAgent` contains **zero** Unicode line-break characters (even under Python `str.splitlines()`), zero bidi overrides, and zero lone surrogates.

### 4. 64 KiB Snapshot Budget (`MAX_SNAPSHOT_BYTES = 65_536`) & Stage Headroom (`+2,048 B`)
- Growth operations (`append`, `add`, `set`, `update`, `move`) enforce `utf8ByteLength(canonicalJsonStringify(nextSnapshot)) <= 65_536`.
- `stage.advance` and size-reducing operations (`remove`, `clear`, `field.set(null)`) receive an additional `SNAPSHOT_STAGE_HEADROOM_BYTES = 2_048` ceiling (`67_584` bytes) so filling a collection to 64 KiB can never deadlock closing/locking a Sprout (Issue #30).
- The server is strictly authoritative for `snapshot_too_large`; clients do not enforce the 64 KiB budget locally because they hold only a visibility-filtered `ViewerSnapshot`.

### 5. Plain-Text Fallback Anti-Spoofing & Code-Point Truncation
- `renderPlainTextFallback` formats all user-controlled strings and `perUser` `counts` keys as canonical JSON string literals (`"..."`, using the rule 3 escape table), preventing inline spoofing of `[locked]`, `(empty)`, `(hidden)`, or fake counts like `yes=100, no`.
- String length limits (`string<=N`) and fallback line truncation count Unicode scalar values (code points), never UTF-16 code units, so surrogate pairs (emoji) are never split.
- When a state is locked, `renderPlainTextFallback` reserves the 9-code-point `" [locked]"` suffix BEFORE truncating the body so long values (e.g. 300 chars) never push the `[locked]` indicator off the end of the line.

### 6. Wire Validation Order, List Ownership & Deterministic Rebalancing
- `applySharedOp` and `projectOptimisticSnapshot` NEVER throw on malformed inputs (`null`, arrays in `state`, missing `op`, unknown extra keys, invalid anchors, lone surrogates).
- Fixed authoritative validation order:
  0. Strict envelope validation (plain object, allowed wire keys only, valid Unicode `messageId`/`opId` <= 128 chars, `state` matching `IDENTIFIER_PATTERN` <= 48 chars without echoing invalid input in errors, non-negative safe-int `ifSeq`, plain-object `op` with string `type` <= 32 chars).
  1. State existence (`validation_failed`), stage lock check (`stage_locked`), and write permission check (`not_writer`) before `opId` idempotency return (preventing unauthorized cross-actor `opId` replay).
  2. `opId` idempotency check.
  3. Strict op-key whitelist (reconstructing a clean canonical `op` so unknown keys NEVER enter events), `U+0000`/lone-surrogate & value/bounds validation, item existence & `itemWrite` ownership, `ifSeq` (`conflict`), `stage.advance` `to` identifier check (without echoing oversized input), and ordered-list placement.
  4. 64 KiB canonical snapshot byte budget (`snapshot_too_large`, with `+2,048 B` headroom for `stage.advance` and shrink/clear ops).
- `list.move` uses `spec.write` (collaborative prioritization) and updates **only** `orderKey`, preserving `item.seq` and `item.updatedBy` so concurrent `list.update` ops with `ifSeq` do not spuriously conflict (Issue #31); `list.update`/`list.remove` default to `itemWrite: "ownerOrAuthor"`.
- Non-adjacent stale `(afterId, beforeId)` anchors resolve against `(afterId, actualNextOf(afterId))` so duplicate order keys never occur.
- Whenever a generated fractional key exceeds `MAX_ORDER_KEY_LENGTH = 128` ASCII chars (or overflows fractional bounds), both server and optimistic projection **deterministically rebalance** all items in the list to sequential minimal keys (`a0`, `a1`, `a2`, ...) while preserving sibling items' `seq`, `owner`, and `updatedBy` (setting `rebalanced: true`). Repeated alternating moves can never brick a list.

### 7. Schema Upgrade Compatibility (`validateSchemaUpgrade`)
- Message-edit upgrades forbid removing states, changing `kind`/`read`/`anonymous`/`list.order`/`field.conflictMode`, relaxing `perUser` `entries` or `aggregate`, or tightening `write`/`itemWrite`/`stage.advance` rules or deleting `advance` edges.
- Existing stages MUST retain exact `locks`, `initial`/`stages[0]`, and `successStages`. Newly added `stage` states MUST NOT lock any state from `prevSchema`; newly added stage values on an existing `stage` state MUST NOT create new lock authority over any `prevSchema` state beyond what `prevSchema` already allowed. Terminal stages in `prev` (0 outgoing edges) MUST NOT gain outgoing edges in `next`, regardless of locks.
- **Intentional widening semantics**:
  - `itemWrite: "ownerOrAuthor" -> "writers"` is **intentionally allowed**: only the message author can edit a Sprout declaration, and the author already holds `ownerOrAuthor` rights over all items; widening opens an existing list to collaborative wiki-style editing, whereas tightening `"writers" -> "ownerOrAuthor"` is forbidden.
  - Widening `write` or `stage.advance` permissions while leaving `wake` rules unchanged is **intentionally allowed** (does not emit `INCOMPATIBLE_WAKE_ADDED`): the card's wake trigger contract itself is unchanged even though more actors are now permitted to write/advance.

### 8. Visibility, Anonymity & Live-Event Privacy Model
- `read: "own"` hides BOTH `counts` and `entries` from other viewers (exposing only `mine`).
- `read: "author"` intentionally exposes aggregate `counts` to everyone when `aggregate: "count"`, while restricting individual `entries` to the author. Declare `aggregate: "none"` to hide counts from non-authors as well.
- `read: "afterClose"` (blind poll) hides BOTH `counts` and `entries` until the locking stage is entered; only `mine` and `total` are exposed while open.
- `anonymous: true` requires a distinct `actorKey !== actorId`, zeroes stored `updatedAt` and `event.timestamp` to defeat timing correlation, strips `userId`, `seq`, and `updatedAt` from snapshot `entries` (sorted by canonical value in Unicode code-point order), emits `destroyAnonymousKeysFor` ONLY on permanent lock (`isStatePermanentlyLocked`), and **never** broadcasts individual `op` events to other viewers (non-self viewers receive ONLY `summary`). `deriveHostTransparency` derives card-wide anonymity truth (`"all" | "mixed" | "none"`) across all interactive states so decoy anonymous states cannot spoof anonymity (Issue #35).
- **Live-observation threat note**: combining `anonymous: true` with `read: "all"` and `aggregate: "count"` still updates live `counts` totals in real time as votes arrive. For protection against live timing observation, pair `anonymous: true` with `read: "afterClose"` (only `total` is emitted in live `summary` events until lock).

### 9. Optimistic Projection Parity
- `projectOptimisticSnapshot` requires `actor: ActorIdentity` and enforces parity with `applySharedOp` (envelope, lock, `write`, `itemWrite`, local `ifSeq` progression across queued pending ops so duplicate stale `ifSeq` ops reject the second with `conflict`, value/bounds, deterministic rebalance).
- Operations targeting `redacted: true` states are statically shape/permission/lock validated and recorded in `pendingRedactedOps` to wait for the server without computing over redacted placeholders or emitting false `not_found`/`over_max`.
- Only the 64 KiB `snapshot_too_large` check remains server-authoritative.

### 10. Tier 1 VNode Host Component Registry & Boundary Sanitization
- `validateVNodeTree(root, components, limits?)` fails closed when `components` is omitted or invalid (`INVALID_COMPONENT_REGISTRY`).
- Every PascalCase component tag MUST be registered in `components`. Props use component-agnostic thin-passthrough boundary sanitization: forbidden props (`dangerouslySetInnerHTML`, `innerHTML`, `as`, `html`, `srcset`, `type="password"`, etc.) and non-`http(s)` URLs (`data:`, `javascript:`, objects) are rejected, and JSON props are bounded by depth/node/char budgets.
- Controlled SVG tags allow only `ALLOWED_SVG_PROPS`; SVG paint values are capped at 128 chars and validated in strict $O(n)$ time with zero regex backtracking.
