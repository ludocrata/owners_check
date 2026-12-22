import fs from 'node:fs';

export interface PullRequestPayload {
  readonly number: number;
  readonly user?: {
    readonly login?: string;
  };
  readonly head?: {
    readonly sha?: string;
  };
}

export interface MergeGroupPayload {
  readonly head_sha?: string;
  readonly head_ref?: string;
  readonly base_sha?: string;
  readonly base_ref?: string;
}

export interface RepositoryPayload {
  readonly default_branch?: string;
}

export interface GitHubEventPayload {
  readonly pull_request?: PullRequestPayload;
  readonly merge_group?: MergeGroupPayload;
  readonly repository?: RepositoryPayload;
}

export interface ActionContext {
  readonly owner: string;
  readonly repo: string;
  readonly eventName: string;
  readonly ref: string;
  readonly sha: string;
  readonly apiUrl: string;
  readonly payload: GitHubEventPayload;
}

export function parseRepositorySlug(slug: string): { owner: string; repo: string } {
  const trimmed = slug.trim();
  const slashIndex = trimmed.indexOf('/');
  if (
    slashIndex <= 0 ||
    slashIndex === trimmed.length - 1 ||
    trimmed.includes('/', slashIndex + 1)
  ) {
    throw new Error(`Invalid repository slug "${slug}". Expected "owner/repo".`);
  }
  return {
    owner: trimmed.slice(0, slashIndex),
    repo: trimmed.slice(slashIndex + 1),
  };
}

export function loadActionContext(env: NodeJS.ProcessEnv = process.env): ActionContext {
  const repository = env.GITHUB_REPOSITORY;
  if (!repository) {
    throw new Error('GITHUB_REPOSITORY environment variable is not set.');
  }

  const { owner, repo } = parseRepositorySlug(repository);
  const eventName = env.GITHUB_EVENT_NAME ?? '';
  const ref = env.GITHUB_REF ?? '';
  const sha = env.GITHUB_SHA ?? '';
  const apiUrl = env.GITHUB_API_URL ?? 'https://api.github.com';

  let payload: GitHubEventPayload = {};
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    const raw = fs.readFileSync(eventPath, 'utf8');
    if (raw.trim() !== '') {
      payload = JSON.parse(raw) as GitHubEventPayload;
    }
  }

  return {
    owner,
    repo,
    eventName,
    ref,
    sha,
    apiUrl,
    payload,
  };
}

const MERGE_QUEUE_PR_RE = /\/pr-(\d+)-/;

/**
 * Extracts a PR number from a GitHub Merge Queue ref such as
 * `refs/heads/gh-readonly-queue/main/pr-123-abcdef`.
 */
export function extractPrNumberFromMergeGroupRef(ref: string): number | null {
  const match = MERGE_QUEUE_PR_RE.exec(ref);
  if (!match?.[1]) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
