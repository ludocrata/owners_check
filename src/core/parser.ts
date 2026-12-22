import path from 'node:path';
import type { IncludeDirective, OwnerEntry, OwnersIssue, ParsedOwnersFile } from './types.ts';

const SET_NOPARENT_RE = /^set\s+noparent$/i;
const INCLUDE_RE = /^include(?:\s+(.*))?$/i;
const BOT_RE = /^@?([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)\[bot\]$/;
const TEAM_RE = /^@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const USER_RE = /^@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)$/;

/**
 * Normalizes a repo-relative directory path using POSIX separators.
 * Repo root is represented as `''`.
 */
export function normalizeRepoDir(dir: string): string {
  const posix = dir.replaceAll('\\', '/').trim();
  if (posix === '' || posix === '.' || posix === '/') {
    return '';
  }
  const normalized = path.posix.normalize(posix).replace(/^\/+/, '').replace(/\/+$/, '');
  return normalized === '.' ? '' : normalized;
}

/**
 * Joins a normalized repo-relative directory and filename.
 */
export function joinRepoPath(dir: string, filename: string): string {
  const cleanDir = normalizeRepoDir(dir);
  return cleanDir === '' ? filename : `${cleanDir}/${filename}`;
}

/**
 * Resolves an `include` folder target relative to `currentDir` or repo root.
 * Returns `null` if the target escapes the repository root.
 */
export function resolveIncludeDir(currentDir: string, rawTarget: string): string | null {
  const trimmed = rawTarget.trim().replaceAll('\\', '/');
  if (trimmed === '') {
    return null;
  }

  let candidate: string;
  if (trimmed.startsWith('/')) {
    candidate = path.posix.normalize(trimmed);
    if (candidate.startsWith('/..')) {
      return null;
    }
    const stripped = candidate.replace(/^\/+/, '').replace(/\/+$/, '');
    return stripped === '.' ? '' : stripped;
  }

  const base = normalizeRepoDir(currentDir);
  candidate = path.posix.normalize(base === '' ? trimmed : `${base}/${trimmed}`);
  if (candidate === '..' || candidate.startsWith('../')) {
    return null;
  }
  const stripped = candidate.replace(/\/+$/, '');
  return stripped === '.' ? '' : stripped;
}

function stripComment(line: string): string {
  const hashIndex = line.indexOf('#');
  return (hashIndex === -1 ? line : line.slice(0, hashIndex)).trim();
}

export function parseOwnerToken(
  token: string,
  sourceFile: string,
  line: number,
): OwnerEntry | null {
  const botMatch = BOT_RE.exec(token);
  if (botMatch?.[1]) {
    const login = `${botMatch[1].toLowerCase()}[bot]`;
    return {
      kind: 'bot',
      raw: token,
      normalized: `bot:${login}`,
      login,
      sourceFile,
      line,
    };
  }

  const teamMatch = TEAM_RE.exec(token);
  if (teamMatch?.[1] && teamMatch[2]) {
    const org = teamMatch[1].toLowerCase();
    const teamSlug = teamMatch[2].toLowerCase();
    const login = `${org}/${teamSlug}`;
    return {
      kind: 'team',
      raw: token,
      normalized: `team:${login}`,
      login,
      org,
      teamSlug,
      sourceFile,
      line,
    };
  }

  const userMatch = USER_RE.exec(token);
  if (userMatch?.[1]) {
    const login = userMatch[1].toLowerCase();
    return {
      kind: 'user',
      raw: token,
      normalized: `user:${login}`,
      login,
      sourceFile,
      line,
    };
  }

  return null;
}

export function parseOwnersContent(
  content: string,
  dir: string,
  ownersFilename = 'OWNERS',
): ParsedOwnersFile {
  const normalizedDir = normalizeRepoDir(dir);
  const filePath = joinRepoPath(normalizedDir, ownersFilename);
  const includes: IncludeDirective[] = [];
  const owners: OwnerEntry[] = [];
  const issues: OwnersIssue[] = [];
  const seenOwners = new Set<string>();

  let noParent = false;
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const cleaned = stripComment(lines[i] ?? '');
    if (cleaned === '') {
      continue;
    }

    if (SET_NOPARENT_RE.test(cleaned)) {
      noParent = true;
      continue;
    }

    const includeMatch = INCLUDE_RE.exec(cleaned);
    if (includeMatch) {
      const rawPath = (includeMatch[1] ?? '').trim();
      if (rawPath === '' || /\s/.test(rawPath)) {
        issues.push({
          file: filePath,
          line: lineNum,
          code: 'INVALID_INCLUDE',
          message: `Invalid include directive "${cleaned}". Expected: include <folder-path>`,
        });
        continue;
      }

      const resolvedDir = resolveIncludeDir(normalizedDir, rawPath);
      if (resolvedDir === null) {
        issues.push({
          file: filePath,
          line: lineNum,
          code: 'INVALID_INCLUDE',
          message: `Include path "${rawPath}" escapes repository root.`,
        });
        continue;
      }

      includes.push({
        rawPath,
        resolvedDir,
        sourceFile: filePath,
        line: lineNum,
      });
      continue;
    }

    if (/\s/.test(cleaned)) {
      issues.push({
        file: filePath,
        line: lineNum,
        code: 'INVALID_SYNTAX',
        message: `Unrecognized directive or entry "${cleaned}". Expected "@user", "@org/team", "name[bot]", "set noparent", or "include <folder>".`,
      });
      continue;
    }

    const owner = parseOwnerToken(cleaned, filePath, lineNum);
    if (!owner) {
      issues.push({
        file: filePath,
        line: lineNum,
        code: 'INVALID_OWNER',
        message: `Invalid owner entry "${cleaned}". Users must start with "@", teams use "@org/team-slug", and bots use "name[bot]".`,
      });
      continue;
    }

    if (!seenOwners.has(owner.normalized)) {
      seenOwners.add(owner.normalized);
      owners.push(owner);
    }
  }

  return {
    dir: normalizedDir,
    filePath,
    noParent,
    includes,
    owners,
    issues,
  };
}
