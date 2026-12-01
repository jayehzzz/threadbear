#!/usr/bin/env node
// Launches an Agent Plugin stdio MCP server inside its validated working directory
// without invoking a shell, for harnesses whose MCP config has no `cwd` field.
// Usage: node agent-plugin-stdio.mjs <cwd> <command> [...args]
import { spawn } from 'node:child_process';

const [cwd, command, ...args] = process.argv.slice(2);
if (!cwd || !command) {
  process.stderr.write('agent-plugin-stdio: expected <cwd> <command> [...args]\n');
  process.exit(2);
}

const child = spawn(command, args, { cwd, stdio: 'inherit', shell: false });

const forward = (signal) => {
  if (!child.killed) child.kill(signal);
};
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));

child.on('error', (err) => {
  process.stderr.write(`agent-plugin-stdio: failed to start ${command}: ${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
