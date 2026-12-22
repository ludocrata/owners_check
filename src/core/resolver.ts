import fs from 'node:fs';
import path from 'node:path';
import { joinRepoPath, normalizeRepoDir, parseOwnersContent } from './parser.ts';
import type { FileOwnership, OwnerEntry, OwnersIssue, ParsedOwnersFile } from './types.ts';

export interface OwnersStore {
  readonly ownersFilename: string;
  exists(repoRelativePath: string): boolean;
  read(repoRelativePath: string): string;
  listOwnersFiles(): string[];
}

const IGNORED_DIRS = new Set(['.git', 'node_modules']);

export class DiskOwnersStore implements OwnersStore {
  readonly repoRoot: string;
  readonly ownersFilename: string;

  constructor(repoRoot: string, ownersFilename = 'OWNERS') {
    this.repoRoot = path.resolve(repoRoot);
    this.ownersFilename = ownersFilename;
  }

  exists(repoRelativePath: string): boolean {
    const full = path.join(this.repoRoot, repoRelativePath);
    try {
      return fs.statSync(full).isFile();
    } catch {
      return false;
    }
  }

  read(repoRelativePath: string): string {
    return fs.readFileSync(path.join(this.repoRoot, repoRelativePath), 'utf8');
  }

  listOwnersFiles(): string[] {
    const found: string[] = [];
    const walk = (relDir: string): void => {
      const fullDir = relDir === '' ? this.repoRoot : path.join(this.repoRoot, relDir);
      const entries = fs.readdirSync(fullDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) {
            continue;
          }
          walk(relDir === '' ? entry.name : `${relDir}/${entry.name}`);
        } else if (entry.isFile() && entry.name === this.ownersFilename) {
          found.push(joinRepoPath(relDir, entry.name));
        }
      }
    };
    walk('');
    return found.sort();
  }
}

export class MemoryOwnersStore implements OwnersStore {
  readonly ownersFilename: string;
  private readonly files: Map<string, string>;

  constructor(files: Record<string, string>, ownersFilename = 'OWNERS') {
    this.ownersFilename = ownersFilename;
    this.files = new Map();
    for (const [k, v] of Object.entries(files)) {
      const normalized = k.replaceAll('\\', '/').replace(/^\/+/, '');
      this.files.set(normalized, v);
    }
  }

  exists(repoRelativePath: string): boolean {
    return this.files.has(repoRelativePath);
  }

  read(repoRelativePath: string): string {
    const content = this.files.get(repoRelativePath);
    if (content === undefined) {
      throw new Error(`File not found in MemoryOwnersStore: ${repoRelativePath}`);
    }
    return content;
  }

  listOwnersFiles(): string[] {
    const matches: string[] = [];
    for (const filePath of this.files.keys()) {
      const base = path.posix.basename(filePath);
      if (base === this.ownersFilename) {
        matches.push(filePath);
      }
    }
    return matches.sort();
  }
}

/**
 * Overlays in-memory file overrides (or `null` for deletions) on top of a base store.
 * Used to validate PR-modified OWNERS files without mutating the default-branch checkout.
 */
export class OverlayOwnersStore implements OwnersStore {
  readonly ownersFilename: string;
  private readonly base: OwnersStore;
  private readonly overrides: ReadonlyMap<string, string | null>;

  constructor(base: OwnersStore, overrides: ReadonlyMap<string, string | null>) {
    this.base = base;
    this.ownersFilename = base.ownersFilename;
    this.overrides = overrides;
  }

  exists(repoRelativePath: string): boolean {
    if (this.overrides.has(repoRelativePath)) {
      return this.overrides.get(repoRelativePath) !== null;
    }
    return this.base.exists(repoRelativePath);
  }

  read(repoRelativePath: string): string {
    if (this.overrides.has(repoRelativePath)) {
      const value = this.overrides.get(repoRelativePath);
      if (value === null || value === undefined) {
        throw new Error(`File deleted in OverlayOwnersStore: ${repoRelativePath}`);
      }
      return value;
    }
    return this.base.read(repoRelativePath);
  }

  listOwnersFiles(): string[] {
    const paths = new Set(this.base.listOwnersFiles());
    for (const [filePath, content] of this.overrides) {
      if (path.posix.basename(filePath) !== this.ownersFilename) {
        continue;
      }
      if (content === null) {
        paths.delete(filePath);
      } else {
        paths.add(filePath);
      }
    }
    return [...paths].sort();
  }
}

export interface DirectResolutionResult {
  readonly parsed: ParsedOwnersFile;
  readonly owners: readonly OwnerEntry[];
  readonly issues: readonly OwnersIssue[];
}

export interface RepositoryValidationResult {
  readonly files: readonly ParsedOwnersFile[];
  readonly issues: readonly OwnersIssue[];
  readonly uniqueOwners: readonly OwnerEntry[];
}

export class OwnersResolver {
  private readonly store: OwnersStore;
  private readonly parsedCache = new Map<string, ParsedOwnersFile>();
  private readonly directCache = new Map<string, DirectResolutionResult>();

  constructor(store: OwnersStore) {
    this.store = store;
  }

  hasOwnersFile(dir: string): boolean {
    return this.store.exists(joinRepoPath(dir, this.store.ownersFilename));
  }

  getParsedFile(dir: string): ParsedOwnersFile | null {
    const normalizedDir = normalizeRepoDir(dir);
    const cached = this.parsedCache.get(normalizedDir);
    if (cached) {
      return cached;
    }

    const filePath = joinRepoPath(normalizedDir, this.store.ownersFilename);
    if (!this.store.exists(filePath)) {
      return null;
    }

    const parsed = parseOwnersContent(
      this.store.read(filePath),
      normalizedDir,
      this.store.ownersFilename,
    );
    this.parsedCache.set(normalizedDir, parsed);
    return parsed;
  }

  /**
   * Resolves owners directly listed in `dir/OWNERS` plus transitive `include`
   * directives (direct-only: does NOT walk parent directories of included folders).
   */
  resolveDirectOwners(dir: string): DirectResolutionResult | null {
    const normalizedDir = normalizeRepoDir(dir);
    const cached = this.directCache.get(normalizedDir);
    if (cached) {
      return cached;
    }

    const parsed = this.getParsedFile(normalizedDir);
    if (!parsed) {
      return null;
    }

    const visiting: string[] = [];
    const result = this.resolveDirectInternal(normalizedDir, visiting);
    this.directCache.set(normalizedDir, result);
    return result;
  }

  private resolveDirectInternal(dir: string, visiting: string[]): DirectResolutionResult {
    const parsed = this.getParsedFile(dir);
    if (!parsed) {
      throw new Error(`Expected OWNERS file in directory "${dir}"`);
    }

    const ownersByKey = new Map<string, OwnerEntry>();
    for (const owner of parsed.owners) {
      ownersByKey.set(owner.normalized, owner);
    }

    const issues: OwnersIssue[] = [...parsed.issues];
    visiting.push(dir);

    for (const inc of parsed.includes) {
      const targetDir = inc.resolvedDir;
      const targetFilePath = joinRepoPath(targetDir, this.store.ownersFilename);

      const cycleStart = visiting.indexOf(targetDir);
      if (cycleStart !== -1) {
        const chain = [...visiting.slice(cycleStart), targetDir]
          .map((d) => joinRepoPath(d, this.store.ownersFilename))
          .join(' -> ');
        issues.push({
          file: inc.sourceFile,
          line: inc.line,
          code: 'CIRCULAR_INCLUDE',
          message: `Circular include dependency detected: ${chain}`,
        });
        continue;
      }

      if (!this.store.exists(targetFilePath)) {
        issues.push({
          file: inc.sourceFile,
          line: inc.line,
          code: 'MISSING_INCLUDE',
          message: `Included OWNERS file not found: "${targetFilePath}" (from "include ${inc.rawPath}")`,
        });
        continue;
      }

      const includedResult = this.resolveDirectInternal(targetDir, visiting);
      for (const owner of includedResult.owners) {
        if (!ownersByKey.has(owner.normalized)) {
          ownersByKey.set(owner.normalized, owner);
        }
      }
      for (const issue of includedResult.issues) {
        if (
          issue.code === 'CIRCULAR_INCLUDE' &&
          issues.some(
            (existing) =>
              existing.code === issue.code &&
              existing.file === issue.file &&
              existing.line === issue.line &&
              existing.message === issue.message,
          )
        ) {
          continue;
        }
        issues.push(issue);
      }
    }

    visiting.pop();

    return {
      parsed,
      owners: [...ownersByKey.values()],
      issues,
    };
  }

  /**
   * Resolves effective ownership for any repo-relative file path by walking upward
   * from its containing directory to the repo root, stopping at `set noparent`.
   */
  resolveFileOwnership(filePath: string): { ownership: FileOwnership; issues: OwnersIssue[] } {
    const cleanFile = filePath.replaceAll('\\', '/').replace(/^\/+/, '');
    const startDir = path.posix.dirname(cleanFile);
    const ancestors = getAncestorDirs(startDir);

    const ownersByKey = new Map<string, OwnerEntry>();
    const governingOwnersFiles: string[] = [];
    const issues: OwnersIssue[] = [];
    const seenIssues = new Set<string>();
    let nearestDirectOwners: readonly OwnerEntry[] = [];

    for (const dir of ancestors) {
      const resolved = this.resolveDirectOwners(dir);
      if (!resolved) {
        continue;
      }

      if (governingOwnersFiles.length === 0) {
        nearestDirectOwners = resolved.owners;
      }
      governingOwnersFiles.push(resolved.parsed.filePath);
      for (const owner of resolved.owners) {
        if (!ownersByKey.has(owner.normalized)) {
          ownersByKey.set(owner.normalized, owner);
        }
      }

      for (const issue of resolved.issues) {
        const key = `${issue.file}:${issue.line}:${issue.code}:${issue.message}`;
        if (!seenIssues.has(key)) {
          seenIssues.add(key);
          issues.push(issue);
        }
      }

      if (resolved.parsed.noParent) {
        break;
      }
    }

    const nearestOwnersFile = governingOwnersFiles[0];
    return {
      ownership: {
        filePath: cleanFile,
        effectiveOwners: [...ownersByKey.values()],
        nearestDirectOwners,
        governingOwnersFiles,
        ...(nearestOwnersFile !== undefined ? { nearestOwnersFile } : {}),
      },
      issues,
    };
  }

  /**
   * Validates a specific list of repo-relative `OWNERS` file paths.
   */
  validateOwnersFiles(ownersFilePaths: readonly string[]): RepositoryValidationResult {
    const files: ParsedOwnersFile[] = [];
    const issues: OwnersIssue[] = [];
    const seenIssues = new Set<string>();
    const uniqueOwnersByKey = new Map<string, OwnerEntry>();

    for (const filePath of ownersFilePaths) {
      const cleanPath = filePath.replaceAll('\\', '/').replace(/^\/+/, '');
      const dir = normalizeRepoDir(path.posix.dirname(cleanPath));
      const resolved = this.resolveDirectOwners(dir);
      if (!resolved) {
        continue;
      }

      files.push(resolved.parsed);
      for (const owner of resolved.parsed.owners) {
        if (!uniqueOwnersByKey.has(owner.normalized)) {
          uniqueOwnersByKey.set(owner.normalized, owner);
        }
      }

      for (const issue of resolved.issues) {
        const key = `${issue.file}:${issue.line}:${issue.code}:${issue.message}`;
        if (!seenIssues.has(key)) {
          seenIssues.add(key);
          issues.push(issue);
        }
      }
    }

    return {
      files,
      issues,
      uniqueOwners: [...uniqueOwnersByKey.values()],
    };
  }

  /**
   * Discovers and validates every `OWNERS` file in the repository.
   */
  validateAll(): RepositoryValidationResult {
    return this.validateOwnersFiles(this.store.listOwnersFiles());
  }
}

export function getAncestorDirs(dir: string): string[] {
  const normalized = normalizeRepoDir(dir);
  if (normalized === '') {
    return [''];
  }

  const parts = normalized.split('/');
  const result: string[] = [];
  for (let i = parts.length; i > 0; i--) {
    result.push(parts.slice(0, i).join('/'));
  }
  result.push('');
  return result;
}
