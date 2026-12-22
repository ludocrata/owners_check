---
name: release-action
description: Cut a semantic version release of owners_check, rebuild and verify dist/ bundles, update the floating major tag (e.g. v1), and draft release notes. Use when preparing or publishing a new release of this GitHub Action.
---

# Release Action Skill

Follow these steps in order whenever cutting a new release of `ludocrata/owners_check`.

## 1. Pre-flight Checks
1. Ensure you are on `main` with a clean working tree (`git status`).
2. Confirm the target semantic version (`vX.Y.Z`) and major tag (`vX`) with the maintainer.
3. Update `"version"` in `package.json` to `X.Y.Z`.

## 2. Full Verification & Bundling
Run the complete verification pipeline:
```bash
pnpm run check
```
Verify:
- `tsc --noEmit` reports zero errors.
- `biome check .` reports zero lint/format issues.
- `node --test 'test/**/*.test.ts'` passes all tests.
- `dist/pr-check.cjs`, `dist/validate-all.cjs`, and `dist/pre-commit.cjs` are freshly built and executable (`dist/pre-commit.cjs` has `0755` permissions and `#!/usr/bin/env node` shebang).
- Smoke test `node dist/pre-commit.cjs --help` and `node dist/pre-commit.cjs --all`.

## 3. Commit, Tag, and Move Major Tag
1. Commit `package.json` and rebuilt `dist/` files:
   ```bash
   git add package.json dist/
   git commit -m "chore(release): vX.Y.Z"
   ```
2. Create an annotated semantic version tag and force-update the floating major tag:
   ```bash
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git tag -fa vX -m "Update vX to vX.Y.Z"
   ```
3. Push commits and tags only after explicit confirmation from the maintainer:
   ```bash
   git push origin main
   git push origin vX.Y.Z
   git push origin vX --force
   ```

## 4. GitHub Release & Marketplace
- Create a GitHub Release from `vX.Y.Z` summarizing added features, fixes, and any breaking changes.
- Check the **"Publish this Action to the GitHub Marketplace"** option on the root release (`action.yml`). Sub-actions (`validate/action.yml`) are automatically available via `ludocrata/owners_check/validate@vX`.
