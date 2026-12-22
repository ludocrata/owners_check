import { OwnersResolver, type OwnersStore } from '../core/resolver.ts';
import type { OwnersIssue } from '../core/types.ts';
import { validateOwnersAccess } from '../github/access.ts';
import type { GitHubClient } from '../github/client.ts';
import type { ActionLogger } from './logger.ts';

export interface ValidateAllConfig {
  readonly checkAccess: boolean;
  readonly ownersFilename: string;
}

export interface ValidateAllResult {
  readonly valid: boolean;
  readonly filesChecked: number;
  readonly issues: readonly OwnersIssue[];
}

export async function runValidateAll(
  store: OwnersStore,
  client: GitHubClient | null,
  config: ValidateAllConfig,
  logger: ActionLogger,
): Promise<ValidateAllResult> {
  const validation = new OwnersResolver(store).validateAll();
  const issues: OwnersIssue[] = [...validation.issues];

  if (config.checkAccess && client) {
    const directEntries = validation.files.flatMap((file) => file.owners);
    issues.push(...(await validateOwnersAccess(directEntries, client)));
  }

  const valid = issues.length === 0;
  for (const issue of issues) {
    logger.error(`[${issue.code}] ${issue.message}`, { file: issue.file, startLine: issue.line });
  }

  const summaryLines = valid
    ? [
        '## OWNERS Repository Validation Passed',
        '',
        `Validated ${validation.files.length} \`${config.ownersFilename}\` file(s) with 0 issues.`,
      ]
    : [
        '## OWNERS Repository Validation Failed',
        '',
        `Found ${issues.length} issue(s) across ${validation.files.length} \`${config.ownersFilename}\` file(s).`,
        '',
        '| File | Line | Code | Message |',
        '| :--- | :--- | :--- | :--- |',
        ...issues.map((i) => `| \`${i.file}\` | ${i.line} | \`${i.code}\` | ${i.message} |`),
      ];

  await logger.writeSummary(summaryLines.join('\n'));
  logger.setOutput('valid', String(valid));
  logger.setOutput('files-checked', String(validation.files.length));
  logger.setOutput('issues-count', String(issues.length));

  if (valid) {
    logger.info(`All ${validation.files.length} ${config.ownersFilename} file(s) are valid.`);
  } else {
    logger.setFailed(`OWNERS validation failed with ${issues.length} issue(s).`);
  }

  return { valid, filesChecked: validation.files.length, issues };
}
