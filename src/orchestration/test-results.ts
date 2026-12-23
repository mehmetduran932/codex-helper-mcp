import type { ProviderRunResult } from '../providers/types.js';
import type { TestResult } from '../schemas/common.js';

/** Match reported tests to observed commands and use observed exit codes when available. */
export function reconcileTestResults(
  reported: TestResult[],
  commands: ProviderRunResult['commands'],
  warnings: string[],
): TestResult[] {
  return reported.map((result) => {
    const observed = commands.find(
      (command) => command.command.includes(result.command) || result.command.includes(command.command),
    );
    if (!observed) {
      warnings.push(`Reported test command was never executed by Codex: ${result.command}`);
      return {
        ...result,
        passed: false,
        summary: `UNVERIFIED (command not observed). ${result.summary}`,
      };
    }
    const exitCode = observed.exitCode;
    if (exitCode !== undefined && result.passed !== (exitCode === 0)) {
      warnings.push(`Codex claimed passed=${result.passed} but exit code was ${exitCode}: ${result.command}`);
      return { ...result, exitCode, passed: exitCode === 0 };
    }
    return { ...result, exitCode: exitCode ?? result.exitCode };
  });
}
