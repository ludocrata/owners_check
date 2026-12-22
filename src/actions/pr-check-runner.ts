import path from 'node:path';
import { evaluateApprovals } from '../core/evaluator.ts';
import { COMMENT_MARKER, formatFailureMarkdown, formatSuccessMarkdown } from '../core/format.ts';
import {
  dedupeIssues,
  OverlayOwnersStore,
  OwnersResolver,
  type OwnersStore,
} from '../core/resolver.ts';
import type {
  EvaluationResult,
  FileOwnership,
  MergeGroupBehavior,
  OwnerEntry,
  OwnersIssue,
  VerificationMode,
} from '../core/types.ts';
import { resolveTeamMemberships, validateOwnersAccess } from '../github/access.ts';
import type { GitHubClient } from '../github/client.ts';
import { type ActionContext, extractPrNumberFromMergeGroupRef } from '../github/context.ts';
import type { ActionLogger } from './logger.ts';

export type { ActionLogger } from './logger.ts';

export interface PrCheckConfig {
  readonly mode: VerificationMode;
  readonly minApprovals: number;
  readonly authorCountsAsOwner: boolean;
  readonly requireOwnersForAllFiles: boolean;
  readonly validateOwnersOnChange: boolean;
  readonly commentOnFailure: boolean;
  readonly mergeGroupBehavior: MergeGroupBehavior;
  readonly ownersFilename: string;
}

export interface SinglePrOutcome {
  readonly prNumber: number;
  readonly passed: boolean;
  readonly evaluation: EvaluationResult;
  readonly issues: readonly OwnersIssue[];
}

export interface PrCheckRunResult {
  readonly passed: boolean;
  readonly skippedReason?: string;
  readonly outcomes: readonly SinglePrOutcome[];
}

async function resolvePrHeadStore(
  defaultBranchStore: OwnersStore,
  explicitPrHeadStore: OwnersStore | undefined,
  modifiedOwnersPaths: readonly string[],
  prHeadSha: string | undefined,
  client: GitHubClient,
): Promise<OwnersStore> {
  if (explicitPrHeadStore) {
    return explicitPrHeadStore;
  }
  if (!prHeadSha || modifiedOwnersPaths.length === 0) {
    return defaultBranchStore;
  }

  // Fallback when no separate PR-head checkout was provided: overlay only the modified OWNERS files.
  const overrides = new Map<string, string | null>();
  await Promise.all(
    modifiedOwnersPaths.map(async (filePath) => {
      overrides.set(filePath, await client.getFileContentAtRef(filePath, prHeadSha));
    }),
  );
  return new OverlayOwnersStore(defaultBranchStore, overrides);
}

interface PrTarget {
  readonly prNumber: number;
  readonly author?: string;
  readonly headSha?: string;
}

async function evaluateSinglePr(
  target: PrTarget,
  defaultBranchStore: OwnersStore,
  explicitPrHeadStore: OwnersStore | undefined,
  client: GitHubClient,
  config: PrCheckConfig,
  logger: ActionLogger,
): Promise<SinglePrOutcome> {
  const defaultResolver = new OwnersResolver(defaultBranchStore);
  const [changedFiles, approvers] = await Promise.all([
    client.listPullRequestFiles(target.prNumber),
    client.listPullRequestApprovers(target.prNumber),
  ]);

  let prAuthor = target.author;
  let prHeadSha = target.headSha;
  if (prAuthor === undefined || prHeadSha === undefined) {
    const info = await client.getPullRequestInfo(target.prNumber);
    prAuthor = prAuthor ?? info.author;
    prHeadSha = prHeadSha ?? info.headSha;
  }

  const issues: OwnersIssue[] = [];
  const fileOwnerships: FileOwnership[] = [];
  const referencedOwners = new Map<string, OwnerEntry>();

  for (const file of changedFiles) {
    const { ownership, issues: fileIssues } = defaultResolver.resolveFileOwnership(file);
    fileOwnerships.push(ownership);
    issues.push(...fileIssues);
    for (const owner of ownership.effectiveOwners) {
      if (!referencedOwners.has(owner.normalized)) {
        referencedOwners.set(owner.normalized, owner);
      }
    }
  }

  // Validate PR-modified OWNERS files against the PR head while enforcing approvals from default branch.
  if (config.validateOwnersOnChange) {
    const modifiedPaths = changedFiles.filter(
      (f) => path.posix.basename(f) === config.ownersFilename,
    );
    if (modifiedPaths.length > 0) {
      const prHeadStore = await resolvePrHeadStore(
        defaultBranchStore,
        explicitPrHeadStore,
        modifiedPaths,
        prHeadSha,
        client,
      );
      const existingModified = modifiedPaths.filter((f) => prHeadStore.exists(f));
      if (existingModified.length > 0) {
        const validation = new OwnersResolver(prHeadStore).validateOwnersFiles(existingModified);
        issues.push(...validation.issues);
        const directEntries = validation.files.flatMap((f) => f.owners);
        issues.push(...(await validateOwnersAccess(directEntries, client)));
      }
    }
  }

  let teamMembers = new Map<string, Set<string>>();
  if (config.mode !== 'validate-only') {
    const teamResolution = await resolveTeamMemberships([...referencedOwners.values()], client);
    teamMembers = teamResolution.teamMembers;
    issues.push(...teamResolution.issues);
  }

  const evaluation = evaluateApprovals(
    fileOwnerships,
    { approvers, teamMembers, ...(prAuthor !== undefined ? { prAuthor } : {}) },
    {
      mode: config.mode,
      minApprovals: config.minApprovals,
      authorCountsAsOwner: config.authorCountsAsOwner,
      requireOwnersForAllFiles: config.requireOwnersForAllFiles,
    },
  );

  const uniqueIssues = dedupeIssues(issues);
  const passed = evaluation.approved && uniqueIssues.length === 0;

  for (const issue of uniqueIssues) {
    logger.error(`[${issue.code}] ${issue.message}`, { file: issue.file, startLine: issue.line });
  }
  for (const uncovered of evaluation.uncoveredFiles) {
    logger.error(`File "${uncovered}" has no governing ${config.ownersFilename} file.`, {
      file: uncovered,
    });
  }
  for (const unapproved of evaluation.unapprovedFiles) {
    const ownerList = unapproved.eligibleOwners.map((o) => o.raw).join(', ');
    logger.error(
      `File "${unapproved.filePath}" needs ${unapproved.requiredApprovals} owner approval(s) (has ${unapproved.currentApprovals}). Eligible owners: ${ownerList}`,
      { file: unapproved.filePath },
    );
  }

  const markdown = passed
    ? formatSuccessMarkdown(config.mode, changedFiles.length)
    : formatFailureMarkdown(evaluation, uniqueIssues);
  await logger.writeSummary(markdown);

  if (config.commentOnFailure) {
    const { warning } = await client.upsertPrComment(
      target.prNumber,
      COMMENT_MARKER,
      markdown,
      passed,
    );
    if (warning) {
      logger.warning(warning);
    }
  }

  return { prNumber: target.prNumber, passed, evaluation, issues: uniqueIssues };
}

async function resolveMergeGroupPrs(
  context: ActionContext,
  client: GitHubClient,
): Promise<number[]> {
  const refToInspect = context.payload.merge_group?.head_ref ?? context.ref;
  const fromRef = extractPrNumberFromMergeGroupRef(refToInspect);
  if (fromRef !== null) {
    return [fromRef];
  }
  const headSha = context.payload.merge_group?.head_sha ?? context.sha;
  return headSha ? client.listPrNumbersForCommit(headSha) : [];
}

export async function runPrCheck(
  context: ActionContext,
  defaultBranchStore: OwnersStore,
  prHeadStore: OwnersStore | undefined,
  client: GitHubClient,
  config: PrCheckConfig,
  logger: ActionLogger,
): Promise<PrCheckRunResult> {
  if (context.eventName === 'merge_group') {
    if (config.mergeGroupBehavior === 'noop') {
      logger.info('Skipping OWNERS check on "merge_group" (merge-group-behavior is "noop").');
      logger.setOutput('approved', 'true');
      logger.setOutput('missing-approvals', '[]');
      return { passed: true, skippedReason: 'merge_group_noop', outcomes: [] };
    }

    const prNumbers = await resolveMergeGroupPrs(context, client);
    if (prNumbers.length === 0) {
      logger.setOutput('approved', 'false');
      logger.setOutput('missing-approvals', '[]');
      logger.setFailed('Could not resolve associated pull request(s) for merge_group event.');
      return { passed: false, outcomes: [] };
    }

    const outcomes: SinglePrOutcome[] = [];
    for (const prNumber of prNumbers) {
      outcomes.push(
        await evaluateSinglePr(
          { prNumber },
          defaultBranchStore,
          prHeadStore,
          client,
          config,
          logger,
        ),
      );
    }

    const allPassed = outcomes.every((o) => o.passed);
    logger.setOutput('approved', String(allPassed));
    logger.setOutput(
      'missing-approvals',
      JSON.stringify(outcomes.flatMap((o) => o.evaluation.unapprovedFiles)),
    );
    if (!allPassed) {
      const failed = outcomes
        .filter((o) => !o.passed)
        .map((o) => `#${o.prNumber}`)
        .join(', ');
      logger.setFailed(`OWNERS check failed for merge_group PR(s): ${failed}`);
    }
    return { passed: allPassed, outcomes };
  }

  const pr = context.payload.pull_request;
  if (!pr) {
    logger.setOutput('approved', 'false');
    logger.setOutput('missing-approvals', '[]');
    logger.setFailed(
      `Unsupported event "${context.eventName}". Expected "pull_request", "pull_request_review", or "merge_group".`,
    );
    return { passed: false, outcomes: [] };
  }

  const outcome = await evaluateSinglePr(
    {
      prNumber: pr.number,
      ...(pr.user?.login ? { author: pr.user.login } : {}),
      ...(pr.head?.sha ? { headSha: pr.head.sha } : {}),
    },
    defaultBranchStore,
    prHeadStore,
    client,
    config,
    logger,
  );

  logger.setOutput('approved', String(outcome.passed));
  logger.setOutput('missing-approvals', JSON.stringify(outcome.evaluation.unapprovedFiles));

  if (outcome.passed) {
    logger.info(`OWNERS check passed for PR #${pr.number}.`);
  } else {
    logger.setFailed(
      `OWNERS check failed for PR #${pr.number}: ${outcome.evaluation.unapprovedFiles.length} unapproved file(s), ${outcome.evaluation.uncoveredFiles.length} uncovered file(s), ${outcome.issues.length} OWNERS error(s).`,
    );
  }

  return { passed: outcome.passed, outcomes: [outcome] };
}
