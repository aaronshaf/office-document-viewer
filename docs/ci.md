# CI & Deployment

CI is designed to stay fast by running only the checks a change can actually break, powered by the change-aware planner in [`tools/validation/src/ci/runAffected.ts`](../tools/validation/src/ci/runAffected.ts).

## Four-tier workflow

| Tier | Trigger | Mode | What runs |
|------|---------|------|-----------|
| **1. Local pre-commit** | `.githooks/pre-commit` (`pnpm hooks:install`) | `precommit` | Fast, browser-free checks for staged/changed areas only (affected typecheck, Vitest, spec/facts/coverage, Tear, and Spock if installed). Docs-only edits run nothing. |
| **2. Pull requests** | `.github/workflows/ci.yml` (`pull_request`) | `pr` | Lightweight `plan` job computes affected checks against the PR base SHA. Docs/`docs/`/`research/`/`LICENSE` PRs skip all test jobs. Code PRs run affected typecheck, Vitest, spec/facts, Tear, and coverage concurrently—no Playwright browser install. |
| **3. Post-merge `master`** | `.github/workflows/ci.yml` (`push` to `master`) | `main` | Still selective against the previous commit: runs affected verification **in parallel** with 2-shard cached Playwright E2E, and only runs E2E when `core`, `paginator`, `renderer`, `viewer`, or root config changed (skipped for `validation`, `specs`, or `docs`). |
| **4. Manual full suite** | `.github/workflows/full-suite.yml` (`workflow_dispatch`) | full | Comprehensive on-demand audit: full build, all Vitest suites, `sync:facts --check`, `validate:facts`, `validate:spec`, `validate:coverage`, `validate:bench`, Tear, and 2-shard Playwright E2E. |

An optional self-hosted nightly workflow (`.github/workflows/nightly.yml`) runs deep Tear + LibreOffice oracle checks only when `vars.CI_RUNNER` is configured.

## Speed optimizations

- **Docs-only short-circuit:** `plan` runs in ~7s with Bun only (no `pnpm install`) and skips both `verify` and `e2e` when only docs, markdown, or license files changed.
- **Parallel jobs & steps:** `verify` and `e2e` run in parallel (`needs: plan`), independent verification steps execute concurrently (`--concurrency 2`), and Playwright E2E shards across 2 runners (`--shard=1/2`, `--shard=2/2`).
- **Cached dependencies & Chromium:** Both the pnpm store and `~/.cache/ms-playwright` Chromium binary are cached across runs.

## GitHub Pages deployment

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) deploys `apps/viewer` to GitHub Pages automatically on `master` pushes that touch `apps/viewer/**`, `packages/**`, or root build config (or via manual `workflow_dispatch`).

### Line-role model (GitHub Release, not git)

Trained PDF line-role weights are published as a GitHub Release asset (`model-line-role-vN`) and referenced only by
`tools/validation/ml/model-release.json` (sha256-pinned). The Pages workflow runs `pnpm models:fetch` before the build:
it verifies the hash (a mismatch fails the deploy) and copies the model under `models/` on the site so browsers load it
same-origin. With no pointer or no asset yet it is skipped and the heuristic stays in use. Publishing is manual
(`tools/validation/src/models/publishLineRoleModel.mjs --dry-run`, then `--yes`); see `tools/validation/ml/README.md`.
The pre-commit large-file guard (`stagedLargeFileGuard.ts`, 1 MB cap + blocked binary extensions) also rejects model
weight paths (`odv-gbdt-v1*.json`, `line-role-*.json`, `apps/viewer/public/models/**`): models go through releases.

