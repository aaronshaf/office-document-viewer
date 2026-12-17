# Verification & Testing

Every layer of the engine has a dedicated, repeatable verification gate. Run individual gates directly or let `pnpm validate:precommit` pick only what your current diff can affect.

## Verification layers

- **Unit & property tests (`vitest`)** — Parser, paginator, renderer, viewer, and validation unit tests plus `fast-check` property-based tests.
- **Executable spec conformance (`pnpm validate:spec`)** — Builds synthetic `.docx` / `.odt` / `.odp` packages from raw XML, validates IR soundness, renders HTML, and asserts ECMA-376 / ODF / WAI-ARIA clauses. See [research/ecma376-docx-compliance.md](../research/ecma376-docx-compliance.md).
- **Formal Lean facts conformance (`pnpm validate:facts`)** — Evaluates vendored CC0 specification suites and paired cross-format fixtures (`DOCX ↔ ODT`, `PPTX ↔ ODP`, Alloy counterexamples) synced from [`aaronshaf/office-format-facts`](https://github.com/aaronshaf/office-format-facts). Verify vendored integrity offline with `pnpm sync:facts --check`. See [research/facts-compliance-matrix.md](../research/facts-compliance-matrix.md).
- **Corpus integrity & recall (`pnpm validate:coverage`)** — Parses the academic, multilingual, RTL/CJK, and synthetic validation corpus, enforces zero IR violations and academic `Verified` grades, and checks XML→HTML word conservation against a ratcheted baseline.
- **Mutation-audited oracles (`pnpm test:oracles`)** — `@tanstack/oracles` specifications hardened against mutation testing across critical archive, XML, sanitization, numbering, math, fields, style, table, and chart modules.
- **Concurrency & formal state machines (`pnpm test:tear`, `pnpm test:spock`)** — Deterministic async race-condition testing with `@anomaly/tear` and TLA+-style state-machine verification under `specs/` (optional local `spock` CLI).
- **LibreOffice text oracle & SSIM visual parity (`pnpm validate:oracle`, `pnpm validate:visual`)** — Compares reading-order text recall and 8×8 windowed SSIM pixel similarity against LibreOffice PDF exports.
- **Browser E2E & accessibility (`pnpm test:e2e`)** — Desktop and mobile Playwright runs against the built viewer app with `axe-core` checking for zero critical or serious accessibility violations.
- **Performance benchmark gate (`pnpm validate:bench`)** — Guards parse and render latency against regressions.

## Command reference

| Command | Purpose |
|---------|---------|
| `pnpm dev` | Run the viewer dev server |
| `pnpm build` | Build and typecheck all workspace packages |
| `pnpm typecheck` | Typecheck all packages without emitting |
| `pnpm test` | Run the full Vitest suite |
| `pnpm test:oracles` | Run mutation-audited oracle suites |
| `pnpm test:tear` | Run Tear concurrency stress tests |
| `pnpm test:spock` | Run Spock state-machine checks (requires `spock` CLI) |
| `pnpm validate:precommit` | Change-aware fast pre-commit checks |
| `pnpm validate:spec` | Run the executable ECMA-376 / ODF spec suite |
| `pnpm validate:facts` | Run the `office-format-facts` Lean conformance harness |
| `pnpm sync:facts --check` | Verify SHA-256 checksums of vendored facts fixtures |
| `pnpm sync:facts --fetch --scaffold-ledger --write` | Sync a new `office-format-facts` wave and insert stub ledger rows for new fact sets (see below) |
| `pnpm validate:coverage` | Run corpus integrity & recall telemetry against baseline |
| `pnpm validate:bench` | Run parse + render latency benchmarks |
| `pnpm validate:oracle` | Run LibreOffice text-order recall oracle (requires LibreOffice) |
| `pnpm validate:visual` | Run pure-TS SSIM visual parity comparison |
| `pnpm test:e2e` | Run Playwright + `axe-core` E2E suite |

## Syncing a new `office-format-facts` wave

Counts (fact sets, facts, suites, cases) and the commit SHA in the facts tests are derived from the vendored snapshot, so a wave sync no longer needs hand-edited totals:

1. `bun tools/validation/src/facts/syncFacts.ts --fetch --scaffold-ledger --write` — fetches the sibling `../office-format-facts`, re-vendors `origin/main`, rewrites `UPSTREAM.json`, and inserts a stub `FACT_SET_COVERAGE` row (`unimplemented`, `spec-clause`, `verifiedBy: [T_SPEC]`, note `TODO triage`) for every new in-scope fact set at the `@scaffold-ledger` marker in `tools/validation/src/facts/factsLedger.ts`. Drop `--write` to only print the stubs; run `--scaffold-ledger` alone to scaffold against the already-vendored snapshot.
2. Triage each stub: read the new fact set, check the code in `packages/core/src` (and the renderer), and give each fact an honest `implemented | partial | unimplemented` row with real owner files and an existing test (see `factsLedgerRollupFacts.ts` for the per-fact style). `factsLedger.test.ts` fails while any `TODO triage` note remains.
3. `pnpm typecheck && bunx vitest run tools/validation/tests/factsLedger.test.ts tools/validation/tests/factsCompliance.test.ts tools/validation/tests/factsConformance.test.ts` — any new conformance suite must pass through the viewer oracle (`tools/validation/src/facts/viewerOracle.ts`). Lower the `*_CEILING` ratchets in `factsLedger.test.ts` if you improved them; they only move down.
4. `bun tools/validation/src/visual/exportStatusReport.ts --no-deep-pages` to refresh `apps/viewer/public/status/parity-report.json`, then commit.

Out-of-scope suites (`spreadsheet-*`, `formula-semantics`) are excluded at sync time; `UPSTREAM.json` records their names and case counts (`excludedSuites`, `excludedSuiteCases`) so `vendored + excluded` reconciles with the upstream totals.
