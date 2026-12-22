import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type ActionLogger,
  type PrCheckConfig,
  runPrCheck,
} from '../src/actions/pr-check-runner.ts';
import { runValidateAll } from '../src/actions/validate-all-runner.ts';
import { parseGitHubRepoFromRemoteUrl, runPreCommitCli } from '../src/cli/pre-commit-runner.ts';
import { COMMENT_MARKER } from '../src/core/format.ts';
import { MemoryOwnersStore } from '../src/core/resolver.ts';
import type { AccessCheckResult, CommitStatusInput, GitHubClient } from '../src/github/client.ts';
import type { ActionContext } from '../src/github/context.ts';

function createMockLogger(): ActionLogger & {
  infos: string[];
  warnings: string[];
  errors: Array<{ message: string; file?: string; startLine?: number }>;
  outputs: Record<string, string>;
  failedMessage: string | undefined;
  summaries: string[];
} {
  const state = {
    infos: [] as string[],
    warnings: [] as string[],
    errors: [] as Array<{ message: string; file?: string; startLine?: number }>,
    outputs: {} as Record<string, string>,
    failedMessage: undefined as string | undefined,
    summaries: [] as string[],
  };

  return {
    get infos() {
      return state.infos;
    },
    get warnings() {
      return state.warnings;
    },
    get errors() {
      return state.errors;
    },
    get outputs() {
      return state.outputs;
    },
    get failedMessage() {
      return state.failedMessage;
    },
    get summaries() {
      return state.summaries;
    },
    info(message) {
      state.infos.push(message);
    },
    warning(message) {
      state.warnings.push(message);
    },
    error(message, properties) {
      state.errors.push({
        message,
        ...(properties?.file !== undefined ? { file: properties.file } : {}),
        ...(properties?.startLine !== undefined ? { startLine: properties.startLine } : {}),
      });
    },
    setOutput(name, value) {
      state.outputs[name] = value;
    },
    setFailed(message) {
      state.failedMessage = message;
    },
    async writeSummary(markdown) {
      state.summaries.push(markdown);
    },
  };
}

function createMockClient(overrides: {
  hasOrgToken?: boolean;
  filesByRef?: Record<string, Record<string, string>>;
  prFiles?: Record<number, string[]>;
  prApprovers?: Record<number, string[]>;
  prAuthors?: Record<number, string>;
  prHeadShas?: Record<number, string>;
  commitPrs?: Record<string, number[]>;
  userAccess?: Record<string, AccessCheckResult>;
  botAccess?: Record<string, AccessCheckResult>;
  teamAccess?: Record<string, AccessCheckResult>;
  teamMembers?: Record<string, string[]>;
  commentWarning?: string;
  statusWarning?: string;
}): GitHubClient & {
  comments: Array<{ prNumber: number; body: string; onlyIfExisting: boolean }>;
  statuses: CommitStatusInput[];
} {
  const comments: Array<{ prNumber: number; body: string; onlyIfExisting: boolean }> = [];
  const statuses: CommitStatusInput[] = [];
  const hasOrgToken = overrides.hasOrgToken ?? false;

  return {
    hasOrgToken,
    comments,
    statuses,
    async getFileContentAtRef(filePath, ref) {
      return overrides.filesByRef?.[ref]?.[filePath] ?? null;
    },
    async listPullRequestFiles(prNumber) {
      return overrides.prFiles?.[prNumber] ?? [];
    },
    async listPullRequestApprovers(prNumber) {
      return new Set((overrides.prApprovers?.[prNumber] ?? []).map((u) => u.toLowerCase()));
    },
    async getPullRequestInfo(prNumber) {
      const author = overrides.prAuthors?.[prNumber];
      const headSha = overrides.prHeadShas?.[prNumber];
      return {
        ...(author ? { author } : {}),
        ...(headSha ? { headSha } : {}),
      };
    },
    async listPrNumbersForCommit(sha) {
      return overrides.commitPrs?.[sha] ?? [];
    },
    async upsertPrComment(prNumber, _marker, body, onlyIfExisting = false) {
      comments.push({ prNumber, body, onlyIfExisting });
      if (overrides.commentWarning) {
        return { updated: false, warning: overrides.commentWarning };
      }
      return { updated: !onlyIfExisting };
    },
    async createCommitStatus(input) {
      statuses.push(input);
      if (overrides.statusWarning) {
        return { ok: false, warning: overrides.statusWarning };
      }
      return { ok: true };
    },
    async checkUserRepoAccess(username) {
      return (
        overrides.userAccess?.[username.toLowerCase()] ?? {
          ok: false,
          reason: `No access for @${username}`,
        }
      );
    },
    async checkBotAccess(botLogin) {
      return (
        overrides.botAccess?.[botLogin.toLowerCase()] ?? {
          ok: false,
          reason: `Unknown bot ${botLogin}`,
        }
      );
    },
    async checkTeamRepoAccess(org, teamSlug) {
      if (!hasOrgToken) {
        return {
          ok: false,
          missingOrgToken: true,
          reason: `Missing org-token for @${org}/${teamSlug}`,
        };
      }
      return (
        overrides.teamAccess?.[`${org}/${teamSlug}`.toLowerCase()] ?? {
          ok: false,
          reason: `No access for @${org}/${teamSlug}`,
        }
      );
    },
    async listTeamMembers(org, teamSlug) {
      if (!hasOrgToken) {
        return null;
      }
      return new Set(
        (overrides.teamMembers?.[`${org}/${teamSlug}`.toLowerCase()] ?? []).map((u) =>
          u.toLowerCase(),
        ),
      );
    },
  };
}

const DEFAULT_CONFIG: PrCheckConfig = {
  mode: 'simple',
  minApprovals: 1,
  authorCountsAsOwner: false,
  requireOwnersForAllFiles: false,
  validateOwnersOnChange: true,
  commentOnFailure: true,
  mergeGroupBehavior: 'noop',
  ownersFilename: 'OWNERS',
};

describe('PR check action runner', () => {
  it('fails unapproved PR, posts comment, and logs workflow errors', async () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n',
    });
    const client = createMockClient({
      prFiles: { 10: ['src/app.ts'] },
      prApprovers: { 10: [] },
    });
    const logger = createMockLogger();
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'pull_request',
      ref: 'refs/pull/10/merge',
      sha: 'abc123',
      apiUrl: 'https://api.github.com',
      payload: { pull_request: { number: 10, user: { login: 'contributor' } } },
    };

    const result = await runPrCheck(context, store, store, client, DEFAULT_CONFIG, logger);
    assert.equal(result.passed, false);
    assert.equal(logger.outputs.approved, 'false');
    assert.ok(logger.failedMessage);
    assert.equal(logger.errors.length, 1);
    assert.equal(logger.errors[0]?.file, 'src/app.ts');
    assert.equal(client.comments.length, 1);
    assert.match(client.comments[0]?.body ?? '', new RegExp(COMMENT_MARKER));
    assert.match(client.comments[0]?.body ?? '', /`@alice`/);
  });

  it('validates modified OWNERS files for access and fails when a user lacks access', async () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n',
      'sub/OWNERS': '@alice\n@ghost-user\ndependabot[bot]\n',
    });
    const client = createMockClient({
      prFiles: { 11: ['sub/OWNERS'] },
      prApprovers: { 11: ['alice'] },
      userAccess: {
        alice: { ok: true },
        'ghost-user': { ok: false, reason: 'User "@ghost-user" has "none" permission.' },
      },
      botAccess: {
        'dependabot[bot]': { ok: true },
      },
    });
    const logger = createMockLogger();
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'pull_request',
      ref: 'refs/pull/11/merge',
      sha: 'def456',
      apiUrl: 'https://api.github.com',
      payload: { pull_request: { number: 11, user: { login: 'dev' } } },
    };

    const result = await runPrCheck(context, store, store, client, DEFAULT_CONFIG, logger);
    assert.equal(result.passed, false);
    assert.equal(logger.errors.length, 1);
    assert.equal(logger.errors[0]?.file, 'sub/OWNERS');
    assert.equal(logger.errors[0]?.startLine, 2);
  });

  it('succeeds as NOOP on merge_group by default', async () => {
    const store = new MemoryOwnersStore({ OWNERS: '@alice\n' });
    const client = createMockClient({});
    const logger = createMockLogger();
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'merge_group',
      ref: 'refs/heads/gh-readonly-queue/main/pr-42-abcdef',
      sha: 'abcdef',
      apiUrl: 'https://api.github.com',
      payload: {
        merge_group: {
          head_ref: 'refs/heads/gh-readonly-queue/main/pr-42-abcdef',
          head_sha: 'abcdef',
        },
      },
    };

    const result = await runPrCheck(context, store, store, client, DEFAULT_CONFIG, logger);
    assert.equal(result.passed, true);
    assert.equal(result.skippedReason, 'merge_group_noop');
    assert.equal(logger.outputs.approved, 'true');
    assert.equal(logger.failedMessage, undefined);
  });

  it('enforces approvals on merge_group when merge-group-behavior is enforce', async () => {
    const store = new MemoryOwnersStore({ OWNERS: '@alice\n' });
    const client = createMockClient({
      prFiles: { 42: ['src/index.ts'] },
      prApprovers: { 42: ['alice'] },
      prAuthors: { 42: 'dev' },
    });
    const logger = createMockLogger();
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'merge_group',
      ref: 'refs/heads/gh-readonly-queue/main/pr-42-abcdef',
      sha: 'abcdef',
      apiUrl: 'https://api.github.com',
      payload: {
        merge_group: {
          head_ref: 'refs/heads/gh-readonly-queue/main/pr-42-abcdef',
          head_sha: 'abcdef',
        },
      },
    };

    const result = await runPrCheck(
      context,
      store,
      store,
      client,
      { ...DEFAULT_CONFIG, mergeGroupBehavior: 'enforce' },
      logger,
    );
    assert.equal(result.passed, true);
    assert.equal(result.outcomes.length, 1);
    assert.equal(result.outcomes[0]?.prNumber, 42);
  });

  it('enforces OWNERS from default branch so PR edits to OWNERS cannot bypass approval', async () => {
    const defaultBranchStore = new MemoryOwnersStore({
      OWNERS: '@alice\n',
      'demo/amoravil/OWNERS': 'set noparent\n@amoravil\n',
    });
    // Malicious/tampered PR branch adds @attacker to demo/amoravil/OWNERS
    const prHeadStore = new MemoryOwnersStore({
      OWNERS: '@alice\n',
      'demo/amoravil/OWNERS': 'set noparent\n@amoravil\n@attacker\n',
    });
    const client = createMockClient({
      prFiles: { 99: ['demo/amoravil/OWNERS', 'demo/amoravil/file.txt'] },
      prApprovers: { 99: ['attacker'] },
      userAccess: {
        amoravil: { ok: true },
        attacker: { ok: true },
      },
    });
    const logger = createMockLogger();
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'pull_request',
      ref: 'refs/pull/99/merge',
      sha: 'tamper123',
      apiUrl: 'https://api.github.com',
      payload: { pull_request: { number: 99, user: { login: 'attacker' } } },
    };

    const result = await runPrCheck(
      context,
      defaultBranchStore,
      prHeadStore,
      client,
      { ...DEFAULT_CONFIG, authorCountsAsOwner: true },
      logger,
    );
    assert.equal(result.passed, false);
    assert.equal(result.outcomes[0]?.evaluation.unapprovedFiles.length, 2);
  });

  it('enforces multi-PR merge_group batches via commit fallback and logs fork comment warnings', async () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n',
      'sub/OWNERS': 'set noparent\n@bob\n',
    });
    const client = createMockClient({
      commitPrs: { batchsha: [50, 51] },
      prFiles: { 50: ['README.md'], 51: ['sub/app.ts'] },
      prApprovers: { 50: ['alice'], 51: [] },
      prAuthors: { 50: 'dev1', 51: 'dev2' },
      commentWarning: 'HTTP 403 fork warning',
    });
    const logger = createMockLogger();

    const result = await runPrCheck(
      {
        owner: 'ludocrata',
        repo: 'owners_check',
        eventName: 'merge_group',
        ref: 'refs/heads/gh-readonly-queue/main/batch-xyz',
        sha: 'batchsha',
        apiUrl: 'https://api.github.com',
        payload: {
          merge_group: {
            head_ref: 'refs/heads/gh-readonly-queue/main/batch-xyz',
            head_sha: 'batchsha',
          },
        },
      },
      store,
      store,
      client,
      { ...DEFAULT_CONFIG, mergeGroupBehavior: 'enforce' },
      logger,
    );

    assert.equal(result.passed, false);
    assert.equal(result.outcomes.length, 2);
    assert.ok(logger.warnings.some((w) => w.includes('HTTP 403')));
    assert.match(logger.failedMessage ?? '', /#51/);
  });

  it('fails cleanly on unresolved merge_group and unsupported events', async () => {
    const store = new MemoryOwnersStore({ OWNERS: '@alice\n' });

    const mergeLogger = createMockLogger();
    const mergeResult = await runPrCheck(
      {
        owner: 'ludocrata',
        repo: 'owners_check',
        eventName: 'merge_group',
        ref: 'refs/heads/unknown',
        sha: 'nosha',
        apiUrl: 'https://api.github.com',
        payload: {},
      },
      store,
      store,
      createMockClient({}),
      { ...DEFAULT_CONFIG, mergeGroupBehavior: 'enforce' },
      mergeLogger,
    );
    assert.equal(mergeResult.passed, false);
    assert.match(mergeLogger.failedMessage ?? '', /Could not resolve/);

    const pushLogger = createMockLogger();
    const pushResult = await runPrCheck(
      {
        owner: 'ludocrata',
        repo: 'owners_check',
        eventName: 'push',
        ref: 'refs/heads/main',
        sha: 'abc',
        apiUrl: 'https://api.github.com',
        payload: {},
      },
      store,
      store,
      createMockClient({}),
      DEFAULT_CONFIG,
      pushLogger,
    );
    assert.equal(pushResult.passed, false);
    assert.match(pushLogger.failedMessage ?? '', /Unsupported event "push"/);
  });

  it('enforces default-branch owner when a PR deletes an OWNERS file', async () => {
    const defaultStore = new MemoryOwnersStore({
      OWNERS: '@alice\n',
      'sub/OWNERS': 'set noparent\n@bob\n',
    });
    const prHeadWithoutSub = new MemoryOwnersStore({ OWNERS: '@alice\n' });
    const logger = createMockLogger();

    const result = await runPrCheck(
      {
        owner: 'ludocrata',
        repo: 'owners_check',
        eventName: 'pull_request',
        ref: 'refs/pull/60/merge',
        sha: 'del123',
        apiUrl: 'https://api.github.com',
        payload: { pull_request: { number: 60, user: { login: 'dev' } } },
      },
      defaultStore,
      prHeadWithoutSub,
      createMockClient({ prFiles: { 60: ['sub/OWNERS'] }, prApprovers: { 60: ['alice'] } }),
      { ...DEFAULT_CONFIG, requireOwnersForAllFiles: true },
      logger,
    );

    assert.equal(result.passed, false);
    assert.equal(result.outcomes[0]?.evaluation.unapprovedFiles[0]?.filePath, 'sub/OWNERS');
  });
  it('overlays PR-head OWNERS changes via getFileContentAtRef when no explicit prHeadStore is passed', async () => {
    const defaultStore = new MemoryOwnersStore({ OWNERS: '@alice\n' });
    const client = createMockClient({
      prFiles: { 77: ['new-svc/OWNERS'] },
      prApprovers: { 77: ['alice'] },
      filesByRef: {
        head77: { 'new-svc/OWNERS': 'include /\n@ghost\n' },
      },
      userAccess: { ghost: { ok: false, reason: 'User "@ghost" lacks write access.' } },
    });
    const logger = createMockLogger();

    const result = await runPrCheck(
      {
        owner: 'ludocrata',
        repo: 'owners_check',
        eventName: 'pull_request',
        ref: 'refs/pull/77/merge',
        sha: 'merge77',
        apiUrl: 'https://api.github.com',
        payload: { pull_request: { number: 77, user: { login: 'dev' }, head: { sha: 'head77' } } },
      },
      defaultStore,
      undefined,
      client,
      DEFAULT_CONFIG,
      logger,
    );

    assert.equal(result.passed, false);
    assert.equal(logger.errors[0]?.file, 'new-svc/OWNERS');
    assert.equal(logger.errors[0]?.startLine, 2);
  });

  it('publishes deduplicated commit status without failing job, and falls back to setFailed on 403', async () => {
    const store = new MemoryOwnersStore({ OWNERS: '@alice\n' });
    const context: ActionContext = {
      owner: 'ludocrata',
      repo: 'owners_check',
      eventName: 'pull_request',
      ref: 'refs/pull/88/merge',
      sha: 'merge88',
      apiUrl: 'https://api.github.com',
      runUrl: 'https://github.com/ludocrata/owners_check/actions/runs/55',
      payload: { pull_request: { number: 88, user: { login: 'dev' }, head: { sha: 'head88' } } },
    };

    // Unapproved pull_request publishes failure status on head88 and keeps job green
    const client = createMockClient({ prFiles: { 88: ['app.ts'] }, prApprovers: { 88: [] } });
    const logger = createMockLogger();
    const res1 = await runPrCheck(
      context,
      store,
      store,
      client,
      { ...DEFAULT_CONFIG, statusContext: 'owners-check' },
      logger,
    );
    assert.equal(res1.passed, false);
    assert.equal(logger.failedMessage, undefined);
    assert.equal(client.statuses[0]?.sha, 'head88');
    assert.equal(client.statuses[0]?.context, 'owners-check');
    assert.equal(client.statuses[0]?.state, 'failure');

    // Subsequent pull_request_review approval overwrites same (head88, owners-check) to success
    const approvedClient = createMockClient({
      prFiles: { 88: ['app.ts'] },
      prApprovers: { 88: ['alice'] },
    });
    const approvedLogger = createMockLogger();
    const res2 = await runPrCheck(
      { ...context, eventName: 'pull_request_review' },
      store,
      store,
      approvedClient,
      { ...DEFAULT_CONFIG, statusContext: 'owners-check' },
      approvedLogger,
    );
    assert.equal(res2.passed, true);
    assert.equal(approvedClient.statuses[0]?.sha, 'head88');
    assert.equal(approvedClient.statuses[0]?.state, 'success');

    // Public fork 403 on commit status logs warning AND falls back to setFailed
    const forkClient = createMockClient({
      prFiles: { 88: ['app.ts'] },
      prApprovers: { 88: [] },
      statusWarning: 'HTTP 403 statuses: write unavailable',
    });
    const forkLogger = createMockLogger();
    await runPrCheck(
      context,
      store,
      store,
      forkClient,
      { ...DEFAULT_CONFIG, statusContext: 'owners-check' },
      forkLogger,
    );
    assert.ok(forkLogger.warnings.some((w) => w.includes('HTTP 403')));
    assert.ok(forkLogger.failedMessage);
  });
});

describe('validate-all sub-action and pre-commit CLI', () => {
  it('validates all OWNERS files and reports failures in summary and annotations', async () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n@acme/core\ndependabot[bot]\n',
    });
    const client = createMockClient({
      hasOrgToken: true,
      userAccess: { alice: { ok: true } },
      teamAccess: { 'acme/core': { ok: true } },
      botAccess: { 'dependabot[bot]': { ok: true } },
    });
    const logger = createMockLogger();

    const result = await runValidateAll(
      store,
      client,
      { checkAccess: true, ownersFilename: 'OWNERS' },
      logger,
    );
    assert.equal(result.valid, true);
    assert.equal(result.filesChecked, 1);
    assert.equal(logger.outputs.valid, 'true');

    // Failing validate-all emits annotations and failure summary table
    const failLogger = createMockLogger();
    const failResult = await runValidateAll(
      new MemoryOwnersStore({ OWNERS: '@revoked\n' }),
      createMockClient({ userAccess: {} }),
      { checkAccess: true, ownersFilename: 'OWNERS' },
      failLogger,
    );
    assert.equal(failResult.valid, false);
    assert.equal(failLogger.errors.length, 1);
    assert.ok(failLogger.failedMessage);
    assert.match(failLogger.summaries[0] ?? '', /Validation Failed/);
  });

  it('pre-commit CLI validates modified files and reports access errors', async () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n@unauthorized\n',
    });
    const client = createMockClient({
      userAccess: {
        alice: { ok: true },
        unauthorized: { ok: false, reason: 'User "@unauthorized" lacks write access.' },
      },
    });
    const out: string[] = [];
    const err: string[] = [];

    const code = await runPreCommitCli(
      ['--check-access', 'OWNERS'],
      {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
      { store, client },
    );

    assert.equal(code, 1);
    assert.equal(err.length, 1);
    assert.match(err[0] ?? '', /OWNERS:2: \[ACCESS_DENIED\]/);
  });

  it('parses SSH and HTTPS GitHub remote URLs', () => {
    assert.equal(
      parseGitHubRepoFromRemoteUrl('git@github.com:ludocrata/owners_check.git'),
      'ludocrata/owners_check',
    );
    assert.equal(
      parseGitHubRepoFromRemoteUrl('https://github.com/ludocrata/owners_check.git'),
      'ludocrata/owners_check',
    );
  });
});
