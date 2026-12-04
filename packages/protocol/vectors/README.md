# Sprout V2 Cross-Platform Protocol Conformance Vectors

Language-agnostic JSON test vectors shared across **Web (TypeScript)**, **Server**, **Android (Kotlin)**, and **iOS (Swift)**.

Every platform implementing `@sprout/protocol` MUST execute these four suites and pass 100% of cases with zero divergence:

1. `fractional-index.vectors.json` — Deterministic base-62 ASCII-ordered list order keys (`0-9 < A-Z < a-z`).
2. `schema-validation.vectors.json` — Declarative `export const shared` schema validation, `wake` rule validation, stage irreversibility, and message-edit compatibility (`validateSchemaUpgrade`).
3. `reducer-ops.vectors.json` — Authoritative 6-kind reducer (`field`, `perUser`, `set`, `list`, `counter`, `stage`), fixed validation order, `opId` idempotency, `ifSeq` `conflict`, `stage_locked`, `not_writer`, `over_max`, `under_min`, `not_found`, `validation_failed`, `destroyAnonymousKeysFor`, and `wake` matching.
4. `visibility-and-fallback.vectors.json` — Server-side visibility filtering (`all`, `own`, `author`, `afterClose`, `anonymous`, `aggregate`, `entries`), `hasPersonalizedVisibility`, and deterministic plain-text fallback rendering.
