import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DiskOwnersStore, OwnersResolver, type OwnersStore } from '../core/resolver.ts';
import type { OwnersIssue } from '../core/types.ts';
import { validateOwnersAccess } from '../github/access.ts';
import { type GitHubClient, OctokitGitHubClient } from '../github/client.ts';
import { parseRepositorySlug } from '../github/context.ts';

export interface PreCommitCliOptions {
  readonly files: string[];
  readonly all: boolean;
  readonly checkAccess: boolean;
  readonly repo?: string;
  readonly repoRoot: string;
  readonly ownersFilename: string;
  readonly token?: string;
  readonly orgToken?: string;
  readonly apiUrl?: string;
  readonly help: boolean;
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): PreCommitCliOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      all: { type: 'boolean', default: false },
      'check-access': { type: 'boolean', default: false },
      repo: { type: 'string' },
      'repo-root': { type: 'string' },
      'owners-filename': { type: 'string' },
      token: { type: 'string' },
      'org-token': { type: 'string' },
    },
  });

  const repo = values.repo ?? env.GITHUB_REPOSITORY;
  const token = values.token ?? env.GITHUB_TOKEN ?? env.GH_TOKEN;
  const orgToken = values['org-token'] ?? env.OWNERS_ORG_TOKEN;

  return {
    files: positionals,
    all: values.all,
    checkAccess: values['check-access'],
    ...(repo !== undefined ? { repo } : {}),
    repoRoot: path.resolve(values['repo-root'] ?? process.cwd()),
    ownersFilename: values['owners-filename'] ?? 'OWNERS',
    ...(token !== undefined ? { token } : {}),
    ...(orgToken !== undefined ? { orgToken } : {}),
    ...(env.GITHUB_API_URL !== undefined ? { apiUrl: env.GITHUB_API_URL } : {}),
    help: values.help,
  };
}

export function parseGitHubRepoFromRemoteUrl(remoteUrl: string): string | null {
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i.exec(remoteUrl.trim());
  return match?.[1] ?? null;
}

function execSilent(cmd: string, args: string[], env?: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      ...(env ? { env } : {}),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

const HELP_TEXT = `Usage: owners-check [options] [files...]

Validate OWNERS files for syntax, include targets, circular dependencies,
and (optionally) GitHub repository access.

Options:
  --all                     Validate all OWNERS files in the repository
  --check-access            Verify users, teams, and bots against the GitHub API
  --repo <owner/repo>       GitHub repository slug (auto-detected from git remote)
  --repo-root <path>        Repository root directory (default: current directory)
  --owners-filename <name>  OWNERS filename (default: OWNERS)
  --token <token>           GitHub token (defaults to GITHUB_TOKEN, GH_TOKEN, or \`gh auth token\`)
  --org-token <token>       Optional org-scoped token for @org/team checks (or OWNERS_ORG_TOKEN)
  -h, --help                Show this help message`;

export async function runPreCommitCli(
  argv: readonly string[],
  io: CliIo = { stdout: console.log, stderr: console.error },
  overrides?: { store?: OwnersStore; client?: GitHubClient; env?: NodeJS.ProcessEnv },
): Promise<number> {
  let options: PreCommitCliOptions;
  try {
    options = parseCliArgs(argv, overrides?.env);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 2;
  }

  if (options.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const store = overrides?.store ?? new DiskOwnersStore(options.repoRoot, options.ownersFilename);
  const targetFiles = options.all
    ? store.listOwnersFiles()
    : options.files
        .map((f) => {
          const abs = path.isAbsolute(f) ? f : path.resolve(options.repoRoot, f);
          return path.relative(options.repoRoot, abs).replaceAll('\\', '/');
        })
        .filter((rel) => path.posix.basename(rel) === options.ownersFilename && store.exists(rel));

  if (targetFiles.length === 0) {
    io.stdout(`No ${options.ownersFilename} files to validate.`);
    return 0;
  }

  const validation = new OwnersResolver(store).validateOwnersFiles(targetFiles);
  const issues: OwnersIssue[] = [...validation.issues];

  if (options.checkAccess) {
    let client = overrides?.client;
    if (!client) {
      const remoteUrl = execSilent('git', ['-C', options.repoRoot, 'remote', 'get-url', 'origin']);
      const repoSlug = options.repo ?? (remoteUrl ? parseGitHubRepoFromRemoteUrl(remoteUrl) : null);
      if (!repoSlug) {
        io.stderr(
          'Error: --check-access requires --repo <owner/repo> or a GitHub "origin" git remote.',
        );
        return 1;
      }

      const token = options.token ?? execSilent('gh', ['auth', 'token'], overrides?.env);
      if (!token) {
        io.stderr(
          'Error: --check-access requires GITHUB_TOKEN, GH_TOKEN, --token, or an authenticated `gh` CLI session.',
        );
        return 1;
      }

      const { owner, repo } = parseRepositorySlug(repoSlug);
      client = new OctokitGitHubClient({
        owner,
        repo,
        token,
        ...(options.orgToken ? { orgToken: options.orgToken } : {}),
        ...(options.apiUrl ? { baseUrl: options.apiUrl } : {}),
      });
    }

    const directEntries = validation.files.flatMap((parsed) => parsed.owners);
    issues.push(...(await validateOwnersAccess(directEntries, client)));
  }

  if (issues.length > 0) {
    for (const issue of issues) {
      io.stderr(`${issue.file}:${issue.line}: [${issue.code}] ${issue.message}`);
    }
    return 1;
  }

  io.stdout(`Validated ${validation.files.length} ${options.ownersFilename} file(s): OK`);
  return 0;
}
