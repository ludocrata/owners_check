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
   npm outdated
   ```
2. Upgrade target packages in `package.json` and update `package-lock.json`:
   ```bash
   npm update
   ```
   If upgrading `@biomejs/biome`, also update the `$schema` URL in `biome.json`.
3. If upgrading the GitHub Actions Node runtime (e.g., future `node26`):
   - Update `runs.using` in `action.yml` and `validate/action.yml`.
   - Update `target` in `scripts/build.mjs`.
   - Update `engines.node` in `package.json`, `@types/node`, and `.github/workflows/ci.yml`.
4. Run full verification and rebuild bundles:
   ```bash
   npm run check
   ```
5. Review `git diff dist/` and confirm bundle sizes remain compact.
