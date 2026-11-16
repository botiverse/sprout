## Earlier run: step 3 (before the finish transaction and the step 5 rulings)

Same machine, same script, commit `6573d62` (2026-11-16). Kept by hand in `scripts/bench-history.md`; not measured again. At that commit a finish started a new guest instance without the transaction (the old instance was disposed first), a dispatch cut its arguments instead of checking them, and the guest runtime had no entry guard and no origin tracking.

| Measure | Step 3 |
|---|---|
| `createSurface`, first of the process | 15.9 ms |
| `createSurface` after that | p50 2.08 ms, p95 2.95 ms |
| appendSource, large (345 nodes), default, 16 / 64 / 256 | p95 2.56 / 3.40 / 3.40 ms |
| appendSource, large, cells, 16 / 64 / 256 | p95 0.56 / 0.80 / 1.14 ms |
| finishSource after a 64-character stream: small / medium / large / form / counter (default) | p95 2.78 / 3.18 / 6.69 / 2.54 / 2.15 ms |
| one-shot setSource: small / medium / large | p95 0.72 / 1.14 / 4.16 ms |
| dispatch: small / large / form / counter | p95 0.28 / 2.76 / 0.14 / 0.03 ms |
| tick, 242 nodes, every tick renders | p50 1.76 ms, p95 1.80 ms |
| QuickJS used per surface (medium) | 176 KiB; 20 surfaces 3514 KiB |
