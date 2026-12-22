import path from 'node:path';
import type { EvaluationResult, OwnerEntry, OwnersIssue, UnapprovedFile } from './types.ts';

export const COMMENT_MARKER = '<!-- owners-check-report -->';

interface ApprovalRow {
  readonly files: string[];
  readonly ownerKeys: ReadonlySet<string>;
  readonly eligibleOwners: readonly OwnerEntry[];
  readonly currentApprovals: number;
  readonly requiredApprovals: number;
}

// Keep owners in backticks so PR comments stay notification-free (no @mentions).
function formatOwnerList(owners: readonly OwnerEntry[]): string {
  return owners.map((o) => `\`${o.raw}\``).join(', ');
}

function commonFolder(files: readonly string[]): string | null {
  let prefix: string[] | null = null;
  for (const file of files) {
    const dir = path.posix.dirname(file);
    if (dir === '.' || dir === '') {
      return null;
    }
    const parts = dir.split('/');
    if (prefix === null) {
      prefix = parts;
    } else {
      let i = 0;
      while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) {
        i++;
      }
      prefix = prefix.slice(0, i);
      if (prefix.length === 0) {
        return null;
      }
    }
  }
  return prefix && prefix.length > 0 ? prefix.join('/') : null;
}

function formatFilesCell(files: readonly string[], otherRowFiles: readonly string[]): string {
  const folder = commonFolder(files);
  if (folder && !otherRowFiles.some((f) => f.startsWith(`${folder}/`))) {
    return `\`${folder}/\``;
  }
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
    lines.push('> [!CAUTION]', '> **`OWNERS` errors**', '');
    lines.push('| File | Line | Issue |');
    lines.push('| :--- | :--- | :--- |');
    for (const issue of issues) {
      lines.push(`| \`${issue.file}\` | ${issue.line} | ${issue.message} |`);
    }
    lines.push('');
  }

  if (evaluation.uncoveredFiles.length > 0) {
    lines.push('> [!WARNING]', '> **Uncovered files**', '');
    for (const file of evaluation.uncoveredFiles) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }

  if (evaluation.mode === 'per-directory' && evaluation.unapprovedScopes.length > 0) {
    const scopes = evaluation.unapprovedScopes;
    const showApprovals = scopes.some((s) => s.requiredApprovals > 1);
    lines.push('> [!WARNING]', '> **Missing approvals**', '');
    if (showApprovals) {
      lines.push('| Scope | Approvals | Eligible Owners | Path |');
      lines.push('| :--- | :--- | :--- | :--- |');
    } else {
      lines.push('| Scope | Eligible Owners | Path |');
      lines.push('| :--- | :--- | :--- |');
    }
    for (let i = 0; i < scopes.length; i++) {
      const scope = scopes[i];
      if (!scope) continue;
      const otherFiles = scopes.flatMap((s, idx) => (idx === i ? [] : s.files));
      const owners = formatOwnerList(scope.eligibleOwners);
      const files = formatFilesCell(scope.files, otherFiles);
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
    lines.push('> [!WARNING]', '> **Missing approvals**', '');
    if (showApprovals) {
      lines.push('| Eligible Owners | Approvals | Path |');
      lines.push('| :--- | :--- | :--- |');
    } else {
      lines.push('| Eligible Owners | Path |');
      lines.push('| :--- | :--- |');
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const otherFiles = rows.flatMap((r, idx) => (idx === i ? [] : r.files));
      const owners = formatOwnerList(row.eligibleOwners);
      const files = formatFilesCell(row.files, otherFiles);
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
    '> [!TIP]',
    `> **OWNERS check passed** — all ${checkedFileCount} changed file(s) satisfied (mode: \`${mode}\`).`,
  ].join('\n');
}
