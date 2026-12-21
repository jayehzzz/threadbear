#!/usr/bin/env node
// The same scanner ships in the runner for the check before tb land queues.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkUnusedExports } from '../runner/src/unused-exports.mjs';
export { scanExports, parseAllowList } from '../runner/src/unused-exports.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = checkUnusedExports(process.argv.slice(2));
}
