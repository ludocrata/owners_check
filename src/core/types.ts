export type OwnerKind = 'user' | 'team' | 'bot';

export interface OwnerEntry {
  readonly kind: OwnerKind;
  readonly raw: string;
  readonly normalized: string;
  readonly login: string;
  readonly org?: string;
  readonly teamSlug?: string;
  readonly sourceFile: string;
  readonly line: number;
}

export interface IncludeDirective {
  readonly rawPath: string;
  readonly resolvedDir: string;
  readonly sourceFile: string;
  readonly line: number;
}

export type IssueCode =
  | 'INVALID_SYNTAX'
  | 'INVALID_OWNER'
  | 'INVALID_INCLUDE'
  | 'MISSING_INCLUDE'
  | 'CIRCULAR_INCLUDE'
  | 'ACCESS_DENIED'
  | 'MISSING_ORG_TOKEN';

export interface OwnersIssue {
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly code: IssueCode;
}

export interface ParsedOwnersFile {
  readonly dir: string;
  readonly filePath: string;
  readonly noParent: boolean;
  readonly includes: readonly IncludeDirective[];
  readonly owners: readonly OwnerEntry[];
  readonly issues: readonly OwnersIssue[];
}

export type VerificationMode = 'simple' | 'per-directory' | 'validate-only';
export type MergeGroupBehavior = 'noop' | 'enforce';

export interface FileOwnership {
  readonly filePath: string;
  readonly effectiveOwners: readonly OwnerEntry[];
  readonly nearestDirectOwners: readonly OwnerEntry[];
  readonly governingOwnersFiles: readonly string[];
  readonly nearestOwnersFile?: string;
}

export interface UnapprovedFile {
  readonly filePath: string;
  readonly requiredApprovals: number;
  readonly currentApprovals: number;
  readonly approvedBy: readonly string[];
  readonly eligibleOwners: readonly OwnerEntry[];
  readonly nearestOwnersFile?: string;
}

export interface UnapprovedScope {
  readonly ownersFile: string;
  readonly files: readonly string[];
  readonly requiredApprovals: number;
  readonly currentApprovals: number;
  readonly approvedBy: readonly string[];
  readonly eligibleOwners: readonly OwnerEntry[];
}

export interface EvaluationOptions {
  readonly mode: VerificationMode;
  readonly minApprovals: number;
  readonly authorCountsAsOwner: boolean;
  readonly requireOwnersForAllFiles: boolean;
}

export interface EvaluationResult {
  readonly approved: boolean;
  readonly mode: VerificationMode;
  readonly approvedFiles: readonly string[];
  readonly unapprovedFiles: readonly UnapprovedFile[];
  readonly unapprovedScopes: readonly UnapprovedScope[];
  readonly uncoveredFiles: readonly string[];
}
