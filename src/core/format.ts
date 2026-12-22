import type { EvaluationResult, OwnerEntry, OwnersIssue, UnapprovedFile } from './types.ts';

export const COMMENT_MARKER = '<!-- owners-check-report -->';

interface ApprovalRow {
  readonly files: string[];
  readonly ownerKeys: ReadonlySet<string>;
  readonly eligibleOwners: readonly OwnerEntry[];
  readonly currentApprovals: number;
  readonly requiredApprovals: number;
}

function formatOwnerList(owners: readonly OwnerEntry[]): string {
  return owners.map((o) => `\`${o.raw}\``).join(', ');
}

function formatFilesCell(files: readonly string[]): string {
  if (files.length === 1) {
    return `\`${files[0]}\``;
  }
  const items = files.map((f) => `\`${f}\``).join('<br>');
  return `<details><summary>${files.length} files</summary>${items}</details>`;
}

function isStrictSubset(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  if (sub.size >= sup.size) {
    return false;
  }
  for (const key of sub) {
    if (!sup.has(key)) {
      return false;
    }
  }
  return true;
}

/**
 * Collapses files sharing identical eligible owners into one row and drops
 * redundant superset rows (satisfying a stricter subset row satisfies its supersets).
 */
export function reduceSimpleUnapprovedFiles(
  unapprovedFiles: readonly UnapprovedFile[],
): ApprovalRow[] {
  const byOwnerSet = new Map<string, ApprovalRow>();

  for (const file of unapprovedFiles) {
    const ownerKeys = new Set(file.eligibleOwners.map((o) => o.normalized));
    const key = [...ownerKeys].sort().join('\0');
    const existing = byOwnerSet.get(key);
    if (existing) {
      existing.files.push(file.filePath);
    } else {
      byOwnerSet.set(key, {
        files: [file.filePath],
        ownerKeys,
        eligibleOwners: file.eligibleOwners,
        currentApprovals: file.currentApprovals,
        requiredApprovals: file.requiredApprovals,
      });
    }
  }

  const rows = [...byOwnerSet.values()];
  return rows.filter(
    (candidate) => !rows.some((other) => isStrictSubset(other.ownerKeys, candidate.ownerKeys)),
  );
}

export function formatFailureMarkdown(
  evaluation: EvaluationResult,
  issues: readonly OwnersIssue[],
): string {
  const lines: string[] = [COMMENT_MARKER];

  if (issues.length > 0) {
    lines.push('### `OWNERS` errors', '');
    lines.push('| File | Line | Issue |');
    lines.push('| :--- | :--- | :--- |');
    for (const issue of issues) {
      lines.push(`| \`${issue.file}\` | ${issue.line} | ${issue.message} |`);
    }
    lines.push('');
  }

  if (evaluation.uncoveredFiles.length > 0) {
    lines.push('### Uncovered files', '');
    for (const file of evaluation.uncoveredFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }

  if (evaluation.mode === 'per-directory' && evaluation.unapprovedScopes.length > 0) {
    const showApprovals = evaluation.unapprovedScopes.some((s) => s.requiredApprovals > 1);
    lines.push('### Missing approvals', '');
    if (showApprovals) {
      lines.push('| Scope | Approvals | Eligible Owners | Files |');
      lines.push('| :--- | :--- | :--- | :--- |');
    } else {
      lines.push('| Scope | Eligible Owners | Files |');
      lines.push('| :--- | :--- | :--- |');
    }
    for (const scope of evaluation.unapprovedScopes) {
      const owners = formatOwnerList(scope.eligibleOwners);
      const files = formatFilesCell(scope.files);
      lines.push(
        showApprovals
          ? `| \`${scope.ownersFile}\` | ${scope.currentApprovals}/${scope.requiredApprovals} | ${owners} | ${files} |`
          : `| \`${scope.ownersFile}\` | ${owners} | ${files} |`,
      );
    }
    lines.push('');
  } else if (evaluation.unapprovedFiles.length > 0) {
    const rows = reduceSimpleUnapprovedFiles(evaluation.unapprovedFiles);
    const showApprovals = rows.some((r) => r.requiredApprovals > 1);
    lines.push('### Missing approvals', '');
    if (showApprovals) {
      lines.push('| Eligible Owners | Approvals | Files |');
      lines.push('| :--- | :--- | :--- |');
    } else {
      lines.push('| Eligible Owners | Files |');
      lines.push('| :--- | :--- |');
    }
    for (const row of rows) {
      const owners = formatOwnerList(row.eligibleOwners);
      const files = formatFilesCell(row.files);
      lines.push(
        showApprovals
          ? `| ${owners} | ${row.currentApprovals}/${row.requiredApprovals} | ${files} |`
          : `| ${owners} | ${files} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

export function formatSuccessMarkdown(mode: string, checkedFileCount: number): string {
  return [
    COMMENT_MARKER,
    '## OWNERS Check Passed',
    '',
    `All ${checkedFileCount} changed file(s) satisfy ownership requirements (mode: \`${mode}\`).`,
  ].join('\n');
}
