import type { OwnerEntry, OwnersIssue } from '../core/types.ts';
import type { AccessCheckResult, GitHubClient } from './client.ts';

/**
 * Validates GitHub repository access for all provided owner entries,
 * deduplicating API calls per unique normalized owner while reporting every
 * occurrence with its exact file and line number.
 */
export async function validateOwnersAccess(
  owners: readonly OwnerEntry[],
  client: GitHubClient,
): Promise<OwnersIssue[]> {
  const resultsByKey = new Map<string, AccessCheckResult>();
  const issues: OwnersIssue[] = [];

  for (const owner of owners) {
    let result = resultsByKey.get(owner.normalized);
    if (!result) {
      if (owner.kind === 'user') {
        result = await client.checkUserRepoAccess(owner.login);
      } else if (owner.kind === 'bot') {
        result = await client.checkBotAccess(owner.login);
      } else {
        const org = owner.org ?? '';
        const teamSlug = owner.teamSlug ?? '';
        result = await client.checkTeamRepoAccess(org, teamSlug);
      }
      resultsByKey.set(owner.normalized, result);
    }

    if (!result.ok) {
      issues.push({
        file: owner.sourceFile,
        line: owner.line,
        code: result.missingOrgToken ? 'MISSING_ORG_TOKEN' : 'ACCESS_DENIED',
        message: result.reason ?? `Owner "${owner.raw}" does not have valid repository access.`,
      });
    }
  }

  return issues;
}

/**
 * Resolves membership for all team entries needed to evaluate PR approvals.
 * Reports `MISSING_ORG_TOKEN` issues if team entries are present without an org token.
 */
export async function resolveTeamMemberships(
  owners: readonly OwnerEntry[],
  client: GitHubClient,
): Promise<{ teamMembers: Map<string, Set<string>>; issues: OwnersIssue[] }> {
  const teamMembers = new Map<string, Set<string>>();
  const issues: OwnersIssue[] = [];
  const seenTeams = new Set<string>();

  for (const owner of owners) {
    if (owner.kind !== 'team' || !owner.org || !owner.teamSlug) {
      continue;
    }
    if (seenTeams.has(owner.login)) {
      continue;
    }
    seenTeams.add(owner.login);

    if (!client.hasOrgToken) {
      issues.push({
        file: owner.sourceFile,
        line: owner.line,
        code: 'MISSING_ORG_TOKEN',
        message: `Team "${owner.raw}" requires "org-token" with Organization Members (read) permission to resolve team membership.`,
      });
      continue;
    }

    try {
      const members = await client.listTeamMembers(owner.org, owner.teamSlug);
      if (members) {
        teamMembers.set(owner.login, members);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      issues.push({
        file: owner.sourceFile,
        line: owner.line,
        code: 'ACCESS_DENIED',
        message: `Failed to list members of team "${owner.raw}": ${msg}`,
      });
    }
  }

  return { teamMembers, issues };
}
