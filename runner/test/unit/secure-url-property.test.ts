// Property tests for which URLs may carry a credential, and which website
// addresses get sign-in codes (src/secure-url.ts): random URLs built from
// look-alike hosts, every way of writing an IPv4 or IPv6 address, userinfo,
// percent escapes and stray characters.
//
// Bug family "URL / link allow lists":
//   2f8e6db40  Backend limits: bounded picture rows, owned phone uploads, expiring commands, O(1) revoke, https-only keys
//   a6302d1b4  Validate website addresses before issuing sign-in codes
//   f9014a95c  Keep non-deploying runners updating and reject wildcard website hosts
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { credentialUrlProblem, isLoopbackHost, websiteUrl } from '../../src/secure-url.ts';
import { array, chain, check, elementOf, frequency, int, map, nastyChar, stringOf, tuple, type Gen } from '../helpers/prop.ts';

// ---- writing addresses every way URL reads them ----

// One IPv4 part in decimal, hex (either case) or octal.
const part = (n: number): Gen<string> =>
  elementOf(String(n), '0x' + n.toString(16), '0X' + n.toString(16).toUpperCase(), n === 0 ? '0' : '0' + n.toString(8));

// A 32-bit address written as 1 to 4 parts, the last holding what's left.
const ipv4Form = (addr: number): Gen<string> =>
  chain(int(1, 4), (count) => {
    const bytes = [addr >>> 24, (addr >>> 16) & 255, (addr >>> 8) & 255, addr & 255];
    const lead = bytes.slice(0, count - 1);
    const last = bytes.slice(count - 1).reduce((acc, b) => acc * 256 + b, 0);
    return map(tuple(...[...lead, last].map(part), elementOf('', '', '.')), (ps) => ps.slice(0, -1).join('.') + ps[ps.length - 1]);
  });

const firstOctet = frequency<number>([4, elementOf(127)], [2, elementOf(0, 126, 128, 255, 10, 192)], [1, int(0, 255)]);
const ipv4 = chain(tuple(firstOctet, int(0, 0xffffff)), ([a, rest]) => map(ipv4Form(((a << 24) >>> 0) + rest), (form) => ({ form, loopback: a === 127 })));

// ::1 written with any zero run compressed and any number of leading zeros,
// and its neighbours that aren't it.
const ipv6 = chain(tuple(elementOf(1, 1, 1, 2, 0x100), int(0, 7), int(0, 8), int(1, 4)), ([last, from, len, width]) => {
  const groups = [0, 0, 0, 0, 0, 0, 0, last].map((g) => g.toString(16).padStart(width, '0'));
  const to = Math.min(8, from + len);
  const canCompress = len >= 1 && groups.slice(from, to).every((g) => /^0+$/.test(g));
  const form = canCompress ? `${groups.slice(0, from).join(':')}::${groups.slice(to).join(':')}` : groups.join(':');
  return elementOf({ form: `[${form}]`, loopback: last === 1 }, { form: '[::ffff:127.0.0.1]', loopback: false }, { form: '[::1%25lo0]', loopback: false });
});

const label = stringOf(elementOf('a', 'z', 'x', '0', '9', '-', 'L'), { min: 1, max: 8 });
// Names, each with what it is: only localhost itself (URL lowercases it and
// decodes escapes in a host first) is this machine; "localhost." with its
// trailing dot is left out on purpose (secure-url.ts).
const named = frequency<{ form: string; loopback: boolean }>(
  [
    3,
    elementOf(
      { form: 'localhost', loopback: true },
      { form: 'LOCALHOST', loopback: true },
      { form: 'LocalHost', loopback: true },
      { form: 'local%68ost', loopback: true },
      { form: 'loc%41lhost', loopback: true },
      { form: 'localhost.', loopback: false },
      { form: 'localhost..', loopback: false },
      { form: 'xn--localhost', loopback: false },
      { form: 'localhos', loopback: false },
    ),
  ],
  [2, map(tuple(label, elementOf('.localhost', '.127.0.0.1', '.evil.example', '.com', '')), ([l, d]) => ({ form: l + d, loopback: false }))],
);

const anyHost = frequency([4, ipv4], [2, ipv6], [2, named]);

// What URL makes of a host we wrote, or undefined when it isn't one.
function hostnameOf(form: string): string | undefined {
  try {
    return new URL(`http://${form}:3210/`).hostname;
  } catch {
    return undefined;
  }
}

test('loopback is exactly 127.0.0.0/8, localhost and ::1, however the address is written', async () => {
  await check(
    'loopback oracle',
    anyHost,
    ({ form, loopback }) => {
      const hostname = hostnameOf(form);
      if (hostname === undefined) {
        assert.ok(credentialUrlProblem(`http://${form}:3210/`));
        return;
      }
      // A name that isn't localhost itself (even with a dot after it) is
      // someone else's; an all-number name URL reads as IPv4.
      assert.equal(isLoopbackHost(hostname), loopback, `${form} -> ${hostname}`);
      assert.equal(credentialUrlProblem(`http://${form}:3210/`) === undefined, loopback, form);
      assert.equal(credentialUrlProblem(`https://${form}:3210/`), undefined, form);
    },
    {
      runs: 300,
      examples: [
        { form: '127.1', loopback: true },
        { form: '2130706433', loopback: true },
        { form: '0x7f.1', loopback: true },
        { form: '127.0.0.1.', loopback: true },
        { form: 'localhost.', loopback: false },
        { form: '[0:0:0:0:0:0:0:1]', loopback: true },
        { form: '[::ffff:127.0.0.1]', loopback: false },
      ],
    },
  );
});

test("isLoopbackHost agrees with a brute check of every dotted address's parts", async () => {
  const dotted = map(tuple(elementOf('127', '128', '0', '1127', '0127', '127 '), int(0, 300), int(0, 300), stringOf(elementOf('0', '1', '2', '5', '9', 'a', '.', '-'), { min: 1, max: 4 })), (ps) => ps.join('.'));
  await check('dotted', dotted, (h) => {
    const parts = h.split('.');
    const brute = parts.length === 4 && parts[0] === '127' && parts.slice(1).every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
    assert.equal(isLoopbackHost(h), brute, h);
  });
});

test('http to 127.0.0.1.<anything> or localhost.<anything> never carries a credential', async () => {
  // Starting with a letter, digit or '-', so it's a label of its own, not
  // the trailing dot URL drops from an IPv4 address. A four-part address,
  // as a shorter one with a number after it is still an address
  // (http://127.1.0 is 127.1.0.0).
  const suffix = map(tuple(elementOf('a', 'e', '0', '1', '-', 'x'), stringOf(frequency<string>([5, elementOf('a', 'e', 'v', 'i', 'l', '0', '1', '-', '.')], [1, elementOf('%2e', '%41', 'x.com', '1.2.3')]), { max: 12 })), ([a, b]) => a + b);
  const gen = map(tuple(elementOf('127.0.0.1', 'localhost', 'LOCALHOST', '127.255.255.255', '127.000.0.1'), suffix, elementOf('', ':3210', '/x', ':80/a?b')), ([h, s, after]) => `http://${h}.${s}${after}`);
  await check('look-alike hosts', gen, (url) => {
    assert.ok(credentialUrlProblem(url), url);
  });
});

// ---- credentialUrlProblem on any URL ----

const scheme = elementOf('https', 'http', 'HTTP', 'HtTpS', 'ws', 'wss', 'ftp', 'file', 'javascript', 'http:', '');
const userinfo = elementOf('', '', '', 'user@', 'user:hunter2@', ':@', '@', 'localhost@', '127.0.0.1@', ':pw@');
const host = frequency<string>([3, map(anyHost, (h) => h.form)], [2, elementOf('evil.example', '%2a', '%22x.com', '*.example.com', 'x;y', 'x,y', 'exa mple', 'x.convex.cloud', '%31%32%37.0.0.1', '')]);
const rest = frequency<string>([3, elementOf('', '/', ':3210', ':443/a', '/a/../b', '/path.convex.cloud///', '?q=1', '#f', '/a@b', "/a'b", '/%2a', '\\@127.0.0.1', '#@127.0.0.1')], [1, stringOf(nastyChar, { max: 6 })]);
const pad = elementOf('', '', ' ', '\t', '\n');
const anyUrl: Gen<string> = map(tuple(pad, scheme, elementOf('://', '://', ':', ':/', ':///'), userinfo, host, rest, pad), (ps) => ps.join(''));

test('a URL may carry a credential exactly when it is https, or http to this machine, with no name or password', async () => {
  await check(
    'credential url',
    anyUrl,
    (raw) => {
      let u: URL | undefined;
      try {
        u = new URL(raw.trim());
      } catch {
        u = undefined;
      }
      const ok = !!u && !u.username && !u.password && (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname))));
      const problem = credentialUrlProblem(raw);
      assert.equal(problem === undefined, ok, `${JSON.stringify(raw)}: ${problem}`);
      // The reason never repeats a password.
      if (problem && raw.includes('hunter2@')) assert.doesNotMatch(problem, /hunter2/);
    },
    { runs: 300 },
  );
});

// ---- websiteUrl ----

type Fixture = { site?: unknown; cloud?: string; expected: string | null };
const fixtures: Fixture[] = JSON.parse(fs.readFileSync(new URL('../fixtures/website-urls.json', import.meta.url), 'utf8'));
const seeds = fixtures.flatMap((f) => [f.site, f.cloud]).filter((s): s is string => typeof s === 'string');

const siteText: Gen<string> = frequency<string>(
  [2, map(int(0, seeds.length - 1), (i) => seeds[i]!)],
  [2, chain(map(int(0, seeds.length - 1), (i) => seeds[i]!), (s) => map(tuple(int(0, s.length), frequency<string>([3, nastyChar], [2, elementOf('*', '%2a', '%22', '%27', '@', ';', ',', '%3b', '%2c', '?', '#', '\\', '"', '/', '//', '.', ':0', '%60', '%7b')])), ([at, c]) => s.slice(0, at) + c + s.slice(at)))],
  [4, anyUrl],
);

// What a website address may never hold once accepted: what its own input
// check refuses (whitespace, ; , * \ " < > ? #). An '@' or a "'" in the path
// is allowed: the comments promise no userinfo, not no '@'.
const REFUSED = /[\s;,*\\"<>?#]/u;

test('a website address is refused, unset, or a clean https (or loopback http) address that reads back as itself', async () => {
  await check(
    'website url',
    siteText,
    (raw) => {
      let out: string | undefined;
      try {
        out = websiteUrl(raw);
      } catch {
        return;
      }
      if (out === undefined) return assert.equal(raw.trim(), '');
      assert.ok(/^https:\/\/|^http:\/\//.test(out), out);
      assert.doesNotMatch(out, REFUSED, out);
      assert.ok(!out.endsWith('/'), out);
      const url = new URL(out);
      assert.equal(url.username + url.password, '');
      assert.doesNotMatch(/^https?:\/\/([^/]*)/.exec(out)![1]!, /@/);
      assert.equal(credentialUrlProblem(out), undefined);
      assert.equal(websiteUrl(out), out, 'reads back as itself');
    },
    { runs: 300, examples: seeds },
  );
});

// Was a bug: URL decoded '%22' in the host to a quote, so
// 'https://%22x.com' came back as 'https://"x.com', which then threw.
test('an accepted website address never holds a character its own check refuses', () => {
  for (const raw of ['https://%22x.com', "https://%27x.com", 'https://%60x.com', 'https://%7Bx%7D.com', 'https://a%26b.com']) assert.throws(() => websiteUrl(raw), raw);
});

test('the website fixtures still read as they say', () => {
  for (const f of fixtures) {
    if (f.cloud !== undefined || typeof f.site !== 'string') continue;
    let got: string | null;
    try {
      got = websiteUrl(f.site) ?? null;
    } catch {
      got = null;
    }
    assert.equal(got, f.expected, JSON.stringify(f.site));
  }
});

// f9014a95c: a wildcard or a CSP separator in the host, written or escaped,
// is never accepted (with something after it: a space on the end is trimmed).
test('a wildcard, separator or space anywhere in a website host is refused', async () => {
  const bad = elementOf('*', '%2a', '%2A', ';', '%3b', ',', '%2c', ' ', '%20');
  const gen = map(tuple(elementOf('https://', 'HTTPS://', 'http://'), array(elementOf('a', 'x', '.', '-', '1'), { min: 0, max: 6 }), bad, array(elementOf('a', 'x', '.', '-', '1'), { min: 1, max: 6 }), elementOf('', '/', '/app', ':8443')), ([s, a, b, c, after]) => `${s}${a.join('')}${b}${c.join('')}${after}`);
  await check('wildcard host', gen, (raw) => {
    assert.throws(() => websiteUrl(raw), raw);
  });
});
