# Sprout V2 Cross-Platform Protocol Conformance Vectors

Language-agnostic JSON test vectors shared across **Web (TypeScript)**, **Server**, **Android (Kotlin)**, and **iOS (Swift)**.

Every platform implementing `@sprout/protocol` MUST execute these six suites and pass 100% of cases with zero divergence:

1. `fractional-index.vectors.json` — Deterministic base-62 ASCII-ordered list order keys (`0-9 < A-Z < a-z`).
2. `schema-validation.vectors.json` — Declarative `export const shared` validation (including strict unknown-key rejection & prototype-name blocking), `wake` rules (including single-stage shorthand), stage irreversibility, and `validateSchemaUpgrade`.
3. `reducer-ops.vectors.json` — Authoritative 6-kind reducer, exact final snapshots, exact fractional order keys, non-adjacent stale anchors, `order_key_overflow`, `wake` matching, safe integer bounds, and 64 KiB `snapshot_too_large`.
4. `visibility-and-fallback.vectors.json` — `projectSnapshotForViewer`, `projectEventForViewer`, anonymous entry metadata stripping & value sorting, newline-spoofing defense in `renderPlainTextFallback`, emoji code-point truncation, and unbreakable canonical-JSON `formatSharedStateForAgent`.
5. `optimistic.vectors.json` — `projectOptimisticSnapshot` (enforcing the exact same bounds/schema validation as `applySharedOp`, non-optimistic `stage.advance`, lock cancellation of delayed `list.remove`) and `toWireOp` hygiene.
6. `vnode.vectors.json` — Strict Tier 1 VNode whitelist (catalog components, named `slots`, controlled SVG, safe URLs, recursive nested-prop checks, depth & node budgets).

## Cross-Language Determinism Rules

1. **Canonical JSON & 64 KiB Snapshot Budget (`MAX_SNAPSHOT_BYTES = 65_536`)**
   - `canonicalJsonStringify` produces compact RFC 8259 JSON with object keys recursively sorted in strict ASCII / UTF-16 code-point order (`a < b`), `-0` normalized to `0`, and raw UTF-8 characters unescaped (only JSON-required control escapes).
   - Snapshot byte budget is computed as `utf8ByteLength(canonicalJsonStringify(nextSnapshot)) <= 65_536`. The server is authoritative for `snapshot_too_large`; clients do not reject locally on 64 KiB.
2. **Lossless Safe Integer Range**
   - Counters and integer `number` schemas are bounded to `[MIN_SAFE_INT, MAX_SAFE_INT] = [-9007199254740991, 9007199254740991]` (`±(2^53 - 1)`), which is lossless in JS `number`, Go `int64`, Kotlin `Long`, and Swift `Int64`.
3. **Canonical Number Formatting**
   - `-0` is always normalized to `0` (`"0"`).
   - Safe integers format as plain base-10 digits with no decimal point (`42` -> `"42"`).
4. **Deterministic Ordering**
   - All map/record keys emitted in fallback lines, locked state lists, `counts` maps, and canonical JSON are sorted in strict ASCII code-point order (`a < b ? -1 : a > b ? 1 : 0`), never language-specific map insertion order.
   - Anonymous `perUser` `entries` omit `userId`, `seq`, and `updatedAt` completely and are sorted by canonical string value ascending so submission order cannot be correlated with the event timeline.
5. **Unicode Code-Point Length & Truncation**
   - String length constraints (`string<=N`) and fallback line truncation count Unicode scalar values (code points), never UTF-16 code units, so surrogate pairs (emoji) are never split.
6. **List Ordering & Ownership Semantics**
   - `list.move` uses `spec.write` (shared prioritization by any writer), while `list.update` and `list.remove` default to `itemWrite: "ownerOrAuthor"`.
   - Fractional order keys are capped at `MAX_ORDER_KEY_LENGTH = 128` ASCII chars (`order_key_overflow`). Non-adjacent stale `(afterId, beforeId)` anchors resolve against `afterId`'s actual immediate neighbor so duplicate keys never occur. Reducers never throw.
7. **Blind Poll `afterClose` Semantics**
   - Before a stage locks an `afterClose` `perUser` state, only `mine` and `total` (participation count) are exposed — `counts` and `entries` remain hidden until lock.
8. **VNode Whitelist Rules**
   - Tier 1 VNodes allow only registered PascalCase host components and `CONTROLLED_SVG_TAGS`. Any prop key starting with `on` (case-insensitive) is forbidden at any nesting depth; interactive handlers MUST travel via the `events` handler-ID map.
