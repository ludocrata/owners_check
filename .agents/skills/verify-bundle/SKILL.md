---
name: verify-bundle
description: Rebuild and inspect the committed esbuild bundles in dist/ to ensure they match src/, stay minimal, target node24, and work standalone without node_modules. Use before commits, PRs, or after modifying src/ or dependencies.
---

# Verify Bundle Skill

GitHub Actions execute `dist/*.cjs` directly from the repository without running `npm install`, and `.pre-commit-hooks.yaml` executes `dist/pre-commit.cjs`. Keep `dist/` minimal and always synchronized with `src/`.

## Verification Procedure
1. Rebuild all bundles:
   ```bash
   pnpm run bundle
   ```
2. Check bundle sizes:
   ```bash
   ls -lh dist/
   ```
   Investigate if any single bundle grows unexpectedly (for example, accidental inclusion of unused SDKs or non-tree-shaken packages).
3. Verify `dist/` is clean in git (no stale committed bundles):
   ```bash
   git diff --stat dist/
   ```
4. Verify standalone execution of the CLI bundle (ensuring no external `node_modules` lookups):
   ```bash
   node dist/pre-commit.cjs --help
   node dist/pre-commit.cjs --all
   ```
5. Confirm `action.yml` (`dist/pr-check.cjs`) and `validate/action.yml` (`../dist/validate-all.cjs`) both target `runs.using: 'node24'`.
