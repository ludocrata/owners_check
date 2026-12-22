import path from 'node:path';
import * as core from '@actions/core';
import { DiskOwnersStore } from '../core/resolver.ts';
import type { MergeGroupBehavior, VerificationMode } from '../core/types.ts';
import { OctokitGitHubClient } from '../github/client.ts';
import { loadActionContext } from '../github/context.ts';
import { type ActionLogger, type PrCheckConfig, runPrCheck } from './pr-check-runner.ts';

function parseMode(raw: string): VerificationMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'simple' || normalized === 'per-directory' || normalized === 'validate-only') {
    return normalized;
  }
  throw new Error(
    `Invalid "mode" input "${raw}". Expected "simple", "per-directory", or "validate-only".`,
  );
}

function parseMergeGroupBehavior(raw: string): MergeGroupBehavior {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'noop' || normalized === 'enforce') {
    return normalized;
  }
  throw new Error(`Invalid "merge-group-behavior" input "${raw}". Expected "noop" or "enforce".`);
}

function createCoreLogger(): ActionLogger {
  return {
    info: (message) => core.info(message),
    warning: (message) => core.warning(message),
    error: (message, properties) => {
      if (properties) {
        core.error(message, properties);
      } else {
        core.error(message);
      }
    },
    setOutput: (name, value) => core.setOutput(name, value),
    setFailed: (message) => core.setFailed(message),
    writeSummary: async (markdown) => {
      if (process.env.GITHUB_STEP_SUMMARY) {
        await core.summary.addRaw(markdown, true).write();
      }
    },
  };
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

    const config: PrCheckConfig = {
      mode: parseMode(core.getInput('mode') || 'simple'),
      minApprovals,
      authorCountsAsOwner: core.getBooleanInput('author-counts-as-owner'),
      requireOwnersForAllFiles: core.getBooleanInput('require-owners-for-all-files'),
      validateOwnersOnChange: core.getBooleanInput('validate-owners-on-change'),
      commentOnFailure: core.getBooleanInput('comment-on-failure'),
      mergeGroupBehavior: parseMergeGroupBehavior(core.getInput('merge-group-behavior') || 'noop'),
      ownersFilename: core.getInput('owners-filename') || 'OWNERS',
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
