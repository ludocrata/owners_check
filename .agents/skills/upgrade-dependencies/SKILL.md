---
name: upgrade-dependencies
description: Safely upgrade @octokit/rest, @actions/core, esbuild, TypeScript, Biome, and GitHub Actions Node runtimes in owners_check while preserving a minimal zero-runtime-dependency footprint.
---

# Upgrade Dependencies Skill

## Rules
- Keep `"dependencies"` absent or empty in `package.json`; runtime libraries (`@actions/core`, `@octokit/rest`) belong in `devDependencies` because `esbuild` bundles them into `dist/*.cjs` and `pre-commit` should install zero extra packages.
- Do **not** add `@actions/github` — use `@octokit/rest` directly alongside `src/github/context.ts`.
- Do **not** add external test frameworks — keep tests on Node's built-in `node:test` and `node:assert/strict`.

## Upgrade Steps
1. Check outdated packages:
   ```bash
   pnpm outdated
   ```
2. Upgrade target packages in `package.json` and update `pnpm-lock.yaml`:
   ```bash
   pnpm update
   ```
   If upgrading `@biomejs/biome`, also update the `$schema` URL in `biome.json`.
3. If upgrading the GitHub Actions Node runtime (e.g., future `node26`):
   - Update `runs.using` in `action.yml` and `validate/action.yml`.
   - Update `target` in `scripts/build.mjs`.
   - Update `engines.node` in `package.json`, `@types/node`, and `.github/workflows/ci.yml`.
4. Ensure all external GitHub Actions in `.github/workflows/` remain pinned to full 40-char commit SHAs with trailing `# vX.Y.Z` semver comments (Dependabot updates both SHA and comment automatically).
5. Run full verification and rebuild bundles:
   ```bash
   pnpm run check
   ```
6. Review `git diff dist/` and confirm bundle sizes remain compact.
