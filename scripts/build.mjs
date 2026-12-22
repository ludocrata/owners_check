import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  minify: true,
  sourcemap: false,
  logLevel: 'info',
};

await Promise.all([
  build({
    ...shared,
    entryPoints: ['src/actions/pr-check.ts'],
    outfile: 'dist/pr-check.cjs',
  }),
  build({
    ...shared,
    entryPoints: ['src/actions/validate-all.ts'],
    outfile: 'dist/validate-all.cjs',
  }),
  build({
    ...shared,
    entryPoints: ['src/cli/pre-commit.ts'],
    outfile: 'dist/pre-commit.cjs',
    banner: {
      js: '#!/usr/bin/env node',
    },
  }),
]);

chmodSync('dist/pre-commit.cjs', 0o755);
