#!/usr/bin/env node
// The check for Mike's daily "move the web runtime's CEF pin" schedule
// (docs/gpui-port.md, "Keeping Chromium current"). Prints a line only when
// cef-rs has published bindings for a CEF newer than the live runner's pin,
// once per version, so an agent starts only when there's a bump to make.
//
// It reads what the live runner's daily check saved
// (<home>/runner/web-runtime-check.json, runner/src/updates/web-runtime.ts):
// no network of its own, and nothing in the repo, so a bump doesn't change
// what the schedule's approved check reaches. $THREADBEAR_CHECK_STATE holds
// the version it last asked for.
//
//   node runner/scripts/web-runtime-bump-due.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = process.env.THREADBEAR_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear');
let saved;
try {
  saved = JSON.parse(fs.readFileSync(path.join(home, 'runner', 'web-runtime-check.json'), 'utf8'));
} catch {
  process.exit(0); // No web runtime installed, or not checked yet.
}

const numbers = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v) ? v.split(/[.+]/).slice(0, 3).map(Number) : undefined);
const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};
const pin = numbers(saved?.pin), bindings = numbers(saved?.bindings);
if (!pin || !bindings || !newer(bindings, pin)) process.exit(0);

const version = bindings.join('.');
const stateFile = process.env.THREADBEAR_CHECK_STATE;
let asked = '';
try { asked = stateFile ? fs.readFileSync(stateFile, 'utf8').trim() : ''; } catch { /* first run */ }
if (asked === version) process.exit(0);
if (stateFile) fs.writeFileSync(stateFile, version);
console.log(`cef-rs now binds CEF ${version}; the live runner's pin is ${saved.pin.split('+')[0]} (stable is ${String(saved.latest ?? '?').split('+')[0]}).`);
