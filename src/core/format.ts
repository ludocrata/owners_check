import type { EvaluationResult, OwnerEntry, OwnersIssue } from './types.ts';

export const COMMENT_MARKER = '<!-- owners-check-report -->';

function formatOwnerList(owners: readonly OwnerEntry[]): string {
  return owners.map((o) => `\`${o.raw}\``).join(', ');
}

export function formatFailureMarkdown(
  evaluation: EvaluationResult,
  issues: readonly OwnersIssue[],
): string {
  const lines: string[] = [COMMENT_MARKER, '## OWNERS Check Failed', ''];

  if (issues.length > 0) {
    lines.push('### `OWNERS` Validation Errors', '');
    lines.push('| File | Line | Issue |');
    lines.push('| :--- | :--- | :--- |');
    for (const issue of issues) {
      lines.push(`| \`${issue.file}\` | ${issue.line} | ${issue.message} |`);
    }
    lines.push('');
  }

  if (evaluation.uncoveredFiles.length > 0) {
    lines.push('### Files Without `OWNERS` Coverage', '');
    for (const file of evaluation.uncoveredFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }

  if (evaluation.mode === 'per-directory' && evaluation.unapprovedScopes.length > 0) {
    lines.push('### Missing Owner Approvals (per-directory mode)', '');
    lines.push('| `OWNERS` Scope | Files | Approvals | Eligible Owners |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const scope of evaluation.unapprovedScopes) {
      const fileList = scope.files.map((f) => `\`${f}\``).join('<br>');
      lines.push(
        `| \`${scope.ownersFile}\` | ${fileList} | ${scope.currentApprovals}/${scope.requiredApprovals} | ${formatOwnerList(scope.eligibleOwners)} |`,
      );
    }
    lines.push('');
  } else if (evaluation.unapprovedFiles.length > 0) {
    lines.push('### Missing Owner Approvals', '');
    lines.push('| File | Approvals | Eligible Owners |');
    lines.push('| :--- | :--- | :--- |');
    for (const file of evaluation.unapprovedFiles) {
      lines.push(
        `| \`${file.filePath}\` | ${file.currentApprovals}/${file.requiredApprovals} | ${formatOwnerList(file.eligibleOwners)} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '_This comment will update automatically once all required owners approve and any `OWNERS` errors are resolved._',
  );

  return lines.join('\n');
}

export function formatSuccessMarkdown(mode: string, checkedFileCount: number): string {
  return [
    COMMENT_MARKER,
    '## OWNERS Check Passed',
    '',
    `All ${checkedFileCount} changed file(s) satisfy ownership requirements (mode: \`${mode}\`).`,
  ].join('\n');
}
