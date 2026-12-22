import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  parseCliArgs,
  parseGitHubRepoFromRemoteUrl,
  runPreCommitCli,
} from '../src/cli/pre-commit-runner.ts';
import { type MockGitHubServer, startMockGitHubServer } from './helpers/mock-github-server.ts';

let activeServer: MockGitHubServer | undefined;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = undefined;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('pre-commit CLI argument parsing and execution', () => {
  it('parses all supported flags and rejects unknown options', () => {
    const opts = parseCliArgs(
      [
        '--all',
        '--check-access',
        '--repo',
        'ludocrata/owners_check',
        '--repo-root',
        '/tmp/repo',
        '--owners-filename',
        'CODE_OWNERS',
        '--token',
        'tok123',
        '--org-token',
        'org456',
        'OWNERS',
      ],
      {},
    );

    assert.equal(opts.all, true);
    assert.equal(opts.checkAccess, true);
    assert.equal(opts.repo, 'ludocrata/owners_check');
    assert.equal(opts.repoRoot, path.resolve('/tmp/repo'));
    assert.equal(opts.ownersFilename, 'CODE_OWNERS');
    assert.equal(opts.token, 'tok123');
    assert.equal(opts.orgToken, 'org456');
    assert.deepEqual(opts.files, ['OWNERS']);
    assert.equal(opts.help, false);

    assert.equal(parseCliArgs(['-h'], {}).help, true);
    assert.equal(parseCliArgs(['--help'], {}).help, true);
    assert.throws(() => parseCliArgs(['--does-not-exist'], {}), /Unknown option/);
  });

  it('returns null for non-GitHub remote URLs', () => {
    assert.equal(parseGitHubRepoFromRemoteUrl('https://gitlab.com/org/repo.git'), null);
    assert.equal(parseGitHubRepoFromRemoteUrl('not-a-url'), null);
  });

  it('prints help, handles unknown flags with exit code 2, and skips non-OWNERS files', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    assert.equal(await runPreCommitCli(['--help'], io), 0);
    assert.match(out.join('\n'), /Usage: owners-check/);

    assert.equal(await runPreCommitCli(['--bad-flag'], io), 2);
    assert.match(err.join('\n'), /Unknown option '--bad-flag'/);

    const repoDir = makeTempDir('owners-cli-skip-');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n');
    const code = await runPreCommitCli(['--repo-root', repoDir, 'README.md'], io);
    assert.equal(code, 0);
    assert.match(out.at(-1) ?? '', /No OWNERS files to validate/);
  });

  it('validates real SHA-1 and SHA-256 git repos and auto-detects origin remote for --check-access', async () => {
    activeServer = await startMockGitHubServer({
      userPermissions: {
        leoconco: { status: 200, permission: 'admin' },
      },
      teamRepoPermissions: {
        'ludocrata/maintainers': { status: 200, permissions: { push: true } },
      },
    });

    for (const objectFormat of ['sha1', 'sha256'] as const) {
      const repoDir = makeTempDir(`owners-git-${objectFormat}-`);
      execFileSync('git', ['init', `--object-format=${objectFormat}`, repoDir], {
        stdio: 'ignore',
      });
      execFileSync(
        'git',
        ['-C', repoDir, 'remote', 'add', 'origin', 'git@github.com:ludocrata/owners_check.git'],
        { stdio: 'ignore' },
      );
      fs.writeFileSync(path.join(repoDir, 'OWNERS'), '@leoconco\n@ludocrata/maintainers\n');

      const out: string[] = [];
      const err: string[] = [];
      const code = await runPreCommitCli(
        ['--repo-root', repoDir, '--all', '--check-access'],
        { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
        {
          env: {
            GITHUB_TOKEN: 'ghs_local',
            OWNERS_ORG_TOKEN: 'ghp_org_local',
            GITHUB_API_URL: activeServer.baseUrl,
          },
        },
      );

      assert.equal(code, 0, `Expected 0 for ${objectFormat}, stderr: ${err.join('\n')}`);
      assert.match(out.join('\n'), /Validated 1 OWNERS file\(s\): OK/);
    }
  });

  it('reports clear errors when --check-access lacks git remote or token', async () => {
    const repoDir = makeTempDir('owners-cli-noremote-');
    fs.writeFileSync(path.join(repoDir, 'OWNERS'), '@alice\n');

    const err1: string[] = [];
    const code1 = await runPreCommitCli(
      ['--repo-root', repoDir, '--all', '--check-access'],
      { stdout: () => {}, stderr: (l) => err1.push(l) },
      { env: {} },
    );
    assert.equal(code1, 1);
    assert.match(err1.join('\n'), /requires --repo/);

    const err2: string[] = [];
    const code2 = await runPreCommitCli(
      ['--repo-root', repoDir, '--all', '--check-access', '--repo', 'ludocrata/owners_check'],
      { stdout: () => {}, stderr: (l) => err2.push(l) },
      { env: { PATH: '' } },
    );
    // If gh CLI is absent on empty PATH, missing token error must trigger
    assert.equal(code2, 1);
    assert.match(err2.join('\n'), /requires GITHUB_TOKEN/);
  });
});
