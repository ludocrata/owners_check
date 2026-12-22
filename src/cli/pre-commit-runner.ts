import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { DiskOwnersStore, OwnersResolver, type OwnersStore } from '../core/resolver.ts';
import type { OwnerEntry, OwnersIssue } from '../core/types.ts';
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
  const files: string[] = [];
  let all = false;
  let checkAccess = false;
  let repo: string | undefined = env.GITHUB_REPOSITORY;
  let repoRoot = process.cwd();
  let ownersFilename = 'OWNERS';
  let token: string | undefined = env.GITHUB_TOKEN ?? env.GH_TOKEN;
  let orgToken: string | undefined = env.OWNERS_ORG_TOKEN;
  const apiUrl: string | undefined = env.GITHUB_API_URL;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--all') {
      all = true;
    } else if (arg === '--check-access') {
      checkAccess = true;
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[++i];
    } else if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = argv[++i] ?? repoRoot;
    } else if (arg === '--owners-filename' && argv[i + 1]) {
      ownersFilename = argv[++i] ?? ownersFilename;
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i];
    } else if (arg === '--org-token' && argv[i + 1]) {
      orgToken = argv[++i];
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      files.push(arg);
    }
  }

  return {
    files,
    all,
    checkAccess,
    ...(repo !== undefined ? { repo } : {}),
    repoRoot: path.resolve(repoRoot),
    ownersFilename,
    ...(token !== undefined ? { token } : {}),
    ...(orgToken !== undefined ? { orgToken } : {}),
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    help,
  };
}

export function parseGitHubRepoFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  // SSH: git@github.com:owner/repo.git
  const sshMatch = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch?.[1]) {
    return sshMatch[1];
  }
  return null;
}

function detectRepoFromGit(repoRoot: string): string | null {
  try {
    const url = execFileSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseGitHubRepoFromRemoteUrl(url);
  } catch {
    return null;
  }
}

function detectTokenFromGhCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const out = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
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
  overrides?: {
    store?: OwnersStore;
    client?: GitHubClient;
    env?: NodeJS.ProcessEnv;
  },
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
  const resolver = new OwnersResolver(store);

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

  const validation = resolver.validateOwnersFiles(targetFiles);
  const issues: OwnersIssue[] = [...validation.issues];

  if (options.checkAccess) {
    let client = overrides?.client;
    if (!client) {
      const repoSlug = options.repo ?? detectRepoFromGit(options.repoRoot);
      if (!repoSlug) {
        io.stderr(
          'Error: --check-access requires --repo <owner/repo> or a GitHub "origin" git remote.',
        );
        return 1;
      }

      const token = options.token ?? detectTokenFromGhCli(overrides?.env);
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

    const directEntries: OwnerEntry[] = [];
    for (const parsed of validation.files) {
      directEntries.push(...parsed.owners);
    }
    const accessIssues = await validateOwnersAccess(directEntries, client);
    issues.push(...accessIssues);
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
