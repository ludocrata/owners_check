import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { COMMENT_MARKER } from '../src/core/format.ts';
import { type MockGitHubServer, startMockGitHubServer } from './helpers/mock-github-server.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
let activeServer: MockGitHubServer | undefined;
const tempDirs: string[] = [];

interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Spawns a child process asynchronously so the parent event loop stays free
 * to serve local mock HTTP requests during the test.
 */
function runProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseGitHubOutput(filePath: string): Record<string, string> {
  const raw = fs.readFileSync(filePath, 'utf8');
  const out: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const delimMatch = /^([^=<]+)<<(.+)$/.exec(line);
    if (delimMatch?.[1] && delimMatch[2]) {
      const key = delimMatch[1];
      const delim = delimMatch[2];
      const valueLines: string[] = [];
      i++;
      while (i < lines.length && lines[i] !== delim) {
        valueLines.push(lines[i] ?? '');
        i++;
      }
      out[key] = valueLines.join('\n');
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex > 0) {
      out[line.slice(0, eqIndex)] = line.slice(eqIndex + 1);
    }
  }
  return out;
}

function extractYamlTopLevelKeys(yamlContent: string, section: 'inputs' | 'outputs'): string[] {
  const keys: string[] = [];
  const lines = yamlContent.split(/\r?\n/);
  let inSection = false;
  for (const line of lines) {
    if (/^[a-zA-Z0-9_-]+:/.test(line)) {
      inSection = line.startsWith(`${section}:`);
      continue;
    }
    if (!inSection) continue;
    const match = /^ {2}([a-zA-Z0-9_-]+):/.exec(line);
    if (match?.[1]) {
      keys.push(match[1]);
    }
  }
  return keys.sort();
}

before(() => {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
});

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

describe('action.yml manifest contracts', () => {
  it('action.yml and validate/action.yml target node24 and match src/ input & output names', () => {
    const rootYaml = fs.readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8');
    const validateYaml = fs.readFileSync(path.join(REPO_ROOT, 'validate', 'action.yml'), 'utf8');

    assert.match(rootYaml, /using:\s*'node24'/);
    assert.match(rootYaml, /main:\s*'dist\/pr-check\.cjs'/);
    assert.match(validateYaml, /using:\s*'node24'/);
    assert.match(validateYaml, /main:\s*'\.\.\/dist\/validate-all\.cjs'/);

    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'dist', 'pr-check.cjs')), true);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'dist', 'validate-all.cjs')), true);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'dist', 'pre-commit.cjs')), true);

    const prSrc =
      fs.readFileSync(path.join(REPO_ROOT, 'src', 'actions', 'pr-check.ts'), 'utf8') +
      fs.readFileSync(path.join(REPO_ROOT, 'src', 'actions', 'pr-check-runner.ts'), 'utf8');
    const rootInputs = extractYamlTopLevelKeys(rootYaml, 'inputs');
    const rootOutputs = extractYamlTopLevelKeys(rootYaml, 'outputs');

    for (const match of prSrc.matchAll(/get(?:Boolean)?Input\('([^']+)'/g)) {
      assert.ok(rootInputs.includes(match[1] ?? ''), `Undeclared input in action.yml: ${match[1]}`);
    }
    for (const match of prSrc.matchAll(/setOutput\('([^']+)'/g)) {
      assert.ok(
        rootOutputs.includes(match[1] ?? ''),
        `Undeclared output in action.yml: ${match[1]}`,
      );
    }

    const valSrc =
      fs.readFileSync(path.join(REPO_ROOT, 'src', 'actions', 'validate-all.ts'), 'utf8') +
      fs.readFileSync(path.join(REPO_ROOT, 'src', 'actions', 'validate-all-runner.ts'), 'utf8');
    const valInputs = extractYamlTopLevelKeys(validateYaml, 'inputs');
    const valOutputs = extractYamlTopLevelKeys(validateYaml, 'outputs');

    for (const match of valSrc.matchAll(/get(?:Boolean)?Input\('([^']+)'/g)) {
      assert.ok(
        valInputs.includes(match[1] ?? ''),
        `Undeclared input in validate/action.yml: ${match[1]}`,
      );
    }
    for (const match of valSrc.matchAll(/setOutput\('([^']+)'/g)) {
      assert.ok(
        valOutputs.includes(match[1] ?? ''),
        `Undeclared output in validate/action.yml: ${match[1]}`,
      );
    }
  });

  it('pins every external GitHub Action in .github/workflows/ by commit SHA with a semver comment', () => {
    const workflowsDir = path.join(REPO_ROOT, '.github', 'workflows');
    const files = fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml'));
    assert.ok(files.length > 0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const match = /^\s*(?:-\s*)?uses:\s*(.+)$/.exec(line);
        if (!match?.[1]) continue;
        const target = match[1].trim();
        // Self-repository references ($/...) resolve at the exact running commit
        if (target.startsWith('$/')) continue;
        assert.match(
          target,
          /^[^@\s]+@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+/,
          `Unpinned action in ${file}: "${target}" (expected full SHA + "# vX.Y.Z" comment)`,
        );
      }
    }
  });
});

describe('end-to-end bundled dist/*.cjs execution', () => {
  it('runs dist/pr-check.cjs against mock server: enforces local default-branch checkout OWNERS without tree API calls', async () => {
    activeServer = await startMockGitHubServer({
      prFiles: { 3: ['demo/amoravil/README.md', 'demo/amoravil/OWNERS'] },
      prReviews: { 3: [] },
      contentsByRef: {
        // PR head tries to add @attacker to demo/amoravil/OWNERS
        prhead3: {
          'demo/amoravil/OWNERS': 'set noparent\n@amoravil\n@attacker\n',
        },
      },
      userPermissions: {
        amoravil: { status: 200, permission: 'write' },
        attacker: { status: 200, permission: 'write' },
      },
    });

    const workDir = makeTempDir('owners-e2e-pr-');
    // Sparse checkout of authoritative default-branch OWNERS files on disk
    fs.writeFileSync(path.join(workDir, 'OWNERS'), '@leoconco\n');
    fs.mkdirSync(path.join(workDir, 'demo', 'amoravil'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'demo', 'amoravil', 'OWNERS'), 'set noparent\n@amoravil\n');

    const eventPath = path.join(workDir, 'event.json');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { number: 3, user: { login: 'attacker' }, head: { sha: 'prhead3' } },
        repository: { default_branch: 'main' },
      }),
    );
    const outputFile = path.join(workDir, 'github_output.txt');
    const summaryFile = path.join(workDir, 'github_summary.md');
    fs.writeFileSync(outputFile, '');
    fs.writeFileSync(summaryFile, '');

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GITHUB_REPOSITORY: 'ludocrata/owners_check',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_WORKSPACE: workDir,
      GITHUB_API_URL: activeServer.baseUrl,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      INPUT_TOKEN: 'ghs_e2e_token',
      INPUT_MODE: 'simple',
      'INPUT_MIN-APPROVALS': '1',
      'INPUT_AUTHOR-COUNTS-AS-OWNER': 'true',
      'INPUT_REQUIRE-OWNERS-FOR-ALL-FILES': 'false',
      'INPUT_VALIDATE-OWNERS-ON-CHANGE': 'true',
      'INPUT_COMMENT-ON-FAILURE': 'true',
      'INPUT_MERGE-GROUP-BEHAVIOR': 'noop',
      'INPUT_OWNERS-FILENAME': 'OWNERS',
      'INPUT_OWNERS-PATH': '.',
    };

    const failRun = await runProcess(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'pr-check.cjs')],
      baseEnv,
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /::error file=demo\/amoravil\/README\.md/);
    const failOutputs = parseGitHubOutput(outputFile);
    assert.equal(failOutputs.approved, 'false');
    assert.equal(activeServer.state.comments[3]?.length, 1);
    assert.match(activeServer.state.comments[3]?.[0]?.body ?? '', new RegExp(COMMENT_MARKER));
    // Verify ZERO git/trees or git/blobs API calls were made
    assert.equal(
      activeServer.requests.some(
        (r) => r.path.includes('/git/trees/') || r.path.includes('/git/blobs/'),
      ),
      false,
    );

    // Once @amoravil approves, re-running passes and updates the existing sticky comment
    activeServer.state.prReviews[3] = [{ user: { login: 'amoravil' }, state: 'APPROVED' }];
    fs.writeFileSync(outputFile, '');
    fs.writeFileSync(summaryFile, '');

    const passRun = await runProcess(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'pr-check.cjs')],
      baseEnv,
    );
    assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);
    const passOutputs = parseGitHubOutput(outputFile);
    assert.equal(passOutputs.approved, 'true');
    assert.equal(activeServer.state.comments[3]?.length, 1);
    assert.match(activeServer.state.comments[3]?.[0]?.body ?? '', /OWNERS check passed/i);
    assert.match(fs.readFileSync(summaryFile, 'utf8'), /OWNERS check passed/i);

    // With status-context set, unapproved PR publishes commit status failure and exits 0
    activeServer.state.prReviews[3] = [];
    const statusRun = await runProcess(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'pr-check.cjs')],
      { ...baseEnv, 'INPUT_STATUS-CONTEXT': 'owners-check' },
    );
    assert.equal(statusRun.status, 0, statusRun.stdout + statusRun.stderr);
    assert.equal(activeServer.state.commitStatuses.at(-1)?.context, 'owners-check');
    assert.equal(activeServer.state.commitStatuses.at(-1)?.state, 'failure');
    assert.equal(activeServer.state.commitStatuses.at(-1)?.sha, 'prhead3');
  });

  it('rejects invalid inputs cleanly in dist/pr-check.cjs', async () => {
    const workDir = makeTempDir('owners-e2e-badinput-');
    const eventPath = path.join(workDir, 'event.json');
    fs.writeFileSync(eventPath, '{}');

    const cases: ReadonlyArray<[Record<string, string>, RegExp]> = [
      [{ INPUT_MODE: 'bogus' }, /Invalid "mode" input/],
      [{ 'INPUT_MIN-APPROVALS': '0' }, /Invalid "min-approvals" input/],
      [{ 'INPUT_MERGE-GROUP-BEHAVIOR': 'maybe' }, /Invalid "merge-group-behavior" input/],
    ];

    for (const [envPatch, expected] of cases) {
      const res = await runProcess(
        process.execPath,
        [path.join(REPO_ROOT, 'dist', 'pr-check.cjs')],
        {
          ...process.env,
          GITHUB_REPOSITORY: 'ludocrata/owners_check',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_WORKSPACE: workDir,
          INPUT_TOKEN: 'ghs_tok',
          INPUT_MODE: 'simple',
          'INPUT_MIN-APPROVALS': '1',
          'INPUT_AUTHOR-COUNTS-AS-OWNER': 'false',
          'INPUT_REQUIRE-OWNERS-FOR-ALL-FILES': 'false',
          'INPUT_VALIDATE-OWNERS-ON-CHANGE': 'true',
          'INPUT_COMMENT-ON-FAILURE': 'false',
          'INPUT_MERGE-GROUP-BEHAVIOR': 'noop',
          'INPUT_OWNERS-FILENAME': 'OWNERS',
          ...envPatch,
        },
      );
      assert.equal(res.status, 1);
      assert.match(res.stdout, expected);
    }
  });

  it('runs dist/validate-all.cjs end-to-end with and without check-access', async () => {
    activeServer = await startMockGitHubServer({
      userPermissions: {
        leoconco: { status: 200, permission: 'admin' },
      },
    });

    const workDir = makeTempDir('owners-e2e-val-');
    fs.writeFileSync(path.join(workDir, 'OWNERS'), '@leoconco\n');
    const outputFile = path.join(workDir, 'github_output.txt');
    const summaryFile = path.join(workDir, 'github_summary.md');
    fs.writeFileSync(outputFile, '');
    fs.writeFileSync(summaryFile, '');

    const res = await runProcess(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'validate-all.cjs')],
      {
        ...process.env,
        GITHUB_REPOSITORY: 'ludocrata/owners_check',
        GITHUB_WORKSPACE: workDir,
        GITHUB_API_URL: activeServer.baseUrl,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        INPUT_TOKEN: 'ghs_tok',
        'INPUT_CHECK-ACCESS': 'true',
        'INPUT_OWNERS-FILENAME': 'OWNERS',
      },
    );

    assert.equal(res.status, 0, res.stdout + res.stderr);
    const outputs = parseGitHubOutput(outputFile);
    assert.equal(outputs.valid, 'true');
    assert.equal(outputs['files-checked'], '1');
    assert.equal(outputs['issues-count'], '0');

    // Offline syntax-only mode (check-access: false) works without a token
    fs.writeFileSync(path.join(workDir, 'OWNERS'), 'broken_entry\n');
    fs.writeFileSync(outputFile, '');
    const offlineFail = await runProcess(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'validate-all.cjs')],
      {
        ...process.env,
        GITHUB_WORKSPACE: workDir,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        'INPUT_CHECK-ACCESS': 'false',
        'INPUT_OWNERS-FILENAME': 'OWNERS',
      },
    );
    assert.equal(offlineFail.status, 1);
    assert.equal(parseGitHubOutput(outputFile).valid, 'false');
    assert.match(offlineFail.stdout, /::error file=OWNERS,line=1::/);
  });

  it('executes bundled dist/pre-commit.cjs directly against mock GitHub server', async () => {
    activeServer = await startMockGitHubServer({
      userPermissions: {
        leoconco: { status: 200, permission: 'write' },
      },
    });
    const workDir = makeTempDir('owners-e2e-cli-');
    fs.writeFileSync(path.join(workDir, 'OWNERS'), '@leoconco\n');

    const res = await runProcess(
      path.join(REPO_ROOT, 'dist', 'pre-commit.cjs'),
      ['--repo-root', workDir, '--repo', 'ludocrata/owners_check', '--all', '--check-access'],
      {
        ...process.env,
        GITHUB_TOKEN: 'ghs_cli_tok',
        GITHUB_API_URL: activeServer.baseUrl,
      },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Validated 1 OWNERS file\(s\): OK/);
  });
});
