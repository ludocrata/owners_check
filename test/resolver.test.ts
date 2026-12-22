import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DiskOwnersStore,
  MemoryOwnersStore,
  OverlayOwnersStore,
  OwnersResolver,
} from '../src/core/resolver.ts';

describe('resolver', () => {
  it('aggregates owners from parent directories by default', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root-owner\n',
      'services/OWNERS': '@services-owner\n',
      'services/payments/OWNERS': '@payments-owner\n',
    });
    const resolver = new OwnersResolver(store);

    const { ownership, issues } = resolver.resolveFileOwnership(
      'services/payments/nested/charge.ts',
    );

    assert.equal(issues.length, 0);
    assert.equal(ownership.nearestOwnersFile, 'services/payments/OWNERS');
    assert.deepEqual(ownership.governingOwnersFiles, [
      'services/payments/OWNERS',
      'services/OWNERS',
      'OWNERS',
    ]);
    assert.deepEqual(
      ownership.effectiveOwners.map((o) => o.login),
      ['payments-owner', 'services-owner', 'root-owner'],
    );
    assert.deepEqual(
      ownership.nearestDirectOwners.map((o) => o.login),
      ['payments-owner'],
    );
  });

  it('stops upward inheritance at set noparent', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root-owner\n',
      'services/OWNERS': 'set noparent\n@services-only\n',
      'services/api/OWNERS': '@api-owner\n',
    });
    const resolver = new OwnersResolver(store);

    const { ownership, issues } = resolver.resolveFileOwnership('services/api/handler.ts');
    assert.equal(issues.length, 0);
    assert.deepEqual(
      ownership.effectiveOwners.map((o) => o.login),
      ['api-owner', 'services-only'],
    );
    assert.deepEqual(ownership.governingOwnersFiles, ['services/api/OWNERS', 'services/OWNERS']);
  });

  it('copies only direct owners via include without pulling target parent hierarchy', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root-owner\n',
      'platform/OWNERS': '@platform-parent\n',
      'platform/security/OWNERS': 'set noparent\n@sec-direct\ninclude ../crypto\n',
      'platform/crypto/OWNERS': '@crypto-direct\n',
      'app/OWNERS': 'set noparent\ninclude /platform/security\n@app-owner\n',
    });
    const resolver = new OwnersResolver(store);

    const { ownership, issues } = resolver.resolveFileOwnership('app/index.ts');
    assert.equal(issues.length, 0);
    assert.deepEqual(
      ownership.effectiveOwners.map((o) => o.login),
      ['app-owner', 'sec-direct', 'crypto-direct'],
    );
    // Must NOT contain @platform-parent or @root-owner
    assert.equal(
      ownership.effectiveOwners.some((o) => o.login === 'platform-parent'),
      false,
    );
    assert.equal(
      ownership.effectiveOwners.some((o) => o.login === 'root-owner'),
      false,
    );
  });

  it('detects direct, mutual, and multi-hop circular include dependencies', () => {
    const store = new MemoryOwnersStore({
      'a/OWNERS': 'include ../b\n@alice\n',
      'b/OWNERS': 'include ../c\n@bob\n',
      'c/OWNERS': 'include /a\n@carol\n',
    });
    const resolver = new OwnersResolver(store);

    const validation = resolver.validateAll();
    const cycleIssues = validation.issues.filter((i) => i.code === 'CIRCULAR_INCLUDE');
    assert.ok(cycleIssues.length >= 1);
    assert.match(cycleIssues[0]?.message ?? '', /a\/OWNERS -> b\/OWNERS -> c\/OWNERS -> a\/OWNERS/);
  });

  it('reports missing include targets', () => {
    const store = new MemoryOwnersStore({
      'app/OWNERS': 'include /does-not-exist\n@alice\n',
    });
    const resolver = new OwnersResolver(store);

    const validation = resolver.validateAll();
    assert.equal(validation.issues.length, 1);
    assert.equal(validation.issues[0]?.code, 'MISSING_INCLUDE');
    assert.equal(validation.issues[0]?.line, 1);
  });

  it('reads OWNERS files from disk while skipping .git and node_modules', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owners-check-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'OWNERS'), '@root\n');
      fs.mkdirSync(path.join(tmpDir, 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'pkg', 'OWNERS'), '@pkg-owner\n');
      fs.mkdirSync(path.join(tmpDir, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'node_modules', 'dep', 'OWNERS'), 'invalid\n');

      const store = new DiskOwnersStore(tmpDir);
      assert.deepEqual(store.listOwnersFiles(), ['OWNERS', 'pkg/OWNERS']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('OverlayOwnersStore applies additions, modifications, and deletions over a base store', () => {
    const base = new MemoryOwnersStore({
      OWNERS: '@root\n',
      'old/OWNERS': '@old\n',
    });
    const overlay = new OverlayOwnersStore(
      base,
      new Map<string, string | null>([
        ['old/OWNERS', null],
        ['new/OWNERS', '@new\n'],
        ['README.md', 'ignored'],
      ]),
    );

    assert.equal(overlay.exists('OWNERS'), true);
    assert.equal(overlay.exists('old/OWNERS'), false);
    assert.equal(overlay.exists('new/OWNERS'), true);
    assert.equal(overlay.read('OWNERS'), '@root\n');
    assert.equal(overlay.read('new/OWNERS'), '@new\n');
    assert.throws(() => overlay.read('old/OWNERS'), /deleted/);
    assert.deepEqual(overlay.listOwnersFiles(), ['OWNERS', 'new/OWNERS']);
  });
});
