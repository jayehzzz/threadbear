import './private-home.ts';
import v8 from 'node:v8';

// Node can hang for good in process.exit(), which --test-force-exit calls at
// the end of every test file: it waits for V8's worker threads, while one
// compiling in the background waits for the main thread to collect garbage
// (nodejs/node#67596). The file's tests have all passed by then, and no
// --test-timeout fires, so the box image's tests sat on
// threadbear-tools.test.ts until their 30 minutes ran out (22 Dec 2026).
// So nothing the usual two compile in the background: baseline code goes on
// the main thread, and Maglev is off. With only the first, that file still
// hung in 3 of 298 runs on GitHub's Ubuntu, each on a Maglev worker; with
// both, in none of 278, and no slower (22 Dec 2026).
// Fixed in Node 26.15.1; these can go once Node 24 has it (nodejs/node#66171).
v8.setFlagsFromString('--no-concurrent-sparkplug');
v8.setFlagsFromString('--no-maglev');

// Loaded before every unit test file (`--import`, in package.json's test
// script and deploy-steps.mjs's rerun). Setup and deploys are often started
// from inside a Claude Code session, whose CLAUDECODE, CLAUDE_* and
// ANTHROPIC_* variables the tests would otherwise inherit: the desktop app's
// CLAUDE_CODE_TERMINAL_MCP_TOOLS failed the adapter's end_turn test and
// stopped setup (David, 8 Nov 2026). The installed runner, a LaunchAgent,
// never has them, so the tests run as it does: without them. They go back
// as they were when the test process exits.
// Tests start runners with their own keys. A key inherited from the live
// thread would authenticate their tb subprocesses as a different thread.
// Antigravity threads also inherit ANTIGRAVITY_*/AGY_* session vars, local
// loopback proxy settings (HTTP(S)_PROXY, which break local 127.0.0.1 git/TLS
// tests), and temp MITM CA bundle paths pointing at proxy_cert_*.pem.
const SESSION_VAR = /^(CLAUDECODE$|CLAUDE_|ANTHROPIC_|ANTIGRAVITY_|AGY_|THREADBEAR_THREAD_KEY$|(?:HTTP|HTTPS|ALL|NO)_PROXY$|(?:http|https|all|no)_proxy$)/;
const PROXY_CA_VAR = /^(NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CURL_CA_BUNDLE|GIT_SSL_CAINFO|AWS_CA_BUNDLE|PIP_CERT|REQUESTS_CA_BUNDLE|GRPC_DEFAULT_SSL_ROOTS_FILE_PATH|npm_config_cafile)$/;
const inAntigravity = Boolean(process.env.ANTIGRAVITY_AGENT || process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR);

const saved: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value === undefined) continue;
  const strip =
    SESSION_VAR.test(name) ||
    (PROXY_CA_VAR.test(name) && (inAntigravity || /(?:^|[\\/])proxy_cert_[^\\/]+\.pem$/.test(value)));
  if (!strip) continue;
  saved[name] = value;
  delete process.env[name];
}

process.on('exit', () => {
  for (const [name, value] of Object.entries(saved)) process.env[name] = value;
});

// The jobs a test's runner starts run at the suite's own priority, and no
// test reads this Mac's real runner.json for it (background.ts). A test
// that checks a priority sets its own. check.sh says the same; this covers
// a deploy's npm test too (Codex's review, 11 Nov).
process.env.THREADBEAR_JOB_PRIORITY = 'normal';

// Windows' clicks-only rule off (platform.ts, clicksOnly): most patch and
// Claude trust tests check what the follow lets run by itself, which is
// what runs once the rule goes. clicks-only.test.ts turns it on.
process.env.THREADBEAR_CLICKS_ONLY = '0';

// check.sh's pass records (scripts/check-cache.mjs): a test's run of
// check.sh never reads or writes the real ones, whatever folder the run
// that started the tests named, nor runs fresh because that run did.
delete process.env.THREADBEAR_CHECK_PASSES;
delete process.env.THREADBEAR_CHECK_FRESH;
