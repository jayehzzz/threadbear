// For real-idle.ts: counts the JSON-RPC messages a runner reads and writes, by
// method, and its timers by where they were set. `kill -USR2` writes the counts
// since the last dump to $RPC_COUNT_FILE. Loaded with node --import.
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const counts = new Map();
const bump = (k) => counts.set(k, (counts.get(k) ?? 0) + 1);
const parse = JSON.parse;
JSON.parse = function (text, ...rest) {
  const v = parse.call(this, text, ...rest);
  if (v && typeof v === 'object' && typeof v.method === 'string' && typeof text === 'string' && text.length < 1e7) bump(`in ${v.method}`);
  return v;
};
const stringify = JSON.stringify;
JSON.stringify = function (v, ...rest) {
  if (v && typeof v === 'object' && typeof v.method === 'string' && ('jsonrpc' in v || 'params' in v)) bump(`out ${v.method}`);
  return stringify.call(this, v, ...rest);
};
const require = createRequire(import.meta.url);
const timers = require('node:timers');
const where = () => (new Error().stack ?? '').split('\n').slice(3).find((l) => !l.includes('node:') && !l.includes('rpc-count')) ?? '?';
for (const name of ['setTimeout', 'setInterval']) {
  const orig = timers[name];
  const wrapped = function (fn, ms, ...rest) {
    if (typeof fn !== 'function') return orig.call(this, fn, ms, ...rest);
    const key = `${name} ${ms} ${where().trim().replace(/^at /, '').replace(/\(?file:\/\/[^)]*\/runner\//, '').replace(/\)$/, '')}`;
    return orig.call(this, function (...a) { bump(key); return fn.apply(this, a); }, ms, ...rest);
  };
  timers[name] = wrapped;
  globalThis[name] = wrapped;
}
syncBuiltinESMExports();
let since = Date.now();
process.on('SIGUSR2', () => {
  const lines = [...counts].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v}\t${k}`);
  fs.writeFileSync(process.env.RPC_COUNT_FILE ?? '/tmp/rpc-count.txt', `${(Date.now() - since) / 1000}s\n${lines.join('\n')}\n`);
  counts.clear();
  since = Date.now();
});
