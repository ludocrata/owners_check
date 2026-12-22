import * as core from '@actions/core';

export interface ActionLogger {
  info(message: string): void;
  warning(message: string): void;
  error(message: string, properties?: { file?: string; startLine?: number }): void;
  setOutput(name: string, value: string): void;
  setFailed(message: string): void;
  writeSummary(markdown: string): Promise<void>;
}

export function createCoreLogger(): ActionLogger {
  return {
    info: (message) => core.info(message),
    warning: (message) => core.warning(message),
    error: (message, properties) => core.error(message, properties),
    setOutput: (name, value) => core.setOutput(name, value),
    setFailed: (message) => core.setFailed(message),
    writeSummary: async (markdown) => {
      if (process.env.GITHUB_STEP_SUMMARY) {
        await core.summary.addRaw(markdown, true).write();
      }
    },
  };
}
