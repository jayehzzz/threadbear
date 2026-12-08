// The site's check, deploy and media upload run Wrangler with Mike's
// Cloudflare login. Daybreak finding 225 (3 Dec 2026): they ran
// `npx wrangler@4`, whatever npm resolved that day. Now only the copy
// site/package-lock.json pins, and nothing when it isn't installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from '../helpers/fakes.ts';
// @ts-expect-error: plain JS with no types
import { wranglerBin } from '../../../site/scripts/wrangler.mjs';

const SITE = path.resolve(import.meta.dirname, '../../../site');
const read = (f: string) => fs.readFileSync(path.join(SITE, f), 'utf8');

test('finding 225: no site script fetches Wrangler with npx', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  for (const [name, cmd] of Object.entries(pkg.scripts)) assert.doesNotMatch(cmd, /\bnpx\b|wrangler@/, `npm run ${name}`);
  for (const f of fs.readdirSync(path.join(SITE, 'scripts')).filter((x) => x.endsWith('.mjs'))) {
    assert.doesNotMatch(read(`scripts/${f}`).replace(/^\s*\/\/.*$/gm, ''), /["']npx["']|wrangler@\d/, `site/scripts/${f}`);
  }
  assert.match(read('scripts/media.mjs'), /from "\.\/wrangler\.mjs"/, 'the media upload goes through the locked one');
});

test('finding 225: Wrangler is an exact dev dependency the lock pins with an integrity hash', () => {
  const pkg = JSON.parse(read('package.json')) as { devDependencies?: Record<string, string> };
  const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version?: string; integrity?: string; devDependencies?: Record<string, string> }> };
  const want = pkg.devDependencies?.wrangler;
  assert.match(want ?? '', /^\d+\.\d+\.\d+$/, 'an exact version, not a range');
  assert.equal(lock.packages['']?.devDependencies?.wrangler, want, 'the lock was made from this package.json');
  assert.equal(lock.packages['node_modules/wrangler']?.version, want);
  assert.match(lock.packages['node_modules/wrangler']?.integrity ?? '', /^sha512-/);
});

// A copy of the site's wrapper in a folder of its own, with a lock that pins
// Wrangler 4.170.0 over one other package.
function fixture() {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(SITE, 'scripts', 'wrangler.mjs'), path.join(dir, 'scripts', 'wrangler.mjs'));
  const packages = {
    'node_modules/wrangler': { version: '4.170.0', integrity: 'sha512-w' },
    'node_modules/esbuild': { version: '0.25.0', integrity: 'sha512-e' },
    'node_modules/@cloudflare/workerd-elsewhere': { version: '1.0.0', integrity: 'sha512-o', optional: true, os: ['plan9'], cpu: ['mips'] },
    // The engine built for the machine running this test.
    'node_modules/@cloudflare/workerd-here': { version: '1.0.0', integrity: 'sha512-h', optional: true, os: [process.platform], cpu: [process.arch] },
  };
  const write = (f: string, v: unknown) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
  write('package.json', { type: 'module', devDependencies: { wrangler: '4.170.0' } });
  write('package-lock.json', { packages: { '': { devDependencies: { wrangler: '4.170.0' } }, ...packages } });
  // What `npm ci` leaves: the lock as installed (optional packages for other
  // systems left out), and a Wrangler that says which one ran.
  const install = (recorded: Record<string, unknown> = { 'node_modules/wrangler': packages['node_modules/wrangler'], 'node_modules/esbuild': packages['node_modules/esbuild'], 'node_modules/@cloudflare/workerd-here': packages['node_modules/@cloudflare/workerd-here'] }) => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'wrangler', 'bin'), { recursive: true });
    write('node_modules/.package-lock.json', { packages: recorded });
    fs.writeFileSync(path.join(dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'console.log("locked wrangler", process.argv.slice(2).join(" "));\n');
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(dir, 'scripts', 'wrangler.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, npm_config_cache: path.join(dir, 'empty-cache') } });
  return { dir, packages, install, write, run };
}

test('finding 225: with nothing installed the site commands refuse and fetch nothing', () => {
  const f = fixture();
  assert.throws(() => wranglerBin(f.dir), /npm ci/);
  const r = f.run('deploy', '--dry-run');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /run `npm ci` in site\/ first/);
  assert.equal(fs.existsSync(path.join(f.dir, 'node_modules')), false, 'nothing downloaded');
  assert.equal(fs.existsSync(path.join(f.dir, 'empty-cache')), false, 'npm never ran');
});

test('finding 225: the locked install runs, and only that one', () => {
  const f = fixture();
  f.install();
  assert.equal(wranglerBin(f.dir), path.join(f.dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js'));
  const r = f.run('r2', 'object', 'put', 'x');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'locked wrangler r2 object put x');
  // Through a symlinked folder it still runs (and so still checks).
  const link = path.join(tmpDir(), 'linked');
  fs.symlinkSync(f.dir, link);
  const viaLink = spawnSync(process.execPath, [path.join(link, 'scripts', 'wrangler.mjs'), '--version'], { cwd: link, encoding: 'utf8' });
  assert.equal(viaLink.stdout.trim(), 'locked wrangler --version', viaLink.stderr);
  // Recorded as installed but its program gone.
  fs.rmSync(path.join(f.dir, 'node_modules', 'wrangler', 'bin'), { recursive: true });
  assert.throws(() => wranglerBin(f.dir), /missing.*npm ci/);
});

test('finding 225: the media upload refuses before anything goes up without the locked Wrangler', () => {
  const f = fixture();
  fs.copyFileSync(path.join(SITE, 'scripts', 'media.mjs'), path.join(f.dir, 'scripts', 'media.mjs'));
  fs.copyFileSync(path.join(SITE, 'scripts', 'changelog.mjs'), path.join(f.dir, 'scripts', 'changelog.mjs'));
  fs.copyFileSync(path.join(SITE, 'site.mjs'), path.join(f.dir, 'site.mjs'));
  const pic = path.join(f.dir, '.media', 'changelog', '2026-12-03');
  fs.mkdirSync(pic, { recursive: true });
  fs.writeFileSync(path.join(pic, 'new-shot.png'), 'png');
  const upload = () => spawnSync(process.execPath, [path.join(f.dir, 'scripts', 'media.mjs'), 'upload', '2026-12-03'], { cwd: f.dir, encoding: 'utf8', env: { ...process.env, npm_config_cache: path.join(f.dir, 'empty-cache') } });
  const refused = upload();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /npm ci/);
  assert.equal(fs.existsSync(path.join(f.dir, 'empty-cache')), false, 'npm never ran');
  // (With it installed, each file is first looked for on the live site, so
  // that half isn't run here: the static check above covers which Wrangler it calls.)
});

test('finding 225: a stale or different install is refused', () => {
  const f = fixture();
  // Another Wrangler.
  f.install({ ...f.packages, 'node_modules/wrangler': { version: '4.999.0', integrity: 'sha512-x' } });
  assert.throws(() => wranglerBin(f.dir), /doesn't match the lock.*npm ci/);
  // The same Wrangler over another package than the lock's.
  f.install({ 'node_modules/wrangler': f.packages['node_modules/wrangler'], 'node_modules/esbuild': { version: '0.26.0', integrity: 'sha512-new' } });
  assert.throws(() => wranglerBin(f.dir), /npm ci/);
  // A package the lock needs, missing.
  f.install({ 'node_modules/wrangler': f.packages['node_modules/wrangler'], 'node_modules/@cloudflare/workerd-here': f.packages['node_modules/@cloudflare/workerd-here'] });
  assert.throws(() => wranglerBin(f.dir), /npm ci/);
  // This machine's engine left out (npm ci --omit=optional): its install
  // script would fetch one outside the lock.
  f.install({ 'node_modules/wrangler': f.packages['node_modules/wrangler'], 'node_modules/esbuild': f.packages['node_modules/esbuild'] });
  assert.throws(() => wranglerBin(f.dir), /npm ci/);
  // package.json pinning another Wrangler than the lock has.
  f.install();
  f.write('package.json', { type: 'module', devDependencies: { wrangler: '4.171.0' } });
  assert.throws(() => wranglerBin(f.dir), /pins Wrangler 4\.171\.0.*npm install/);
  assert.equal(f.run('--version').status, 1);
  // No Wrangler in the lock at all.
  f.write('package-lock.json', { packages: {} });
  assert.throws(() => wranglerBin(f.dir), /no Wrangler/);
});
