// Single entry point for node:sqlite (OpenCode's DB, used by
// opencode-subagents.ts and token-tally.ts). Loaded lazily on first open so
// `tb` and runners without OpenCode logins never load it, and on Node versions
// where SQLite is still experimental (24.x), its ExperimentalWarning is
// suppressed while keeping other warnings intact.
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

export type { DatabaseSync };
type SqliteModule = typeof import('node:sqlite');

const require = createRequire(import.meta.url);
let sqlite: SqliteModule | undefined;

function loadSqlite(): SqliteModule {
  if (sqlite) return sqlite;
  const originalEmit = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
    const text = typeof warning === 'string' ? warning : warning.message;
    const kind = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: unknown } | undefined)?.type;
    const name = typeof warning === 'string' ? kind : warning.name;
    if ((name === 'ExperimentalWarning' || kind === 'ExperimentalWarning') && /^SQLite is an experimental feature\b/.test(text)) return;
    return (originalEmit as (...args: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    sqlite = require('node:sqlite') as SqliteModule;
  } finally {
    process.emitWarning = originalEmit;
  }
  return sqlite;
}

export function openSqlite(file: string, options?: ConstructorParameters<SqliteModule['DatabaseSync']>[1]): DatabaseSync {
  return new (loadSqlite().DatabaseSync)(file, options ?? {});
}
