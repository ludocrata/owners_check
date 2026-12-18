import { runPreCommitCli } from './pre-commit-runner.ts';

void runPreCommitCli(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode;
});
