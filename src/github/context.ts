import fs from 'node:fs';

export interface PullRequestPayload {
  readonly number: number;
  readonly user?: { readonly login?: string };
  readonly head?: { readonly sha?: string };
}

export interface MergeGroupPayload {
  readonly head_sha?: string;
  readonly head_ref?: string;
  readonly base_sha?: string;
  readonly base_ref?: string;
}

export interface GitHubEventPayload {
  readonly pull_request?: PullRequestPayload;
  readonly merge_group?: MergeGroupPayload;
  readonly repository?: { readonly default_branch?: string };
}

export interface ActionContext {
  readonly owner: string;
  readonly repo: string;
  readonly eventName: string;
  readonly ref: string;
  readonly sha: string;
  readonly apiUrl: string;
  readonly runUrl?: string;
  readonly payload: GitHubEventPayload;
}

export function parseRepositorySlug(slug: string): { owner: string; repo: string } {
  const parts = slug.trim().split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository slug "${slug}". Expected "owner/repo".`);
  }
  return { owner: parts[0], repo: parts[1] };
}

export function loadActionContext(env: NodeJS.ProcessEnv = process.env): ActionContext {
  if (!env.GITHUB_REPOSITORY) {
    throw new Error('GITHUB_REPOSITORY environment variable is not set.');
  }

  const { owner, repo } = parseRepositorySlug(env.GITHUB_REPOSITORY);
  const payload: GitHubEventPayload = env.GITHUB_EVENT_PATH
    ? (JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as GitHubEventPayload)
    : {};

  const serverUrl = (env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/+$/, '');
  const runUrl = env.GITHUB_RUN_ID
    ? `${serverUrl}/${owner}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined;

  return {
    owner,
    repo,
    eventName: env.GITHUB_EVENT_NAME ?? '',
    ref: env.GITHUB_REF ?? '',
    sha: env.GITHUB_SHA ?? '',
    apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
    ...(runUrl ? { runUrl } : {}),
    payload,
  };
}

const MERGE_QUEUE_PR_RE = /\/pr-(\d+)-/;

/**
 * Extracts a PR number from a merge queue ref (`refs/heads/gh-readonly-queue/<branch>/pr-<num>-<sha>`).
 */
export function extractPrNumberFromMergeGroupRef(ref: string): number | null {
  const match = MERGE_QUEUE_PR_RE.exec(ref);
  const parsed = match?.[1] ? Number.parseInt(match[1], 10) : 0;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
