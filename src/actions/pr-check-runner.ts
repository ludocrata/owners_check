import path from 'node:path';
import { evaluateApprovals } from '../core/evaluator.ts';
import { COMMENT_MARKER, formatFailureMarkdown, formatSuccessMarkdown } from '../core/format.ts';
import { OverlayOwnersStore, OwnersResolver, type OwnersStore } from '../core/resolver.ts';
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

export interface ActionLogger {
  info(message: string): void;
  warning(message: string): void;
  error(message: string, properties?: { file?: string; startLine?: number }): void;
  setOutput(name: string, value: string): void;
  setFailed(message: string): void;
  writeSummary(markdown: string): Promise<void>;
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

function dedupeIssues(issues: readonly OwnersIssue[]): OwnersIssue[] {
  const seen = new Set<string>();
  const result: OwnersIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.file}:${issue.line}:${issue.code}:${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(issue);
    }
  }
  return result;
}

async function buildPrHeadStore(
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

  // Fetch only the OWNERS files modified in this PR and overlay them onto the
  // default-branch checkout so includes resolve cleanly without extra checkouts.
  const overrides = new Map<string, string | null>();
  await Promise.all(
    modifiedOwnersPaths.map(async (filePath) => {
      const content = await client.getFileContentAtRef(filePath, prHeadSha);
      overrides.set(filePath, content);
    }),
  );
  return new OverlayOwnersStore(defaultBranchStore, overrides);
}

async function evaluateSinglePr(
  prNumber: number,
  knownAuthor: string | undefined,
  knownHeadSha: string | undefined,
  defaultBranchStore: OwnersStore,
  explicitPrHeadStore: OwnersStore | undefined,
  client: GitHubClient,
  config: PrCheckConfig,
  logger: ActionLogger,
): Promise<SinglePrOutcome> {
  const defaultResolver = new OwnersResolver(defaultBranchStore);
  const changedFiles = await client.listPullRequestFiles(prNumber);
  const approvers = await client.listPullRequestApprovers(prNumber);

  let prAuthor = knownAuthor;
  let prHeadSha = knownHeadSha;
  if (prAuthor === undefined || prHeadSha === undefined) {
    const info = await client.getPullRequestInfo(prNumber);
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

  // Validate newly created or modified OWNERS files against the PR head while
  // keeping approval enforcement anchored to the default-branch checkout.
  if (config.validateOwnersOnChange) {
    const modifiedOwnersPaths = changedFiles.filter(
      (f) => path.posix.basename(f) === config.ownersFilename,
    );
    if (modifiedOwnersPaths.length > 0) {
      const prHeadStore = await buildPrHeadStore(
        defaultBranchStore,
        explicitPrHeadStore,
        modifiedOwnersPaths,
        prHeadSha,
        client,
      );
      const existingModified = modifiedOwnersPaths.filter((f) => prHeadStore.exists(f));
      if (existingModified.length > 0) {
        const prHeadResolver = new OwnersResolver(prHeadStore);
        const validation = prHeadResolver.validateOwnersFiles(existingModified);
        issues.push(...validation.issues);

        const directEntries: OwnerEntry[] = [];
        for (const parsed of validation.files) {
          directEntries.push(...parsed.owners);
        }
        const accessIssues = await validateOwnersAccess(directEntries, client);
        issues.push(...accessIssues);
      }
    }
  }

  // Resolve team memberships needed to evaluate approvals
  let teamMembers = new Map<string, Set<string>>();
  if (config.mode !== 'validate-only') {
    const teamResolution = await resolveTeamMemberships([...referencedOwners.values()], client);
    teamMembers = teamResolution.teamMembers;
    issues.push(...teamResolution.issues);
  }

  const evaluation = evaluateApprovals(
    fileOwnerships,
    {
      approvers,
      teamMembers,
      ...(prAuthor !== undefined ? { prAuthor } : {}),
    },
    {
      mode: config.mode,
      minApprovals: config.minApprovals,
      authorCountsAsOwner: config.authorCountsAsOwner,
      requireOwnersForAllFiles: config.requireOwnersForAllFiles,
    },
  );

  const uniqueIssues = dedupeIssues(issues);
  const passed = evaluation.approved && uniqueIssues.length === 0;

  // Emit workflow log error annotations
  for (const issue of uniqueIssues) {
    logger.error(`[${issue.code}] ${issue.message}`, {
      file: issue.file,
      startLine: issue.line,
    });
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
    const commentResult = await client.upsertPrComment(prNumber, COMMENT_MARKER, markdown, passed);
    if (commentResult.warning) {
      logger.warning(commentResult.warning);
    }
  }

  return {
    prNumber,
    passed,
    evaluation,
    issues: uniqueIssues,
  };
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
      logger.info(
        'Event is "merge_group" and merge-group-behavior is "noop". Skipping OWNERS check and succeeding.',
      );
      logger.setOutput('approved', 'true');
      logger.setOutput('missing-approvals', '[]');
      return { passed: true, skippedReason: 'merge_group_noop', outcomes: [] };
    }

    const prNumbers = new Set<number>();
    const refToInspect = context.payload.merge_group?.head_ref ?? context.ref;
    const fromRef = extractPrNumberFromMergeGroupRef(refToInspect);
    if (fromRef !== null) {
      prNumbers.add(fromRef);
    }

    const headSha = context.payload.merge_group?.head_sha ?? context.sha;
    if (prNumbers.size === 0 && headSha) {
      const associated = await client.listPrNumbersForCommit(headSha);
      for (const num of associated) {
        prNumbers.add(num);
      }
    }

    if (prNumbers.size === 0) {
      logger.warning(
        `Unable to determine pull request number(s) from merge_group ref "${refToInspect}" or sha "${headSha}".`,
      );
      logger.setOutput('approved', 'false');
      logger.setOutput('missing-approvals', '[]');
      logger.setFailed('Could not resolve associated pull request(s) for merge_group event.');
      return { passed: false, outcomes: [] };
    }

    const outcomes: SinglePrOutcome[] = [];
    for (const prNum of prNumbers) {
      outcomes.push(
        await evaluateSinglePr(
          prNum,
          undefined,
          undefined,
          defaultBranchStore,
          prHeadStore,
          client,
          config,
          logger,
        ),
      );
    }

    const allPassed = outcomes.every((o) => o.passed);
    const missing = outcomes.flatMap((o) => o.evaluation.unapprovedFiles);
    logger.setOutput('approved', String(allPassed));
    logger.setOutput('missing-approvals', JSON.stringify(missing));

    if (!allPassed) {
      logger.setFailed(
        `OWNERS check failed for merge_group PR(s): ${outcomes
          .filter((o) => !o.passed)
          .map((o) => `#${o.prNumber}`)
          .join(', ')}`,
      );
    }
    return { passed: allPassed, outcomes };
  }

  const pr = context.payload.pull_request;
  if (!pr) {
    const message = `Unsupported event "${context.eventName}". Expected "pull_request", "pull_request_review", or "merge_group".`;
    logger.setOutput('approved', 'false');
    logger.setOutput('missing-approvals', '[]');
    logger.setFailed(message);
    return { passed: false, outcomes: [] };
  }

  const outcome = await evaluateSinglePr(
    pr.number,
    pr.user?.login,
    pr.head?.sha,
    defaultBranchStore,
    prHeadStore,
    client,
    config,
    logger,
  );

  logger.setOutput('approved', String(outcome.passed));
  logger.setOutput('missing-approvals', JSON.stringify(outcome.evaluation.unapprovedFiles));

  if (!outcome.passed) {
    logger.setFailed(
      `OWNERS check failed for PR #${pr.number}: ${outcome.evaluation.unapprovedFiles.length} unapproved file(s), ${outcome.evaluation.uncoveredFiles.length} uncovered file(s), ${outcome.issues.length} OWNERS error(s).`,
    );
  } else {
    logger.info(`OWNERS check passed for PR #${pr.number}.`);
  }

  return { passed: outcome.passed, outcomes: [outcome] };
}
