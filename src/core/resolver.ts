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

export function dedupeIssues(issues: readonly OwnersIssue[]): OwnersIssue[] {
  const seen = new Set<string>();
  const unique: OwnersIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.file}:${issue.line}:${issue.code}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(issue);
    }
  }
  return unique;
}

function mergeUniqueOwners(target: Map<string, OwnerEntry>, owners: readonly OwnerEntry[]): void {
  for (const owner of owners) {
    if (!target.has(owner.normalized)) {
      target.set(owner.normalized, owner);
    }
  }
}

export class DiskOwnersStore implements OwnersStore {
  readonly repoRoot: string;
  readonly ownersFilename: string;

  constructor(repoRoot: string, ownersFilename = 'OWNERS') {
    this.repoRoot = path.resolve(repoRoot);
    this.ownersFilename = ownersFilename;
  }

  exists(repoRelativePath: string): boolean {
    try {
      return fs.statSync(path.join(this.repoRoot, repoRelativePath)).isFile();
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
      for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) {
            walk(relDir === '' ? entry.name : `${relDir}/${entry.name}`);
          }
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
    this.files = new Map(
      Object.entries(files).map(([k, v]) => [k.replaceAll('\\', '/').replace(/^\/+/, ''), v]),
    );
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
    return [...this.files.keys()]
      .filter((p) => path.posix.basename(p) === this.ownersFilename)
      .sort();
  }
}

/**
 * Overlays in-memory file overrides (or `null` for deletions) on top of a base store.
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
   * Resolves direct owners in `dir/OWNERS` plus transitive `include` directives
   * (direct-only: ignores included folders' parent directories and `set noparent`).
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

    const result = this.resolveDirectInternal(parsed, []);
    this.directCache.set(normalizedDir, result);
    return result;
  }

  private resolveDirectInternal(
    parsed: ParsedOwnersFile,
    visiting: string[],
  ): DirectResolutionResult {
    const ownersByKey = new Map<string, OwnerEntry>();
    mergeUniqueOwners(ownersByKey, parsed.owners);

    const issues: OwnersIssue[] = [...parsed.issues];
    visiting.push(parsed.dir);

    for (const inc of parsed.includes) {
      const targetDir = inc.resolvedDir;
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

      const targetParsed = this.getParsedFile(targetDir);
      if (!targetParsed) {
        const targetFilePath = joinRepoPath(targetDir, this.store.ownersFilename);
        issues.push({
          file: inc.sourceFile,
          line: inc.line,
          code: 'MISSING_INCLUDE',
          message: `Included OWNERS file not found: "${targetFilePath}" (from "include ${inc.rawPath}")`,
        });
        continue;
      }

      const includedResult = this.resolveDirectInternal(targetParsed, visiting);
      mergeUniqueOwners(ownersByKey, includedResult.owners);
      issues.push(...includedResult.issues);
    }

    visiting.pop();

    return {
      parsed,
      owners: [...ownersByKey.values()],
      issues: dedupeIssues(issues),
    };
  }

  /**
   * Resolves effective ownership for a repo-relative file by walking upward to
   * the repo root, stopping at `set noparent`.
   */
  resolveFileOwnership(filePath: string): { ownership: FileOwnership; issues: OwnersIssue[] } {
    const cleanFile = filePath.replaceAll('\\', '/').replace(/^\/+/, '');
    const ownersByKey = new Map<string, OwnerEntry>();
    const governingOwnersFiles: string[] = [];
    const issues: OwnersIssue[] = [];
    let nearestDirectOwners: readonly OwnerEntry[] = [];

    for (const dir of getAncestorDirs(path.posix.dirname(cleanFile))) {
      const resolved = this.resolveDirectOwners(dir);
      if (!resolved) {
        continue;
      }

      if (governingOwnersFiles.length === 0) {
        nearestDirectOwners = resolved.owners;
      }
      governingOwnersFiles.push(resolved.parsed.filePath);
      mergeUniqueOwners(ownersByKey, resolved.owners);
      issues.push(...resolved.issues);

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
      issues: dedupeIssues(issues),
    };
  }

  validateOwnersFiles(ownersFilePaths: readonly string[]): RepositoryValidationResult {
    const files: ParsedOwnersFile[] = [];
    const issues: OwnersIssue[] = [];
    const uniqueOwnersByKey = new Map<string, OwnerEntry>();

    for (const filePath of ownersFilePaths) {
      const cleanPath = filePath.replaceAll('\\', '/').replace(/^\/+/, '');
      const resolved = this.resolveDirectOwners(normalizeRepoDir(path.posix.dirname(cleanPath)));
      if (!resolved) {
        continue;
      }

      files.push(resolved.parsed);
      mergeUniqueOwners(uniqueOwnersByKey, resolved.parsed.owners);
      issues.push(...resolved.issues);
    }

    return {
      files,
      issues: dedupeIssues(issues),
      uniqueOwners: [...uniqueOwnersByKey.values()],
    };
  }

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
