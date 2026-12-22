import * as core from '@actions/core';
import { DiskOwnersStore } from '../core/resolver.ts';
import { OctokitGitHubClient } from '../github/client.ts';
import { loadActionContext } from '../github/context.ts';
import { createCoreLogger } from './logger.ts';
import { runValidateAll } from './validate-all-runner.ts';

async function main(): Promise<void> {
  try {
    const checkAccess = core.getBooleanInput('check-access');
    const ownersFilename = core.getInput('owners-filename') || 'OWNERS';
    const token = core.getInput('token', { required: checkAccess });
    const orgToken = core.getInput('org-token');

    const repoRoot = process.env.GITHUB_WORKSPACE || process.cwd();
    const store = new DiskOwnersStore(repoRoot, ownersFilename);

    let client: OctokitGitHubClient | null = null;
    if (checkAccess) {
      const context = loadActionContext();
      client = new OctokitGitHubClient({
        owner: context.owner,
        repo: context.repo,
        token,
        ...(orgToken ? { orgToken } : {}),
        baseUrl: context.apiUrl,
      });
    }

    await runValidateAll(store, client, { checkAccess, ownersFilename }, createCoreLogger());
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

void main();
