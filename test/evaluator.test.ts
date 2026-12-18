import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateApprovals } from '../src/core/evaluator.ts';
import { MemoryOwnersStore, OwnersResolver } from '../src/core/resolver.ts';
import { computeActiveApprovers } from '../src/github/client.ts';

describe('evaluator', () => {
  const store = new MemoryOwnersStore({
    OWNERS: '@lead\n',
    'backend/OWNERS': '@alice\n@acme/backend\n',
    'frontend/OWNERS': '@bob\ndependabot[bot]\n',
  });
  const resolver = new OwnersResolver(store);
  const changedOwnerships = ['backend/api.ts', 'frontend/app.tsx'].map(
    (f) => resolver.resolveFileOwnership(f).ownership,
  );

  it('simple mode allows inherited root owner to approve across subdirectories', () => {
    const result = evaluateApprovals(
      changedOwnerships,
      {
        approvers: new Set(['lead']),
        teamMembers: new Map(),
      },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );

    assert.equal(result.approved, true);
    assert.equal(result.unapprovedFiles.length, 0);
  });

  it('per-directory mode requires local scope owners rather than root parent alone', () => {
    const result = evaluateApprovals(
      changedOwnerships,
      {
        approvers: new Set(['lead']),
        teamMembers: new Map(),
      },
      {
        mode: 'per-directory',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );

    assert.equal(result.approved, false);
    assert.deepEqual(
      result.unapprovedScopes.map((s) => s.ownersFile),
      ['backend/OWNERS', 'frontend/OWNERS'],
    );
  });

  it('satisfies ownership via team membership and bot approvals without double-counting', () => {
    const result = evaluateApprovals(
      changedOwnerships,
      {
        approvers: new Set(['alice', 'dependabot[bot]']),
        teamMembers: new Map([['acme/backend', new Set(['alice', 'charlie'])]]),
      },
      {
        mode: 'simple',
        minApprovals: 2,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );

    // alice is both direct and in @acme/backend -> must count as 1, not 2
    assert.equal(result.approved, false);
    assert.equal(result.unapprovedFiles[0]?.filePath, 'backend/api.ts');
    assert.equal(result.unapprovedFiles[0]?.currentApprovals, 1);

    const passing = evaluateApprovals(
      changedOwnerships,
      {
        approvers: new Set(['alice', 'charlie', 'bob', 'dependabot[bot]']),
        teamMembers: new Map([['acme/backend', new Set(['alice', 'charlie'])]]),
      },
      {
        mode: 'simple',
        minApprovals: 2,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.equal(passing.approved, true);
  });

  it('supports authorCountsAsOwner and requireOwnersForAllFiles', () => {
    const uncoveredStore = new MemoryOwnersStore({
      'backend/OWNERS': '@alice\n',
    });
    const r = new OwnersResolver(uncoveredStore);
    const files = ['backend/api.ts', 'docs/guide.md'].map(
      (f) => r.resolveFileOwnership(f).ownership,
    );

    const withAuthor = evaluateApprovals(
      files,
      {
        approvers: new Set(),
        teamMembers: new Map(),
        prAuthor: 'alice',
      },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: true,
        requireOwnersForAllFiles: true,
      },
    );

    assert.equal(withAuthor.approved, false);
    assert.deepEqual(withAuthor.approvedFiles, ['backend/api.ts']);
    assert.deepEqual(withAuthor.uncoveredFiles, ['docs/guide.md']);
  });

  it('computeActiveApprovers tracks latest decisive review state per reviewer', () => {
    const active = computeActiveApprovers([
      { user: { login: 'Alice' }, state: 'APPROVED' },
      { user: { login: 'Alice' }, state: 'COMMENTED' }, // keeps approval
      { user: { login: 'bob' }, state: 'APPROVED' },
      { user: { login: 'bob' }, state: 'DISMISSED' }, // revokes approval
      { user: { login: 'carol' }, state: 'CHANGES_REQUESTED' },
      { user: { login: 'carol' }, state: 'APPROVED' }, // re-approved
    ]);

    assert.deepEqual([...active].sort(), ['alice', 'carol']);
  });
});
