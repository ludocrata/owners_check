import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateApprovals } from '../src/core/evaluator.ts';
import {
  COMMENT_MARKER,
  formatFailureMarkdown,
  formatSuccessMarkdown,
} from '../src/core/format.ts';
import { parseOwnersContent, resolveIncludeDir } from '../src/core/parser.ts';
import { MemoryOwnersStore, OwnersResolver } from '../src/core/resolver.ts';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('parser and resolver edge cases', () => {
  it('handles UTF-8 BOM, CRLF endings, trailing whitespace, and empty files', () => {
    const bomCrlf = '\uFEFFset noparent\r\n@Alice  \r\ninclude /shared  # comment\r\n';
    const parsed = parseOwnersContent(bomCrlf, 'services/billing');
    assert.equal(parsed.issues.length, 0);
    assert.equal(parsed.noParent, true);
    assert.equal(parsed.owners[0]?.login, 'alice');
    assert.equal(parsed.includes[0]?.resolvedDir, 'shared');

    const empty = parseOwnersContent('   \r\n# only comments\n', '');
    assert.equal(empty.issues.length, 0);
    assert.equal(empty.owners.length, 0);
    assert.equal(empty.noParent, false);
  });

  it('allows diamond include graphs without false-positive circular dependency errors', () => {
    const store = new MemoryOwnersStore({
      'a/OWNERS': 'include /b\ninclude /c\n@a-owner\n',
      'b/OWNERS': 'include /d\n@b-owner\n',
      'c/OWNERS': 'include /d\n@c-owner\n',
      'd/OWNERS': '@d-owner\n',
    });
    const resolver = new OwnersResolver(store);

    const validation = resolver.validateAll();
    assert.equal(validation.issues.length, 0);

    const { ownership } = resolver.resolveFileOwnership('a/file.ts');
    assert.deepEqual(
      ownership.effectiveOwners.map((o) => o.login),
      ['a-owner', 'b-owner', 'd-owner', 'c-owner'],
    );
  });

  it('detects self-include and indirect cycles (a -> b -> c -> b)', () => {
    const selfStore = new MemoryOwnersStore({
      'self/OWNERS': 'include .\n@alice\n',
    });
    const selfValidation = new OwnersResolver(selfStore).validateAll();
    assert.equal(selfValidation.issues[0]?.code, 'CIRCULAR_INCLUDE');
    assert.match(selfValidation.issues[0]?.message ?? '', /self\/OWNERS -> self\/OWNERS/);

    const indirectStore = new MemoryOwnersStore({
      'a/OWNERS': 'include /b\n@alice\n',
      'b/OWNERS': 'include /c\n@bob\n',
      'c/OWNERS': 'include /b\n@carol\n',
    });
    const indirectValidation = new OwnersResolver(indirectStore).validateAll();
    const cycleIssues = indirectValidation.issues.filter((i) => i.code === 'CIRCULAR_INCLUDE');
    assert.ok(cycleIssues.length >= 1);
    assert.match(cycleIssues[0]?.message ?? '', /b\/OWNERS -> c\/OWNERS -> b\/OWNERS/);
  });

  it('set noparent inside an included file does not stop the including file from inheriting parents', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root-owner\n',
      'shared/OWNERS': 'set noparent\n@shared-owner\n',
      'app/OWNERS': 'include /shared\n@app-owner\n',
    });
    const resolver = new OwnersResolver(store);

    const { ownership, issues } = resolver.resolveFileOwnership('app/main.ts');
    assert.equal(issues.length, 0);
    assert.deepEqual(
      ownership.effectiveOwners.map((o) => o.login),
      ['app-owner', 'shared-owner', 'root-owner'],
    );
  });

  it('handles set noparent with zero owners (explicitly clearing a subtree)', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root-owner\n',
      'generated/OWNERS': 'set noparent\n',
    });
    const resolver = new OwnersResolver(store);
    const { ownership, issues } = resolver.resolveFileOwnership('generated/schema.ts');
    assert.equal(issues.length, 0);
    assert.equal(ownership.effectiveOwners.length, 0);

    const allowed = evaluateApprovals(
      [ownership],
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.equal(allowed.approved, true);

    const required = evaluateApprovals(
      [ownership],
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: true,
      },
    );
    assert.equal(required.approved, false);
    assert.deepEqual(required.uncoveredFiles, ['generated/schema.ts']);
  });

  it('handles dotfiles, spaces, and unicode filenames in paths', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@root\n',
      '.github/OWNERS': 'set noparent\n@ci-admin\n',
    });
    const resolver = new OwnersResolver(store);
    const gh = resolver.resolveFileOwnership('.github/workflows/ci.yml').ownership;
    assert.deepEqual(
      gh.effectiveOwners.map((o) => o.login),
      ['ci-admin'],
    );

    const unicode = resolver.resolveFileOwnership('docs/guía rápida/my file.md').ownership;
    assert.deepEqual(
      unicode.effectiveOwners.map((o) => o.login),
      ['root'],
    );
  });
});

describe('evaluator modes and markdown formatting', () => {
  it('covers validate-only mode, per-directory uncovered files, and full failure markdown sections', () => {
    const store = new MemoryOwnersStore({
      'a/OWNERS': '@alice\n',
      'a/empty/OWNERS': '# inherits from a\n',
    });
    const resolver = new OwnersResolver(store);
    const ownerships = ['a/f1.ts', 'a/f2.ts', 'a/empty/f3.ts', 'unowned/f4.ts'].map(
      (f) => resolver.resolveFileOwnership(f).ownership,
    );

    const validateOnly = evaluateApprovals(
      ownerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'validate-only',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: true,
      },
    );
    assert.equal(validateOnly.approved, true);
    assert.equal(validateOnly.approvedFiles.length, 4);

    // per-directory with uncovered allowed vs required
    const perDirAllow = evaluateApprovals(
      ownerships,
      { approvers: new Set(['alice']), teamMembers: new Map() },
      {
        mode: 'per-directory',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.equal(perDirAllow.approved, true);

    const perDirFail = evaluateApprovals(
      ownerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'per-directory',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: true,
      },
    );
    assert.equal(perDirFail.approved, false);
    assert.deepEqual(perDirFail.uncoveredFiles, ['unowned/f4.ts']);
    assert.equal(perDirFail.unapprovedScopes.length, 2);

    const failureMd = formatFailureMarkdown(perDirFail, [
      { file: 'a/OWNERS', line: 1, code: 'INVALID_SYNTAX', message: 'Bad line' },
    ]);
    assert.match(failureMd, new RegExp(COMMENT_MARKER));
    assert.doesNotMatch(failureMd, /OWNERS Check Failed/);
    assert.match(failureMd, /> \[!CAUTION\]\n> \*\*`OWNERS` errors\*\*/);
    assert.match(failureMd, /> \[!WARNING\]\n> \*\*Uncovered files\*\*/);
    assert.match(failureMd, /> \[!WARNING\]\n> \*\*Missing approvals\*\*/);
    // Only 1 approval needed -> Approvals column is omitted; multiple files collapse into <details>
    assert.doesNotMatch(failureMd, /\| Approvals \|/);
    assert.match(failureMd, /\| Scope \| Eligible Owners \| Path \|/);
    assert.match(failureMd, /<details><summary>2 files<\/summary>/);

    const successMd = formatSuccessMarkdown('per-directory', 4);
    assert.match(successMd, /> \[!TIP\]\n> \*\*OWNERS check passed\*\*/);
    assert.match(successMd, /4 changed file/);
  });

  it('collapses files and drops redundant superset owner rows in simple mode, showing Approvals only when > 1', () => {
    const store = new MemoryOwnersStore({
      OWNERS: '@alice\n@bob\n',
      'strict/OWNERS': 'set noparent\n@alice\n',
      'other/OWNERS': 'set noparent\n@carol\n',
    });
    const resolver = new OwnersResolver(store);
    const ownerships = ['README.md', 'strict/a.ts', 'strict/b.ts', 'other/c.ts'].map(
      (f) => resolver.resolveFileOwnership(f).ownership,
    );

    const singleEval = evaluateApprovals(
      ownerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    const singleMd = formatFailureMarkdown(singleEval, []);
    assert.doesNotMatch(singleMd, /OWNERS Check Failed/);
    assert.doesNotMatch(singleMd, /\| Approvals \|/);
    // {@alice} is a subset of {@alice, @bob} -> README.md row is redundant and dropped
    assert.doesNotMatch(singleMd, /README\.md/);
    assert.doesNotMatch(singleMd, /`@bob`/);
    // strict/a.ts and strict/b.ts share unique folder strict/ -> collapses to `strict/`
    assert.match(singleMd, /\| `@alice` \| `strict\/` \|/);
    // other/c.ts is exclusively under other/ -> collapses to `other/`
    assert.match(singleMd, /\| `@carol` \| `other\/` \|/);

    // When another row also contains files under the same folder, keep the parent row expanded
    const nestedStore = new MemoryOwnersStore({
      'svc/OWNERS': '@alice\n',
      'svc/sub/OWNERS': 'set noparent\n@bob\n',
    });
    const nestedResolver = new OwnersResolver(nestedStore);
    const nestedOwnerships = ['svc/a.ts', 'svc/b.ts', 'svc/sub/c.ts'].map(
      (f) => nestedResolver.resolveFileOwnership(f).ownership,
    );
    const nestedEval = evaluateApprovals(
      nestedOwnerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    const nestedMd = formatFailureMarkdown(nestedEval, []);
    // svc/ is shared with svc/sub/c.ts -> falls back to <details>
    assert.match(nestedMd, /\| `@alice` \| <details><summary>2 files<\/summary>/);
    // svc/sub/ is unique to @bob -> collapses to `svc/sub/`
    assert.match(nestedMd, /\| `@bob` \| `svc\/sub\/` \|/);

    // Root-level file cannot collapse to a folder
    const rootEval = evaluateApprovals(
      [resolver.resolveFileOwnership('README.md').ownership],
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.match(formatFailureMarkdown(rootEval, []), /\| `@alice`, `@bob` \| `README\.md` \|/);

    // When minApprovals > 1, Approvals column is shown for both simple and per-directory modes
    const multiEval = evaluateApprovals(
      ownerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'simple',
        minApprovals: 2,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.match(formatFailureMarkdown(multiEval, []), /\| Approvals \|/);

    const multiPerDir = evaluateApprovals(
      ownerships,
      { approvers: new Set(), teamMembers: new Map() },
      {
        mode: 'per-directory',
        minApprovals: 2,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: false,
      },
    );
    assert.match(formatFailureMarkdown(multiPerDir, []), /\| Scope \| Approvals \|/);
  });
});

describe('seeded property / fuzz tests', () => {
  it('parser never throws on arbitrary fuzzed inputs and resolveIncludeDir never escapes root', () => {
    const rand = mulberry32(20261221);
    const alphabet = 'abcXYZ0123/-_.@# []\t\r\n!setnoparentinclude';

    for (let i = 0; i < 200; i++) {
      const len = Math.floor(rand() * 120);
      let text = '';
      for (let j = 0; j < len; j++) {
        text += alphabet[Math.floor(rand() * alphabet.length)];
      }
      const parsed = parseOwnersContent(text, 'a/b');
      assert.equal(parsed.filePath, 'a/b/OWNERS');

      const resolved = resolveIncludeDir('a/b', text.split('\n')[0] ?? '');
      if (resolved !== null) {
        assert.equal(resolved.startsWith('/'), false);
        assert.equal(resolved === '..' || resolved.startsWith('../'), false);
      }
    }
  });

  it('random OWNERS graphs with cycles never stack-overflow and always report CIRCULAR_INCLUDE', () => {
    const rand = mulberry32(424242);
    const dirs = ['d0', 'd1', 'd2', 'd3', 'd4'];

    for (let trial = 0; trial < 100; trial++) {
      const edges = new Map<string, string[]>();
      const files: Record<string, string> = {};

      for (const d of dirs) {
        const lines: string[] = [];
        if (rand() < 0.3) {
          lines.push('set noparent');
        }
        const targets: string[] = [];
        for (const t of dirs) {
          if (rand() < 0.28) {
            lines.push(`include /${t}`);
            targets.push(t);
          }
        }
        lines.push(`@user-${d}`);
        edges.set(d, targets);
        files[`${d}/OWNERS`] = `${lines.join('\n')}\n`;
      }

      // Ground-truth cycle detection via DFS
      const hasCycle = (() => {
        const state = new Map<string, number>();
        const dfs = (u: string): boolean => {
          state.set(u, 1);
          for (const v of edges.get(u) ?? []) {
            if (state.get(v) === 1) return true;
            if ((state.get(v) ?? 0) === 0 && dfs(v)) return true;
          }
          state.set(u, 2);
          return false;
        };
        return dirs.some((d) => (state.get(d) ?? 0) === 0 && dfs(d));
      })();

      const resolver = new OwnersResolver(new MemoryOwnersStore(files));
      const validation = resolver.validateAll();
      const reportedCycles = validation.issues.filter((i) => i.code === 'CIRCULAR_INCLUDE');
      assert.equal(reportedCycles.length > 0, hasCycle);
    }
  });

  it('satisfies approval monotonicity under random reviewer sets', () => {
    const rand = mulberry32(99991);
    const store = new MemoryOwnersStore({
      OWNERS: '@u0\n',
      'svc/OWNERS': '@u1\n@u2\n',
      'svc/sub/OWNERS': 'set noparent\n@u3\n',
    });
    const resolver = new OwnersResolver(store);
    const ownerships = ['README.md', 'svc/a.ts', 'svc/sub/b.ts'].map(
      (f) => resolver.resolveFileOwnership(f).ownership,
    );
    const allReviewers = ['u0', 'u1', 'u2', 'u3', 'outsider1', 'outsider2'];

    for (let trial = 0; trial < 80; trial++) {
      const baseApprovers = new Set(allReviewers.filter(() => rand() < 0.4));
      const opts = {
        mode: rand() < 0.5 ? ('simple' as const) : ('per-directory' as const),
        minApprovals: 1,
        authorCountsAsOwner: false,
        requireOwnersForAllFiles: true,
      };
      const base = evaluateApprovals(
        ownerships,
        { approvers: baseApprovers, teamMembers: new Map() },
        opts,
      );

      // Adding a non-owner must NEVER turn false -> true
      const withOutsider = evaluateApprovals(
        ownerships,
        { approvers: new Set([...baseApprovers, 'stranger']), teamMembers: new Map() },
        opts,
      );
      if (!base.approved) {
        assert.equal(withOutsider.approved, false);
      }

      // Adding any owner must NEVER turn true -> false
      const withOwner = evaluateApprovals(
        ownerships,
        { approvers: new Set([...baseApprovers, 'u3']), teamMembers: new Map() },
        opts,
      );
      if (base.approved) {
        assert.equal(withOwner.approved, true);
      }
    }
  });
});
