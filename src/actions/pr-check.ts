import path from 'node:path';
import * as core from '@actions/core';
import { DiskOwnersStore } from '../core/resolver.ts';
import type { MergeGroupBehavior, VerificationMode } from '../core/types.ts';
import { OctokitGitHubClient } from '../github/client.ts';
import { loadActionContext } from '../github/context.ts';
import { createCoreLogger } from './logger.ts';
import { type PrCheckConfig, runPrCheck } from './pr-check-runner.ts';

function parseChoice<T extends string>(name: string, raw: string, allowed: readonly T[]): T {
  const normalized = raw.trim().toLowerCase() as T;
  if (allowed.includes(normalized)) {
    return normalized;
  }
  const list = allowed.map((v) => `"${v}"`).join(', ');
  throw new Error(`Invalid "${name}" input "${raw}". Expected one of: ${list}.`);
}

async function main(): Promise<void> {
  try {
    const token = core.getInput('token', { required: true });
    const orgToken = core.getInput('org-token');
    const minApprovalsRaw = core.getInput('min-approvals') || '1';
    const minApprovals = Number.parseInt(minApprovalsRaw, 10);
    if (!Number.isSafeInteger(minApprovals) || minApprovals < 1) {
      throw new Error(`Invalid "min-approvals" input "${minApprovalsRaw}". Must be >= 1.`);
    }

    const statusContext = core.getInput('status-context').trim();
    const config: PrCheckConfig = {
      mode: parseChoice<VerificationMode>('mode', core.getInput('mode') || 'simple', [
        'simple',
        'per-directory',
        'validate-only',
      ]),
      minApprovals,
      authorCountsAsOwner: core.getBooleanInput('author-counts-as-owner'),
      requireOwnersForAllFiles: core.getBooleanInput('require-owners-for-all-files'),
      validateOwnersOnChange: core.getBooleanInput('validate-owners-on-change'),
      commentOnFailure: core.getBooleanInput('comment-on-failure'),
      mergeGroupBehavior: parseChoice<MergeGroupBehavior>(
        'merge-group-behavior',
        core.getInput('merge-group-behavior') || 'noop',
        ['noop', 'enforce'],
      ),
      ownersFilename: core.getInput('owners-filename') || 'OWNERS',
      ...(statusContext ? { statusContext } : {}),
    };

    const context = loadActionContext();
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    const ownersPath = path.resolve(workspace, core.getInput('owners-path') || '.');
    const prOwnersPathInput = core.getInput('pr-owners-path').trim();

    const defaultBranchStore = new DiskOwnersStore(ownersPath, config.ownersFilename);
    const prHeadStore = prOwnersPathInput
      ? new DiskOwnersStore(path.resolve(workspace, prOwnersPathInput), config.ownersFilename)
      : undefined;

    const client = new OctokitGitHubClient({
      owner: context.owner,
      repo: context.repo,
      token,
      ...(orgToken ? { orgToken } : {}),
      baseUrl: context.apiUrl,
    });

    const logger = createCoreLogger();
    logger.info(
      `Loaded ${defaultBranchStore.listOwnersFiles().length} ${config.ownersFilename} file(s) from "${ownersPath}".`,
    );

    await runPrCheck(context, defaultBranchStore, prHeadStore, client, config, logger);
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

void main();
