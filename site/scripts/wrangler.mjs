#!/usr/bin/env node
// Wrangler for the site's check, deploy and media upload: only the copy
// package-lock.json pins, as `npm ci` here installs it. These run with Mike's
// Cloudflare login, so they never fetch whatever `npx wrangler@4` resolves to
// that day (Daybreak finding 225, 3 Dec 2026): with no matching install they
// stop and say to run `npm ci` in site/.
//
//   node scripts/wrangler.mjs <wrangler args>
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

// The locked Wrangler's entry point, or an error saying how to get it. The
// install must be the lock's as a whole, as npm recorded it
// (node_modules/.package-lock.json): the same Wrangler with other packages
// under it, or a package.json that pins another Wrangler, counts as stale.
export function wranglerBin(dir = root) {
  const lock = readJson(join(dir, "package-lock.json")).packages ?? {};
  const want = lock["node_modules/wrangler"]?.version;
  if (!want) throw new Error("site/package-lock.json has no Wrangler in it.");
  const pinned = readJson(join(dir, "package.json")).devDependencies?.wrangler;
  if (pinned !== want) throw new Error(`site/package.json pins Wrangler ${pinned} but site/package-lock.json has ${want}: run \`npm install\` in site/ to update the lock.`);
  const recorded = join(dir, "node_modules", ".package-lock.json");
  const installed = existsSync(recorded) ? (readJson(recorded).packages ?? {}) : {};
  const have = installed["node_modules/wrangler"]?.version;
  const same = (a, b) => a?.version === b?.version && a?.integrity === b?.integrity;
  // An optional package built for this machine (workerd's and esbuild's
  // engines) is needed too: without it their install scripts fetch one
  // outside the lock (Codex's second review). One for a particular libc is
  // left to npm, which alone knows which this machine has.
  const forHere = (v) => v.os?.includes(process.platform) && v.cpu?.includes(process.arch) && !v.libc;
  const stale =
    have !== want ||
    Object.entries(installed).some(([k, v]) => !same(v, lock[k])) ||
    Object.entries(lock).some(([k, v]) => k && (!v.optional || forHere(v)) && !installed[k]);
  if (stale) throw new Error(`The site needs Wrangler ${want} as site/package-lock.json pins it${have ? ` (what's installed doesn't match the lock)` : ""}: run \`npm ci\` in site/ first.`);
  const bin = join(dir, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(bin)) throw new Error(`Wrangler ${want} is recorded as installed but its program is missing: run \`npm ci\` in site/ first.`);
  return bin;
}

export function wrangler(args, opts = {}) {
  return execFileSync(process.execPath, [wranglerBin(), ...args], { cwd: root, ...opts });
}

// Run as a program: node resolves symlinks in import.meta.url, so argv[1] is
// resolved too, or a checkout under a symlinked folder would run nothing and
// exit 0 (Gemini's review).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    wrangler(process.argv.slice(2), { stdio: "inherit" });
  } catch (e) {
    if (typeof e.status !== "number") console.error(e.message);
    process.exit(typeof e.status === "number" ? e.status : 1);
  }
}
