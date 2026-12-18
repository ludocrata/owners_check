import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeRepoDir, parseOwnersContent, resolveIncludeDir } from '../src/core/parser.ts';

describe('parser', () => {
  it('parses users, teams, bots, comments, set noparent, and includes', () => {
    const content = `
      # Top comment
      set noparent # inline comment

      include /security
      include ../shared

      @Alice
      @acme-org/Backend_Team # team comment
      dependabot[bot]
      @renovate[bot]
      @alice # duplicate should be deduplicated
    `;

    const parsed = parseOwnersContent(content, 'services/payments');
    assert.equal(parsed.dir, 'services/payments');
    assert.equal(parsed.filePath, 'services/payments/OWNERS');
    assert.equal(parsed.noParent, true);
    assert.equal(parsed.issues.length, 0);

    assert.deepEqual(
      parsed.includes.map((i) => ({ raw: i.rawPath, resolved: i.resolvedDir })),
      [
        { raw: '/security', resolved: 'security' },
        { raw: '../shared', resolved: 'services/shared' },
      ],
    );

    assert.deepEqual(
      parsed.owners.map((o) => ({ kind: o.kind, login: o.login })),
      [
        { kind: 'user', login: 'alice' },
        { kind: 'team', login: 'acme-org/backend_team' },
        { kind: 'bot', login: 'dependabot[bot]' },
        { kind: 'bot', login: 'renovate[bot]' },
      ],
    );
  });

  it('flags invalid syntax, bare usernames/typos, and escaping includes', () => {
    const content = `
      noparent
      set unknown
      include
      include ../../outside
      @good-user
    `;

    const parsed = parseOwnersContent(content, 'sub');
    assert.equal(parsed.owners.length, 1);
    assert.equal(parsed.owners[0]?.login, 'good-user');
    assert.deepEqual(
      parsed.issues.map((i) => ({ line: i.line, code: i.code })),
      [
        { line: 2, code: 'INVALID_OWNER' },
        { line: 3, code: 'INVALID_SYNTAX' },
        { line: 4, code: 'INVALID_INCLUDE' },
        { line: 5, code: 'INVALID_INCLUDE' },
      ],
    );
  });

  it('normalizes directories and resolves include paths accurately', () => {
    assert.equal(normalizeRepoDir(''), '');
    assert.equal(normalizeRepoDir('.'), '');
    assert.equal(normalizeRepoDir('/'), '');
    assert.equal(normalizeRepoDir('/a/b/'), 'a/b');

    assert.equal(resolveIncludeDir('a/b', '/'), '');
    assert.equal(resolveIncludeDir('a/b', '/root-dir/'), 'root-dir');
    assert.equal(resolveIncludeDir('a/b', '../c'), 'a/c');
    assert.equal(resolveIncludeDir('a/b', '../..'), '');
    assert.equal(resolveIncludeDir('a', '../../escape'), null);
  });
});
