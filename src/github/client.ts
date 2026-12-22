import { Octokit } from '@octokit/rest';

export interface AccessCheckResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly missingOrgToken?: boolean;
}

export interface CommitStatusInput {
  readonly sha: string;
  readonly context: string;
  readonly state: 'success' | 'failure';
  readonly description: string;
  readonly targetUrl?: string;
}

export interface GitHubClient {
  readonly hasOrgToken: boolean;
  getFileContentAtRef(filePath: string, ref: string): Promise<string | null>;
  listPullRequestFiles(prNumber: number): Promise<string[]>;
  listPullRequestApprovers(prNumber: number): Promise<Set<string>>;
  getPullRequestInfo(prNumber: number): Promise<{ author?: string; headSha?: string }>;
  listPrNumbersForCommit(sha: string): Promise<number[]>;
  upsertPrComment(
    prNumber: number,
    marker: string,
    body: string,
    onlyIfExisting?: boolean,
  ): Promise<{ updated: boolean; warning?: string }>;
  createCommitStatus(input: CommitStatusInput): Promise<{ ok: boolean; warning?: string }>;
  checkUserRepoAccess(username: string): Promise<AccessCheckResult>;
  checkBotAccess(botLogin: string): Promise<AccessCheckResult>;
  checkTeamRepoAccess(org: string, teamSlug: string): Promise<AccessCheckResult>;
  listTeamMembers(org: string, teamSlug: string): Promise<Set<string> | null>;
}

export interface OctokitClientOptions {
  readonly owner: string;
  readonly repo: string;
  readonly token: string;
  readonly orgToken?: string;
  readonly baseUrl?: string;
}

const VALID_WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
const DECISIVE_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

function getHttpStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    return typeof error.status === 'number' ? error.status : undefined;
  }
  return undefined;
}

function createOctokit(auth: string, baseUrl?: string): Octokit {
  return new Octokit({ auth, ...(baseUrl ? { baseUrl } : {}) });
}

function failFromHttpError(
  error: unknown,
  messages: { notFound: string; forbidden?: string; fallback: string },
): AccessCheckResult {
  const status = getHttpStatus(error);
  if (status === 404) {
    return { ok: false, reason: messages.notFound };
  }
  if (status === 403 && messages.forbidden) {
    return { ok: false, reason: messages.forbidden };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: `${messages.fallback}: ${detail}` };
}

/**
 * Computes logins whose latest decisive PR review is `APPROVED`.
 * `COMMENTED` reviews after approval do not revoke it; `DISMISSED` and `CHANGES_REQUESTED` do.
 */
export function computeActiveApprovers(
  reviews: ReadonlyArray<{
    readonly user?: { readonly login?: string } | null;
    readonly state?: string;
  }>,
): Set<string> {
  const latestState = new Map<string, string>();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    const state = review.state?.toUpperCase();
    if (login && state && DECISIVE_REVIEW_STATES.has(state)) {
      latestState.set(login, state);
    }
  }

  return new Set(
    [...latestState.entries()].filter(([, state]) => state === 'APPROVED').map(([login]) => login),
  );
}

export class OctokitGitHubClient implements GitHubClient {
  readonly hasOrgToken: boolean;
  private readonly owner: string;
  private readonly repo: string;
  private readonly octokit: Octokit;
  private readonly orgOctokit: Octokit | null;
  private readonly teamMembersCache = new Map<string, Set<string>>();

  constructor(options: OctokitClientOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.octokit = createOctokit(options.token, options.baseUrl);
    const trimmedOrgToken = options.orgToken?.trim() ?? '';
    this.hasOrgToken = trimmedOrgToken.length > 0;
    this.orgOctokit = this.hasOrgToken ? createOctokit(trimmedOrgToken, options.baseUrl) : null;
  }

  async getFileContentAtRef(filePath: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: filePath,
        ref,
      });
      if (Array.isArray(data) || data.type !== 'file' || typeof data.content !== 'string') {
        return null;
      }
      return Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString(
        'utf8',
      );
    } catch (error) {
      if (getHttpStatus(error) === 404) {
        return null;
      }
      throw error;
    }
  }

  async listPullRequestFiles(prNumber: number): Promise<string[]> {
    const files = await this.octokit.paginate(this.octokit.pulls.listFiles, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    });
    return files.map((f) => f.filename);
  }

  async listPullRequestApprovers(prNumber: number): Promise<Set<string>> {
    const reviews = await this.octokit.paginate(this.octokit.pulls.listReviews, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    });
    return computeActiveApprovers(reviews);
  }

  async getPullRequestInfo(prNumber: number): Promise<{ author?: string; headSha?: string }> {
    const { data } = await this.octokit.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });
    return {
      ...(data.user?.login ? { author: data.user.login } : {}),
      ...(data.head?.sha ? { headSha: data.head.sha } : {}),
    };
  }

  async listPrNumbersForCommit(sha: string): Promise<number[]> {
    const { data } = await this.octokit.repos.listPullRequestsAssociatedWithCommit({
      owner: this.owner,
      repo: this.repo,
      commit_sha: sha,
    });
    return data.map((pr) => pr.number);
  }

  async upsertPrComment(
    prNumber: number,
    marker: string,
    body: string,
    onlyIfExisting = false,
  ): Promise<{ updated: boolean; warning?: string }> {
    try {
      const comments = await this.octokit.paginate(this.octokit.issues.listComments, {
        owner: this.owner,
        repo: this.repo,
        issue_number: prNumber,
        per_page: 100,
      });

      const existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(marker));
      if (existing) {
        await this.octokit.issues.updateComment({
          owner: this.owner,
          repo: this.repo,
          comment_id: existing.id,
          body,
        });
        return { updated: true };
      }

      if (onlyIfExisting) {
        return { updated: false };
      }

      await this.octokit.issues.createComment({
        owner: this.owner,
        repo: this.repo,
        issue_number: prNumber,
        body,
      });
      return { updated: true };
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 403 || status === 404) {
        return {
          updated: false,
          warning: `Unable to post/update PR comment (HTTP ${status}). Expected on fork PRs or workflows without "pull-requests: write".`,
        };
      }
      throw error;
    }
  }

  async createCommitStatus(input: CommitStatusInput): Promise<{ ok: boolean; warning?: string }> {
    const description =
      input.description.length > 140 ? `${input.description.slice(0, 137)}...` : input.description;
    try {
      await this.octokit.repos.createCommitStatus({
        owner: this.owner,
        repo: this.repo,
        sha: input.sha,
        state: input.state,
        context: input.context,
        description,
        ...(input.targetUrl ? { target_url: input.targetUrl } : {}),
      });
      return { ok: true };
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 403 || status === 404) {
        return {
          ok: false,
          warning: `Unable to set commit status "${input.context}" (HTTP ${status}). Ensure "statuses: write" is granted (or expect fallback on fork PRs).`,
        };
      }
      throw error;
    }
  }

  async checkUserRepoAccess(username: string): Promise<AccessCheckResult> {
    const slug = `${this.owner}/${this.repo}`;
    try {
      const { data } = await this.octokit.repos.getCollaboratorPermissionLevel({
        owner: this.owner,
        repo: this.repo,
        username,
      });
      const permission = data.permission.toLowerCase();
      if (VALID_WRITE_PERMISSIONS.has(permission)) {
        return { ok: true };
      }
      return {
        ok: false,
        reason: `User "@${username}" has "${permission}" permission on ${slug} (requires write, maintain, or admin access).`,
      };
    } catch (error) {
      return failFromHttpError(error, {
        notFound: `User "@${username}" was not found or does not have access to ${slug}.`,
        forbidden: `Token lacks permission to inspect collaborator access for "@${username}" on ${slug} (HTTP 403).`,
        fallback: `Failed to verify access for "@${username}"`,
      });
    }
  }

  async checkBotAccess(botLogin: string): Promise<AccessCheckResult> {
    try {
      const { data } = await this.octokit.users.getByUsername({ username: botLogin });
      return data.type === 'Bot'
        ? { ok: true }
        : { ok: false, reason: `Account "${botLogin}" is of type "${data.type}", expected "Bot".` };
    } catch (error) {
      return failFromHttpError(error, {
        notFound: `Bot account "${botLogin}" does not exist on GitHub.`,
        fallback: `Failed to verify bot "${botLogin}"`,
      });
    }
  }

  async checkTeamRepoAccess(org: string, teamSlug: string): Promise<AccessCheckResult> {
    const teamRef = `@${org}/${teamSlug}`;
    const slug = `${this.owner}/${this.repo}`;
    if (!this.orgOctokit) {
      return {
        ok: false,
        missingOrgToken: true,
        reason: `Cannot verify team "${teamRef}" with default GITHUB_TOKEN. Provide "org-token" with Organization Members (read) and Repository Administration (read) permissions.`,
      };
    }

    try {
      const response = await this.orgOctokit.teams.checkPermissionsForRepoInOrg({
        org,
        team_slug: teamSlug,
        owner: this.owner,
        repo: this.repo,
        headers: { accept: 'application/vnd.github.v3.repository+json' },
      });

      const perms = (
        response.data as { permissions?: { push?: boolean; admin?: boolean; maintain?: boolean } }
      )?.permissions;
      if (perms && !perms.push && !perms.admin && !perms.maintain) {
        return {
          ok: false,
          reason: `Team "${teamRef}" does not have write/maintain/admin access to ${slug}.`,
        };
      }
      return { ok: true };
    } catch (error) {
      return failFromHttpError(error, {
        notFound: `Team "${teamRef}" does not exist or has no access to ${slug}.`,
        forbidden: `Provided org-token lacks permission to check team "${teamRef}" on ${slug} (HTTP 403).`,
        fallback: `Failed to verify team "${teamRef}"`,
      });
    }
  }

  async listTeamMembers(org: string, teamSlug: string): Promise<Set<string> | null> {
    if (!this.orgOctokit) {
      return null;
    }
    const cacheKey = `${org.toLowerCase()}/${teamSlug.toLowerCase()}`;
    const cached = this.teamMembersCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const members = await this.orgOctokit.paginate(this.orgOctokit.teams.listMembersInOrg, {
      org,
      team_slug: teamSlug,
      per_page: 100,
    });
    const logins = new Set(members.map((m) => m.login.toLowerCase()));
    this.teamMembersCache.set(cacheKey, logins);
    return logins;
  }
}
