import { loadConfiguration, runCucumber } from '@cucumber/cucumber/api';

const { runConfiguration } = await loadConfiguration({ provided: { dryRun: true, retry: 0 } });
runConfiguration.formats.stdout = 'summary';
runConfiguration.formats.files = {};

// Cucumber's dry run reports ambiguous and undefined steps but exits zero.
let hasUnresolvedStep = false;
const { success } = await runCucumber(runConfiguration, {}, ({ testStepFinished }) => {
  const status = testStepFinished?.testStepResult.status;
  if (status === 'AMBIGUOUS' || status === 'UNDEFINED') hasUnresolvedStep = true;
});
if (!success || hasUnresolvedStep) process.exitCode = 1;
