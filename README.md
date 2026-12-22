# owners_check

A lightweight, hierarchical replacement for GitHub's `CODEOWNERS` — **built especially for monorepos**, without the noisy auto-review notification spam.

Instead of maintaining a single monolithic `CODEOWNERS` file at the repository root, place simple `OWNERS` files directly inside each service, package, or directory they govern. Unlike native `CODEOWNERS`—which automatically requests reviews and floods entire teams with notifications on every PR—`owners_check` stays silent while PRs are in progress and only verifies that an eligible owner has approved.

> **Runtime:** Node.js 24 (`using: 'node24'`) · **SDKs:** `@actions/core` + `@octokit/rest` · **Zero runtime npm dependencies.**
> **Recommended setup:** Run on `ubuntu-slim` (cheaper 1-vCPU container runner) with a **sparse checkout of `**/OWNERS` from the default branch**—zero tree/blob API calls and tiny checkouts even on massive monorepos.

---

## Quick Start (Monorepo in an Organization with Teams)

### 1. Add `OWNERS` files across your monorepo

```text
# OWNERS (repo root — inherited by default)
@acme/platform

# services/payments/OWNERS (exclusive to payments team)
set noparent
@acme/payments

# packages/ui/OWNERS (adds frontend team alongside @acme/platform)
@acme/frontend
```

### 2. Add `.github/workflows/owners-check.yml`

The easiest setup calls the bundled **reusable workflow**, which automatically runs on `ubuntu-slim`, sparse-checks out `**/OWNERS` from both the default branch (`.owners-default`) and the PR head (`.owners-pr`) into separate folders, verifies both checkouts point to the expected refs, and runs the action at the exact same version via GitHub's `$/` self-repository reference:

```yaml
name: Owners Check

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  merge_group:
    types: [checks_requested]

permissions:
  contents: read
  pull-requests: write
  statuses: write # Deduplicates pull_request & pull_request_review into one "owners-check" status

jobs:
  owners:
    uses: ludocrata/owners_check/.github/workflows/reusable-owners-check.yml@v1
    secrets:
      # Required only when using @org/team entries (GitHub App token or fine-grained PAT)
      org-token: ${{ secrets.OWNERS_ORG_TOKEN }}
```

In your repository's **Branch Protection / Rulesets**, require the single **`owners-check`** status check. Because commit statuses are keyed by `(head_sha, context)`, approving a PR overwrites `owners-check` in place (`failure` → `success`) with no duplicate `(pull_request)` vs `(pull_request_review)` checks.

*(Repositories using only individual `@users` and `name[bot]` entries can omit `secrets:` and run with the default `GITHUB_TOKEN` alone. On GitHub Enterprise Server where `$/` is unavailable, or if you want custom steps, call `ludocrata/owners_check@v1` directly as shown under [Usage](#usage).)*

---

## Key Features

- **Best for monorepos:** Place an `OWNERS` file in any service or package directory; by default it covers all files in that directory and its subdirectories—no monolithic `CODEOWNERS` merge conflicts.
- **No annoying `CODEOWNERS` notification spam:** Verifies approvals without auto-requesting reviews or pinging whole teams on every PR open/update.
- **Cheap and fast on `ubuntu-slim` + sparse checkout:** Single-file `esbuild` bundle on Node 24 runs cleanly on GitHub's lower-cost `ubuntu-slim` runner, and sparse-checking out only `**/OWNERS` avoids downloading large monorepo trees.
- **Hierarchical aggregation:** Child directories inherit and aggregate owners from parent directories unless explicitly disabled.
- **Cross-folder reuse (`include`):** Copy ownership rules from another directory using relative or repository-root paths, with automatic circular dependency detection.
- **Users, teams, and bots:** Grant ownership to GitHub users (`@alice`), organization teams (`@org/team-slug`), and bots (`dependabot[bot]`).
- **Flexible enforcement modes:** Supports simple approval verification, stricter per-directory approval, author-as-owner options, and audit/validate-only mode.
- **Default-branch enforcement (tamper-proof, no bulk API calls):** Reads authoritative `OWNERS` files directly from a sparse checkout of the repository's **default branch** (`ref: ${{ github.event.repository.default_branch }}`), avoiding GitHub tree-truncation limits and bulk API calls while preventing PRs from editing `OWNERS` to approve themselves. When a PR edits an `OWNERS` file, `validate-owners-on-change` validates only the modified PR-head `OWNERS` file(s).
- **Clear failure reporting:** Posts (and updates) a concise PR comment explaining which files lack approval and who can approve, plus workflow log error annotations (`::error::`) and a Job Summary.
- **Merge Queue friendly:** Succeeds as a safe NOOP on `merge_group` events by default, with an opt-in mode to enforce checks on merge queues.
- **Two actions in one repository:**
  1. `ludocrata/owners_check@v1` — PR ownership enforcement + modified `OWNERS` validation.
  2. `ludocrata/owners_check/validate@v1` — Full-repository audit of all `OWNERS` files (syntax, cycles, and live repository access).
- **Local `pre-commit` hook:** Validate modified `OWNERS` files (and optionally check GitHub access) before pushing.
- **Minimal modern stack:** TypeScript + Node 24 + official `@actions/core` & `@octokit/rest` + tiny `esbuild` bundles.

---

## `OWNERS` File Format

The `OWNERS` file language is inspired by Google's hierarchical `OWNERS` convention—popularized in open source by [Chromium](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/code_reviews.md), Android (AOSP), and Gerrit's [`code-owners` (`find-owners`) plugin](https://gerrit.googlesource.com/plugins/code-owners/+/HEAD/resources/Documentation/backend-find-owners.md)—which established upward directory inheritance, `set noparent`, and `include` directives. `owners_check` adopts a minimal, directory-scoped subset tailored for GitHub: using GitHub identities (`@user`, `@org/team`, `name[bot]`) instead of email addresses, and focusing on directory-level `set noparent` and `include` rules (without `per-file`, wildcard `*`, or cross-repository `file:` directives).

Place an `OWNERS` file in any directory (including the repository root). Lines starting with `#` and blank lines are ignored.

```text
# services/payments/OWNERS

# Optional: stop inheriting owners from parent directories
set noparent

# Optional: copy owners listed directly in another folder's OWNERS file
# (absolute from repo root or relative to this folder)
include /security
include ../shared-infra

# Owners (users, teams, and bots)
@alice
@bob
@acme-org/payments-core
dependabot[bot]
```

### Resolution Rules

1. **Default coverage:** An `OWNERS` file applies to all files in its directory and all nested subdirectories.
2. **Aggregation by default:** Effective owners for a file are the union of owners from every `OWNERS` file walking upward from the file's directory to the repository root.
3. **Stopping inheritance (`set noparent`):** Adding `set noparent` stops upward traversal at that directory, creating a clean slate so only owners defined (or included) in that `OWNERS` file apply to the directory and its descendants.
4. **Copying ownership (`include`):**
   - **Absolute path** (leading `/`): resolved from the repository root (e.g., `include /platform/security` reads `platform/security/OWNERS`).
   - **Relative path** (`./` or `../`): resolved relative to the current `OWNERS` file's directory (e.g., `include ../shared` reads `../shared/OWNERS`).
   - **Direct-only semantics:** `include` copies **only** the owners listed directly in the target folder's `OWNERS` file (plus any transitive `include` directives inside it), **not** the target folder's parent directory hierarchy. `set noparent` inside an included file does not affect the including file's own parent inheritance.
5. **Circular dependency detection:** Cycles in `include` chains (e.g., `a/OWNERS -> b/OWNERS -> a/OWNERS`) are detected via graph traversal and immediately fail the check with the full cycle path in the logs and PR comment.
6. **Uncovered files:** Configurable behavior when a modified file has no `OWNERS` file in its ancestry (`allow` or `fail`, configurable via `require-owners-for-all-files`).

---

## Usage

### 1. Pull Request Ownership Check (`ludocrata/owners_check@v1`)

Add a workflow at `.github/workflows/owners-check.yml`:

```yaml
name: Owners Check

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  merge_group:
    types: [checks_requested]

permissions:
  contents: read
  pull-requests: write # Use 'read' if comment-on-failure is set to false

jobs:
  owners:
    runs-on: ubuntu-slim # Recommended: cheaper & lightweight for fast PR checks
    steps:
      - name: Sparse checkout default-branch OWNERS files
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.repository.default_branch }}
          sparse-checkout: |
            **/OWNERS
          sparse-checkout-cone-mode: false

      - name: Verify OWNERS approvals
        uses: ludocrata/owners_check@v1
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          # Optional: required only if using @org/team entries (see Permissions below)
          # org-token: ${{ secrets.OWNERS_ORG_TOKEN }}
          mode: simple
          merge-group-behavior: noop
```

#### Inputs (`ludocrata/owners_check@v1`)

| Input | Default | Description |
| :--- | :--- | :--- |
| `token` | `${{ github.token }}` | Token for PR files, reviews, comments, and user access checks. |
| `org-token` | `""` | Optional GitHub App token or fine-grained PAT used to expand `@org/team` memberships and verify team repository access (see [Permissions & Token Strategy](#permissions--token-strategy)). |
| `mode` | `simple` | Verification mode: `simple`, `per-directory`, or `validate-only` (see [Modes](#modes)). |
| `min-approvals` | `1` | Minimum number of distinct owner approvals required per file/scope. |
| `author-counts-as-owner` | `false` | If `true`, a PR author who is listed as an owner for a file satisfies ownership for that file without requiring an external review. |
| `require-owners-for-all-files` | `false` | If `true`, fails when a modified file has no effective owners. |
| `validate-owners-on-change` | `true` | Validates syntax, circular references, and repo access whenever a PR adds or modifies an `OWNERS` file. |
| `comment-on-failure` | `true` | Posts/updates a PR comment detailing missing approvals or invalid `OWNERS` entries. Removes or updates the comment once passing. |
| `merge-group-behavior` | `noop` | Behavior on `merge_group` events: `noop` (succeed immediately) or `enforce` (verify approvals for PRs in the merge group). |
| `owners-filename` | `OWNERS` | Custom filename if you prefer a different name. |
| `owners-path` | `.` | Path (relative to workspace) containing the sparse checkout of authoritative default-branch `OWNERS` files. |
| `pr-owners-path` | `""` | Optional path containing a checkout of PR-head `OWNERS` files (skips fetching modified `OWNERS` files via API). |
| `status-context` | `""` *(or `owners-check` in reusable workflow)* | Commit status context published on the PR/`merge_group` head SHA to deduplicate `pull_request` and `pull_request_review` checks into one required check (requires `statuses: write`; falls back to failing the job if unavailable). |

#### Outputs

| Output | Description |
| :--- | :--- |
| `approved` | `'true'` or `'false'` indicating whether all ownership requirements are satisfied. |
| `missing-approvals` | JSON summary of unapproved files and their eligible owners. |

---

### 2. Repository-Wide Access & Integrity Audit (`ludocrata/owners_check/validate@v1`)

Run this companion action on a schedule (e.g., weekly) or on pushes to `main` to ensure every `OWNERS` file in the repository is valid, cycle-free, and only references users, teams, and bots that still have access to the repository:

```yaml
name: Validate All OWNERS

on:
  schedule:
    - cron: '0 9 * * 1' # Mondays at 09:00 UTC
  workflow_dispatch:

permissions:
  contents: read

jobs:
  validate-owners:
    runs-on: ubuntu-slim # Recommended: cheaper & lightweight for fast repository audits
    steps:
      - name: Sparse checkout OWNERS files only
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          sparse-checkout: |
            **/OWNERS
          sparse-checkout-cone-mode: false

      - name: Audit all OWNERS files
        uses: ludocrata/owners_check/validate@v1
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          # Optional: required if auditing @org/team entries
          # org-token: ${{ secrets.OWNERS_ORG_TOKEN }}
          check-access: true
```

> **Note:** GitHub Marketplace only lists a single root `action.yml` per repository, so `ludocrata/owners_check@v1` is the Marketplace listing while `ludocrata/owners_check/validate@v1` is directly usable via its subdirectory path.

---

## Modes

| Mode | Behavior | Best For |
| :--- | :--- | :--- |
| `simple` *(default)* | Every modified file in the PR must have at least `min-approvals` approvals from its effective owners. One reviewer who owns all modified files satisfies the entire PR. | Most repositories replacing `CODEOWNERS`. |
| `per-directory` | Every distinct `OWNERS` scope touched by the PR requires approval from an owner of that scope. | Monorepos where cross-cutting PRs need explicit sign-off from each affected area. |
| `validate-only` | Skips PR approval enforcement; only validates `OWNERS` syntax, circular dependencies, and owner repository access. | Gradual adoption, dry runs, or auditing `OWNERS` edits without blocking merges. |

---

## Pre-commit Hook

Use the built-in `pre-commit` hook to catch invalid `OWNERS` syntax, circular `include` references, and missing repository access locally before pushing.

Add to your repository's `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: https://github.com/ludocrata/owners_check
    rev: v1.0.0
    hooks:
      - id: owners-check
        # Validates modified OWNERS files (syntax + cycle detection).
        # Pass --check-access to verify GitHub repository access using
        # GITHUB_TOKEN or `gh auth token`.
        args: [--check-access]
```

The hook is declared in `.pre-commit-hooks.yaml` using `language: node`, running the same bundled TypeScript logic as the GitHub Action so behavior stays identical locally and in CI. A standalone git hook / CLI invocation (`npx owners-check validate ...`) is also supported for teams not using Python's `pre-commit`.

> **Note (Git SHA-256):** Because `ludocrata/owners_check` uses Git's SHA-256 object format, Python's `pre-commit` requires `git config --global init.defaultObjectFormat sha256` before cloning this hook (since `pre-commit` strips `GIT_*` environment variables). Note that setting `init.defaultObjectFormat=sha256` globally conflicts with SHA-1 hook repositories in the same `pre-commit` run.

---

## Permissions & Token Strategy

`owners_check` is designed around the **principle of least privilege** using the automatic `GITHUB_TOKEN` wherever GitHub's API allows.

### What works with default `GITHUB_TOKEN`

| Capability | Required `permissions:` | Works with `GITHUB_TOKEN`? |
| :--- | :--- | :--- |
| Read `OWNERS` files & repo tree | `contents: read` | Yes |
| Read PR changed files & reviews | `pull-requests: read` | Yes |
| Workflow log errors (`::error::`) & Job Summary | *(none)* | Yes |
| Post / update PR failure comment | `pull-requests: write` | Yes *(skip if `comment-on-failure: false`)* |
| Publish single deduplicated commit status (`status-context`) | `statuses: write` | Yes *(falls back to job failure on forks)* |
| Validate user collaborator access (`GET /repos/{owner}/{repo}/collaborators/{user}/permission`) | `metadata: read` *(implicit)* | Yes (same repository) |
| Validate bot account existence (`GET /users/{bot}[bot]`) | *(none)* | Yes |

### Important GitHub API Limitations (Teams & Bots)

GitHub enforces strict security boundaries on the automatic `GITHUB_TOKEN`:

1. **Organization Teams (`@org/team-slug`):**
   - `GITHUB_TOKEN` is strictly scoped to a single repository and **cannot** call organization team endpoints (`GET /orgs/{org}/teams/{slug}`, `GET /orgs/{org}/teams/{slug}/members`, or `GET /orgs/{org}/teams/{slug}/repos/{owner}/{repo}` — all require org `Members: Read` and authenticated org membership) or `GET /repos/{owner}/{repo}/teams` (which requires repo `Administration: Read`, a scope not available to `GITHUB_TOKEN`).
   - *Why `GET /repos/{owner}/{repo}/codeowners/errors` cannot replace this:* GitHub's `codeowners/errors` endpoint only requires `contents: read` (and works unauthenticated on public repos), because GitHub's backend evaluates team existence and write access server-side—but it only inspects GitHub's built-in `CODEOWNERS` file at a git ref, and cannot resolve whether a PR reviewer belongs to a team.
   - **How `owners_check` handles this:**
     - Repositories using only users and bots need **zero extra tokens** — default `GITHUB_TOKEN` is sufficient.
     - Repositories using `@org/team` entries supply an optional `org-token` (a GitHub App installation token or fine-grained PAT with `Repository Administration: Read` and `Organization Members: Read`).
     - If `@org/team` entries are present without `org-token`, the action emits a clear diagnostic error (or configurable warning) rather than failing silently.
2. **Bots (`name[bot]`):**
   - GitHub App bots are managed via installations rather than the `/collaborators` endpoint. `owners_check` validates bot entries by checking the bot account identity (`type === "Bot"`) and, when an installation-capable token is available, confirming repository installation access.
3. **Pull requests from public forks:**
   - GitHub restricts `GITHUB_TOKEN` to read-only on `pull_request` events from forks. When `pull-requests: write` is unavailable, `owners_check` automatically degrades gracefully by logging errors and Job Summaries without crashing on comment creation.

---

## Technology Stack & Architecture

Built to be as small, fast, and modern as possible (aligned with GitHub Actions' **Node.js 24** runtime following the Node.js 20 removal in September 2026):

- **Runtime:** `node24` (`runs.using: 'node24'`)
- **Language:** TypeScript (strict mode, ESM)
- **Official GitHub Libraries:**
  - `@actions/core` (`^3.0.1`) — inputs, outputs, annotations (`core.error`), and Job Summaries
  - `@octokit/rest` (`^22.0.1`) — direct official Octokit REST client (no `@actions/github` wrapper overhead)
- **Bundling:** `esbuild` — produces minimal, single-file standalone bundles in `dist/` (fast, zero runtime `node_modules` needed on runners, replacing legacy `@vercel/ncc`)
- **Testing:** Node 24 built-in **`node:test`** + **`node:assert/strict`** (runs TypeScript natively with zero test-framework dependencies)
- **Type Checking & Linting:** `tsc --noEmit` + `biome` (single-binary formatter and linter for minimal dev dependencies)

### Planned Repository Layout

```text
owners_check/
├── action.yml                 # Root action: PR ownership check + modified OWNERS validation
├── validate/
│   └── action.yml             # Sub-action: full-repo OWNERS & access audit
├── .pre-commit-hooks.yaml     # Python pre-commit framework hook definition (language: node)
├── src/
│   ├── core/                  # Shared parser, inheritance resolver, cycle detector, evaluator, formatter
│   ├── github/                # Direct @octokit/rest client, env context loader, access checker
│   ├── actions/               # Entrypoints & testable runners for root & validate/ actions
│   └── cli/                   # Entrypoint & runner for pre-commit hook & local CLI
├── dist/                      # Committed esbuild bundles (pr-check.cjs, validate-all.cjs, pre-commit.cjs)
├── test/                      # Built-in node:test unit & integration suite
├── .agents/
│   └── skills/                # Maintenance skills (release-action, verify-bundle, upgrade-dependencies)
├── .github/workflows/ci.yml   # CI: typecheck, lint, test, bundle drift check, CLI smoke test
├── scripts/build.mjs          # esbuild bundler (node24 target)
├── package.json
├── tsconfig.json
├── biome.json
├── LICENSE                    # MIT
└── README.md
```

---

## Development & Maintenance

Standard development commands (managed with `pnpm` and `pnpm-lock.yaml`):

```bash
pnpm install --frozen-lockfile
pnpm test               # Run built-in node:test suite
pnpm run test:coverage  # Run tests with coverage gate (>=90% lines, >=85% branches)
pnpm run typecheck      # Strict TypeScript check
pnpm run lint           # Biome lint & format check
pnpm run bundle         # Build minimal node24 dist/ bundles with esbuild
pnpm run check          # Run full verification pipeline
```

All external GitHub Actions in `.github/workflows/` are pinned by commit SHA with trailing `# vX.Y.Z` semver comments and kept up to date via `.github/dependabot.yml` (alongside `pnpm-lock.yaml`).

Maintenance skills under `.agents/skills/` standardize common tasks such as cutting tagged releases (`v1.x.y` + moving major tag `v1`), verifying committed `dist/` bundles match `src/`, and upgrading `@octokit/rest`, `@actions/core`, and Node runtimes.

---

## License

[MIT](LICENSE) © 2026 ludocrata
