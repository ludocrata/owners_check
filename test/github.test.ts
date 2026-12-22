import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { COMMENT_MARKER } from '../src/core/format.ts';
import type { OwnerEntry } from '../src/core/types.ts';
import { resolveTeamMemberships, validateOwnersAccess } from '../src/github/access.ts';
import { OctokitGitHubClient } from '../src/github/client.ts';
import {
  extractPrNumberFromMergeGroupRef,
  loadActionContext,
  parseRepositorySlug,
} from '../src/github/context.ts';
import { type MockGitHubServer, startMockGitHubServer } from './helpers/mock-github-server.ts';

let activeServer: MockGitHubServer | undefined;

afterEach(async () => {
  if (activeServer) {
    await activeServer.close();
    activeServer = undefined;
  }
});

describe('context helpers', () => {
  it('parses valid repository slugs and rejects malformed ones', () => {
    assert.deepEqual(parseRepositorySlug('ludocrata/owners_check'), {
      owner: 'ludocrata',
      repo: 'owners_check',
    });
    assert.throws(() => parseRepositorySlug('invalid-no-slash'), /Invalid repository slug/);
    assert.throws(() => parseRepositorySlug('/missing-owner'), /Invalid repository slug/);
    assert.throws(() => parseRepositorySlug('a/b/c'), /Invalid repository slug/);
  });

  it('loads GitHub Actions context from environment and event payload file', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owners-ctx-'));
    const eventFile = path.join(tmpDir, 'event.json');
    try {
      fs.writeFileSync(
        eventFile,
        JSON.stringify({
          pull_request: { number: 7, user: { login: 'leoconco' } },
          repository: { default_branch: 'trunk' },
        }),
      );

      const ctx = loadActionContext({
        GITHUB_REPOSITORY: 'ludocrata/owners_check',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REF: 'refs/pull/7/merge',
        GITHUB_SHA: 'deadbeef',
        GITHUB_API_URL: 'https://ghe.example.com/api/v3',
        GITHUB_SERVER_URL: 'https://ghe.example.com',
        GITHUB_RUN_ID: '12345',
      });

      assert.equal(ctx.owner, 'ludocrata');
      assert.equal(ctx.repo, 'owners_check');
      assert.equal(ctx.eventName, 'pull_request');
      assert.equal(ctx.apiUrl, 'https://ghe.example.com/api/v3');
      assert.equal(ctx.runUrl, 'https://ghe.example.com/ludocrata/owners_check/actions/runs/12345');
      assert.equal(ctx.payload.pull_request?.number, 7);
      assert.equal(ctx.payload.repository?.default_branch, 'trunk');

      assert.throws(() => loadActionContext({}), /GITHUB_REPOSITORY/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts PR number from merge queue refs and returns null otherwise', () => {
    assert.equal(
      extractPrNumberFromMergeGroupRef('refs/heads/gh-readonly-queue/main/pr-123-abcdef'),
      123,
    );
    assert.equal(extractPrNumberFromMergeGroupRef('refs/heads/main'), null);
    assert.equal(
      extractPrNumberFromMergeGroupRef('refs/heads/gh-readonly-queue/main/pr-0-x'),
      null,
    );
  });
});

describe('OctokitGitHubClient against mock HTTP server', () => {
  it('fetches single file content at ref (decoding base64), returns null on 404, and propagates 500', async () => {
    activeServer = await startMockGitHubServer({
      contentsByRef: {
        prhead123: {
          'services/OWNERS': '@alice\n@bob\n',
        },
      },
    });

    const client = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_test_token',
      baseUrl: activeServer.baseUrl,
    });

    assert.equal(
      await client.getFileContentAtRef('services/OWNERS', 'prhead123'),
      '@alice\n@bob\n',
    );
    assert.equal(await client.getFileContentAtRef('deleted/OWNERS', 'prhead123'), null);

    activeServer.state.contentStatus = 500;
    await assert.rejects(() => client.getFileContentAtRef('services/OWNERS', 'prhead123'));
  });

  it('paginates PR files, reviews, comments, and team members across multiple pages', async () => {
    activeServer = await startMockGitHubServer({
      pageSize: 2,
      prFiles: { 5: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'] },
      prReviews: {
        5: [
          { user: { login: 'Alice' }, state: 'APPROVED' },
          { user: { login: 'Bob' }, state: 'APPROVED' },
          { user: { login: 'Bob' }, state: 'DISMISSED' },
          { user: { login: 'Carol' }, state: 'APPROVED' },
          { user: { login: 'Alice' }, state: 'COMMENTED' },
        ],
      },
      prAuthors: { 5: 'dev-author' },
      prHeadShas: { 5: 'headsha5' },
      commitPrs: { sha999: [5, 6] },
      teamMembers: {
        'acme/core': { status: 200, members: ['Alice', 'Bob', 'Carol', 'Dave', 'Eve'] },
      },
    });

    const client = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      orgToken: 'ghp_org_token',
      baseUrl: activeServer.baseUrl,
    });

    assert.deepEqual(await client.listPullRequestFiles(5), [
      'a.ts',
      'b.ts',
      'c.ts',
      'd.ts',
      'e.ts',
    ]);
    assert.deepEqual([...(await client.listPullRequestApprovers(5))].sort(), ['alice', 'carol']);
    assert.deepEqual(await client.getPullRequestInfo(5), {
      author: 'dev-author',
      headSha: 'headsha5',
    });
    assert.deepEqual(await client.listPrNumbersForCommit('sha999'), [5, 6]);

    const members = await client.listTeamMembers('acme', 'core');
    assert.deepEqual([...(members ?? [])].sort(), ['alice', 'bob', 'carol', 'dave', 'eve']);

    // Second call should hit cache without extra HTTP requests
    const countBefore = activeServer.requests.length;
    const cachedMembers = await client.listTeamMembers('ACME', 'CORE');
    assert.equal(activeServer.requests.length, countBefore);
    assert.equal(cachedMembers?.size, 5);
  });

  it('manages sticky PR comment lifecycle and degrades gracefully on fork 403', async () => {
    activeServer = await startMockGitHubServer({
      pageSize: 2,
      comments: {
        12: [
          { id: 1, body: 'unrelated 1' },
          { id: 2, body: 'unrelated 2' },
        ],
      },
    });

    const client = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      baseUrl: activeServer.baseUrl,
    });

    // Initial pass with onlyIfExisting=true should not create a comment
    const skipPass = await client.upsertPrComment(
      12,
      COMMENT_MARKER,
      `${COMMENT_MARKER}\nPassed`,
      true,
    );
    assert.equal(skipPass.updated, false);
    assert.equal(activeServer.state.comments[12]?.length, 2);

    // Failure creates new sticky comment
    const created = await client.upsertPrComment(12, COMMENT_MARKER, `${COMMENT_MARKER}\nFailed 1`);
    assert.equal(created.updated, true);
    assert.equal(activeServer.state.comments[12]?.length, 3);

    // Second failure updates existing comment in-place (no duplicate)
    const updated = await client.upsertPrComment(12, COMMENT_MARKER, `${COMMENT_MARKER}\nFailed 2`);
    assert.equal(updated.updated, true);
    assert.equal(activeServer.state.comments[12]?.length, 3);
    assert.equal(activeServer.state.comments[12]?.[2]?.body, `${COMMENT_MARKER}\nFailed 2`);

    // Public fork 403 degrades gracefully to a warning
    activeServer.state.commentWriteStatus = 403;
    const forkResult = await client.upsertPrComment(
      12,
      COMMENT_MARKER,
      `${COMMENT_MARKER}\nPassed`,
      true,
    );
    assert.equal(forkResult.updated, false);
    assert.match(forkResult.warning ?? '', /HTTP 403/);
  });

  it('publishes commit statuses with 140-char truncation and degrades gracefully on 403', async () => {
    activeServer = await startMockGitHubServer({});
    const client = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      baseUrl: activeServer.baseUrl,
    });

    const longDesc = 'x'.repeat(200);
    const okRes = await client.createCommitStatus({
      sha: 'abc123',
      context: 'owners-check',
      state: 'failure',
      description: longDesc,
      targetUrl: 'https://github.com/ludocrata/owners_check/actions/runs/9',
    });
    assert.equal(okRes.ok, true);
    assert.equal(activeServer.state.commitStatuses.length, 1);
    assert.equal(activeServer.state.commitStatuses[0]?.description?.length, 140);
    assert.equal(
      activeServer.state.commitStatuses[0]?.target_url,
      'https://github.com/ludocrata/owners_check/actions/runs/9',
    );

    activeServer.state.commitStatusWriteStatus = 403;
    const forkRes = await client.createCommitStatus({
      sha: 'abc123',
      context: 'owners-check',
      state: 'failure',
      description: 'Missing approvals',
    });
    assert.equal(forkRes.ok, false);
    assert.match(forkRes.warning ?? '', /HTTP 403/);
  });

  it('checks user, bot, and team permissions accurately across status codes', async () => {
    activeServer = await startMockGitHubServer({
      userPermissions: {
        adminuser: { status: 200, permission: 'admin' },
        maintainer: { status: 200, permission: 'maintain' },
        writer: { status: 200, permission: 'write' },
        reader: { status: 200, permission: 'read' },
        triageuser: { status: 200, permission: 'triage' },
        forbiddenuser: { status: 403 },
        boomuser: { status: 500 },
      },
      users: {
        'dependabot[bot]': { status: 200, type: 'Bot' },
        'fake-bot[bot]': { status: 200, type: 'User' },
        'broken[bot]': { status: 500 },
      },
      teamRepoPermissions: {
        'acme/writers': { status: 200, permissions: { push: true } },
        'acme/readers': {
          status: 200,
          permissions: { push: false, maintain: false, admin: false },
        },
        'acme/forbidden': { status: 403 },
      },
    });

    const clientNoOrg = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      baseUrl: activeServer.baseUrl,
    });

    assert.equal((await clientNoOrg.checkUserRepoAccess('adminuser')).ok, true);
    assert.equal((await clientNoOrg.checkUserRepoAccess('maintainer')).ok, true);
    assert.equal((await clientNoOrg.checkUserRepoAccess('writer')).ok, true);
    assert.equal((await clientNoOrg.checkUserRepoAccess('reader')).ok, false);
    assert.equal((await clientNoOrg.checkUserRepoAccess('triageuser')).ok, false);
    assert.equal((await clientNoOrg.checkUserRepoAccess('missinguser')).ok, false);
    assert.match((await clientNoOrg.checkUserRepoAccess('forbiddenuser')).reason ?? '', /HTTP 403/);
    assert.equal((await clientNoOrg.checkUserRepoAccess('boomuser')).ok, false);

    assert.equal((await clientNoOrg.checkBotAccess('dependabot[bot]')).ok, true);
    assert.match(
      (await clientNoOrg.checkBotAccess('fake-bot[bot]')).reason ?? '',
      /expected "Bot"/,
    );
    assert.match((await clientNoOrg.checkBotAccess('ghost[bot]')).reason ?? '', /does not exist/);
    assert.equal((await clientNoOrg.checkBotAccess('broken[bot]')).ok, false);

    // Without orgToken, team check flags missingOrgToken and listTeamMembers returns null
    const noOrgTeam = await clientNoOrg.checkTeamRepoAccess('acme', 'writers');
    assert.equal(noOrgTeam.ok, false);
    assert.equal(noOrgTeam.missingOrgToken, true);
    assert.equal(await clientNoOrg.listTeamMembers('acme', 'writers'), null);

    // With orgToken, verifies repo permissions and uses org token header
    const clientWithOrg = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      orgToken: 'ghp_org_secret',
      baseUrl: activeServer.baseUrl,
    });

    assert.equal((await clientWithOrg.checkTeamRepoAccess('acme', 'writers')).ok, true);
    assert.equal((await clientWithOrg.checkTeamRepoAccess('acme', 'readers')).ok, false);
    assert.equal((await clientWithOrg.checkTeamRepoAccess('acme', 'missing')).ok, false);
    assert.match(
      (await clientWithOrg.checkTeamRepoAccess('acme', 'forbidden')).reason ?? '',
      /HTTP 403/,
    );

    const teamReq = activeServer.requests.find((r) =>
      r.path.includes('/orgs/acme/teams/writers/repos/'),
    );
    assert.equal(teamReq?.auth, 'token ghp_org_secret');
  });

  it('deduplicates API calls in validateOwnersAccess and handles resolveTeamMemberships errors', async () => {
    activeServer = await startMockGitHubServer({
      userPermissions: { alice: { status: 200, permission: 'write' } },
      teamMembers: {
        'acme/good': { status: 200, members: ['alice'] },
        'acme/broken': { status: 403 },
      },
    });

    const clientNoOrg = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      baseUrl: activeServer.baseUrl,
    });

    const entries: OwnerEntry[] = [
      {
        kind: 'user',
        raw: '@alice',
        normalized: 'user:alice',
        login: 'alice',
        sourceFile: 'OWNERS',
        line: 1,
      },
      {
        kind: 'user',
        raw: '@alice',
        normalized: 'user:alice',
        login: 'alice',
        sourceFile: 'a/OWNERS',
        line: 2,
      },
      {
        kind: 'team',
        raw: '@acme/good',
        normalized: 'team:acme/good',
        login: 'acme/good',
        org: 'acme',
        teamSlug: 'good',
        sourceFile: 'a/OWNERS',
        line: 3,
      },
      {
        kind: 'team',
        raw: '@acme/broken',
        normalized: 'team:acme/broken',
        login: 'acme/broken',
        org: 'acme',
        teamSlug: 'broken',
        sourceFile: 'b/OWNERS',
        line: 4,
      },
    ];

    const accessIssues = await validateOwnersAccess(entries, clientNoOrg);
    // alice should be queried only once despite appearing in two files
    const aliceReqs = activeServer.requests.filter((r) => r.path.includes('/collaborators/alice/'));
    assert.equal(aliceReqs.length, 1);
    assert.equal(accessIssues.filter((i) => i.code === 'MISSING_ORG_TOKEN').length, 2);

    const missingOrgRes = await resolveTeamMemberships(entries, clientNoOrg);
    assert.equal(missingOrgRes.issues.length, 2);
    assert.equal(missingOrgRes.issues[0]?.code, 'MISSING_ORG_TOKEN');

    const clientWithOrg = new OctokitGitHubClient({
      owner: 'ludocrata',
      repo: 'owners_check',
      token: 'ghs_token',
      orgToken: 'ghp_org',
      baseUrl: activeServer.baseUrl,
    });
    const withOrgRes = await resolveTeamMemberships(entries, clientWithOrg);
    assert.deepEqual([...(withOrgRes.teamMembers.get('acme/good') ?? [])], ['alice']);
    assert.equal(withOrgRes.issues.length, 1);
    assert.equal(withOrgRes.issues[0]?.code, 'ACCESS_DENIED');
  });
});
