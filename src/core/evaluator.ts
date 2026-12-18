import type {
  EvaluationOptions,
  EvaluationResult,
  FileOwnership,
  OwnerEntry,
  UnapprovedFile,
  UnapprovedScope,
} from './types.ts';

export interface ApprovalContext {
  readonly approvers: ReadonlySet<string>;
  readonly teamMembers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly prAuthor?: string;
}

function ownerMatchesLogin(
  owner: OwnerEntry,
  loginLower: string,
  teamMembers: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (owner.kind === 'user' || owner.kind === 'bot') {
    return owner.login === loginLower;
  }
  const members = teamMembers.get(owner.login);
  return members ? members.has(loginLower) : false;
}

function findQualifyingApprovers(
  owners: readonly OwnerEntry[],
  context: ApprovalContext,
  authorCountsAsOwner: boolean,
): string[] {
  const candidates = new Set<string>();
  for (const approver of context.approvers) {
    candidates.add(approver.toLowerCase());
  }
  if (authorCountsAsOwner && context.prAuthor) {
    candidates.add(context.prAuthor.toLowerCase());
  }

  const matched: string[] = [];
  for (const candidate of candidates) {
    if (owners.some((owner) => ownerMatchesLogin(owner, candidate, context.teamMembers))) {
      matched.push(candidate);
    }
  }
  return matched.sort();
}

export function evaluateApprovals(
  fileOwnerships: readonly FileOwnership[],
  context: ApprovalContext,
  options: EvaluationOptions,
): EvaluationResult {
  if (options.mode === 'validate-only') {
    return {
      approved: true,
      mode: options.mode,
      approvedFiles: fileOwnerships.map((f) => f.filePath),
      unapprovedFiles: [],
      unapprovedScopes: [],
      uncoveredFiles: [],
    };
  }

  const minApprovals = Math.max(1, options.minApprovals);
  const approvedFiles: string[] = [];
  const unapprovedFiles: UnapprovedFile[] = [];
  const unapprovedScopes: UnapprovedScope[] = [];
  const uncoveredFiles: string[] = [];

  if (options.mode === 'simple') {
    for (const file of fileOwnerships) {
      if (file.effectiveOwners.length === 0) {
        if (options.requireOwnersForAllFiles) {
          uncoveredFiles.push(file.filePath);
        } else {
          approvedFiles.push(file.filePath);
        }
        continue;
      }

      const qualifying = findQualifyingApprovers(
        file.effectiveOwners,
        context,
        options.authorCountsAsOwner,
      );

      if (qualifying.length >= minApprovals) {
        approvedFiles.push(file.filePath);
      } else {
        unapprovedFiles.push({
          filePath: file.filePath,
          requiredApprovals: minApprovals,
          currentApprovals: qualifying.length,
          approvedBy: qualifying,
          eligibleOwners: file.effectiveOwners,
          ...(file.nearestOwnersFile !== undefined
            ? { nearestOwnersFile: file.nearestOwnersFile }
            : {}),
        });
      }
    }

    return {
      approved: unapprovedFiles.length === 0 && uncoveredFiles.length === 0,
      mode: options.mode,
      approvedFiles,
      unapprovedFiles,
      unapprovedScopes,
      uncoveredFiles,
    };
  }

  // per-directory mode: group files by their nearest governing OWNERS file
  const scopes = new Map<
    string,
    { ownersFile: string; files: string[]; owners: readonly OwnerEntry[] }
  >();

  for (const file of fileOwnerships) {
    if (file.effectiveOwners.length === 0 || !file.nearestOwnersFile) {
      if (options.requireOwnersForAllFiles) {
        uncoveredFiles.push(file.filePath);
      } else {
        approvedFiles.push(file.filePath);
      }
      continue;
    }

    const scopeOwners =
      file.nearestDirectOwners.length > 0 ? file.nearestDirectOwners : file.effectiveOwners;
    const existing = scopes.get(file.nearestOwnersFile);
    if (existing) {
      existing.files.push(file.filePath);
    } else {
      scopes.set(file.nearestOwnersFile, {
        ownersFile: file.nearestOwnersFile,
        files: [file.filePath],
        owners: scopeOwners,
      });
    }
  }

  for (const scope of scopes.values()) {
    const qualifying = findQualifyingApprovers(scope.owners, context, options.authorCountsAsOwner);

    if (qualifying.length >= minApprovals) {
      approvedFiles.push(...scope.files);
    } else {
      unapprovedScopes.push({
        ownersFile: scope.ownersFile,
        files: scope.files,
        requiredApprovals: minApprovals,
        currentApprovals: qualifying.length,
        approvedBy: qualifying,
        eligibleOwners: scope.owners,
      });
      for (const filePath of scope.files) {
        unapprovedFiles.push({
          filePath,
          requiredApprovals: minApprovals,
          currentApprovals: qualifying.length,
          approvedBy: qualifying,
          eligibleOwners: scope.owners,
          nearestOwnersFile: scope.ownersFile,
        });
      }
    }
  }

  return {
    approved: unapprovedScopes.length === 0 && uncoveredFiles.length === 0,
    mode: options.mode,
    approvedFiles,
    unapprovedFiles,
    unapprovedScopes,
    uncoveredFiles,
  };
}
