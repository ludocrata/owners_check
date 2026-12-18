import path from 'node:path';
import { Octokit } from '@octokit/rest';
import { MemoryOwnersStore, type OwnersStore } from '../core/resolver.ts';

export interface AccessCheckResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly missingOrgToken?: boolean;
}

export interface GitHubClient {
  readonly hasOrgToken: boolean;
  getDefaultBranch(): Promise<string>;
  loadOwnersStoreFromRef(ref: string, ownersFilename: string): Promise<OwnersStore>;
  listPullRequestFiles(prNumber: number): Promise<string[]>;
  listPullRequestApprovers(prNumber: number): Promise<Set<string>>;
  getPullRequestAuthor(prNumber: number): Promise<string | undefined>;
  listPrNumbersForCommit(sha: string): Promise<number[]>;
  upsertPrComment(
    prNumber: number,
    marker: string,
    body: string,
    onlyIfExisting?: boolean,
  ): Promise<{ updated: boolean; warning?: string }>;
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

function getHttpStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Computes the set of logins whose latest decisive PR review is `APPROVED`.
 * `COMMENTED` reviews after an approval do not revoke approval; `DISMISSED` or
 * `CHANGES_REQUESTED` after an approval do revoke it.
 */
export function computeActiveApprovers(
  reviews: ReadonlyArray<{
    readonly user?: { readonly login?: string } | null;
    readonly state?: string;
  }>,
): Set<string> {
  const latestStateByUser = new Map<string, string>();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    const state = review.state?.toUpperCase();
    if (!login || !state) {
      continue;
    }
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED') {
      latestStateByUser.set(login, state);
    }
  }

  const approvers = new Set<string>();
  for (const [login, state] of latestStateByUser) {
    if (state === 'APPROVED') {
      approvers.add(login);
    }
  }
  return approvers;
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
    this.octokit = new Octokit({
      auth: options.token,
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    });
    const trimmedOrgToken = options.orgToken?.trim() ?? '';
    this.hasOrgToken = trimmedOrgToken.length > 0;
    this.orgOctokit = this.hasOrgToken
      ? new Octokit({
          auth: trimmedOrgToken,
          ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        })
      : null;
  }

  async getDefaultBranch(): Promise<string> {
    const { data } = await this.octokit.repos.get({
      owner: this.owner,
      repo: this.repo,
    });
    return data.default_branch;
  }

  async loadOwnersStoreFromRef(ref: string, ownersFilename: string): Promise<OwnersStore> {
    let treeData: {
      tree: Array<{ path?: string; type?: string; sha?: string }>;
      truncated?: boolean;
    };
    try {
      const response = await this.octokit.git.getTree({
        owner: this.owner,
        repo: this.repo,
        tree_sha: ref,
        recursive: 'true',
      });
      treeData = response.data;
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 404 || status === 409) {
        return new MemoryOwnersStore({}, ownersFilename);
      }
      throw error;
    }

    const ownerEntries = treeData.tree.filter((entry) => {
      if (entry.type !== 'blob' || !entry.path || !entry.sha) {
        return false;
      }
      if (entry.path.split('/').includes('node_modules')) {
        return false;
      }
      return path.posix.basename(entry.path) === ownersFilename;
    });

    const files: Record<string, string> = {};
    const batchSize = 10;
    for (let i = 0; i < ownerEntries.length; i += batchSize) {
      const batch = ownerEntries.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (entry) => {
          if (!entry.path || !entry.sha) {
            return;
          }
          const blob = await this.octokit.git.getBlob({
            owner: this.owner,
            repo: this.repo,
            file_sha: entry.sha,
          });
          const encoding = blob.data.encoding === 'base64' ? 'base64' : 'utf8';
          files[entry.path] = Buffer.from(blob.data.content, encoding).toString('utf8');
        }),
      );
    }

    return new MemoryOwnersStore(files, ownersFilename);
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

  async getPullRequestAuthor(prNumber: number): Promise<string | undefined> {
    const { data } = await this.octokit.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });
    return data.user?.login;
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
          warning: `Unable to post/update PR comment (HTTP ${status}). This is expected for pull requests from public forks or workflows without "pull-requests: write".`,
        };
      }
      throw error;
    }
  }

  async checkUserRepoAccess(username: string): Promise<AccessCheckResult> {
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
        reason: `User "@${username}" has "${permission}" permission on ${this.owner}/${this.repo} (requires write, maintain, or admin access).`,
      };
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 404) {
        return {
          ok: false,
          reason: `User "@${username}" was not found or does not have access to ${this.owner}/${this.repo}.`,
        };
      }
      if (status === 403) {
        return {
          ok: false,
          reason: `Token lacks permission to inspect collaborator access for "@${username}" on ${this.owner}/${this.repo} (HTTP 403).`,
        };
      }
      return {
        ok: false,
        reason: `Failed to verify access for "@${username}": ${getErrorMessage(error)}`,
      };
    }
  }

  async checkBotAccess(botLogin: string): Promise<AccessCheckResult> {
    try {
      const { data } = await this.octokit.users.getByUsername({
        username: botLogin,
      });
      if (data.type !== 'Bot') {
        return {
          ok: false,
          reason: `Account "${botLogin}" is of type "${data.type}", expected "Bot".`,
        };
      }
      return { ok: true };
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 404) {
        return {
          ok: false,
          reason: `Bot account "${botLogin}" does not exist on GitHub.`,
        };
      }
      return {
        ok: false,
        reason: `Failed to verify bot "${botLogin}": ${getErrorMessage(error)}`,
      };
    }
  }

  async checkTeamRepoAccess(org: string, teamSlug: string): Promise<AccessCheckResult> {
    if (!this.orgOctokit) {
      return {
        ok: false,
        missingOrgToken: true,
        reason: `Cannot verify team "@${org}/${teamSlug}" with default GITHUB_TOKEN. Provide "org-token" with Organization Members (read) and Repository Administration (read) permissions.`,
      };
    }

    try {
      const response = await this.orgOctokit.teams.checkPermissionsForRepoInOrg({
        org,
        team_slug: teamSlug,
        owner: this.owner,
        repo: this.repo,
        headers: {
          accept: 'application/vnd.github.v3.repository+json',
        },
      });

      const perms = (
        response.data as { permissions?: { push?: boolean; admin?: boolean; maintain?: boolean } }
      )?.permissions;
      if (perms && !perms.push && !perms.admin && !perms.maintain) {
        return {
          ok: false,
          reason: `Team "@${org}/${teamSlug}" does not have write/maintain/admin access to ${this.owner}/${this.repo}.`,
        };
      }
      return { ok: true };
    } catch (error) {
      const status = getHttpStatus(error);
      if (status === 404) {
        return {
          ok: false,
          reason: `Team "@${org}/${teamSlug}" does not exist or has no access to ${this.owner}/${this.repo}.`,
        };
      }
      if (status === 403) {
        return {
          ok: false,
          reason: `Provided org-token lacks permission to check team "@${org}/${teamSlug}" on ${this.owner}/${this.repo} (HTTP 403).`,
        };
      }
      return {
        ok: false,
        reason: `Failed to verify team "@${org}/${teamSlug}": ${getErrorMessage(error)}`,
      };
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
