import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ARTIFACT_CSP,
  ARTIFACT_TICKET_COOKIE,
  MAX_ARTIFACT_BYTES,
  artifactPage,
  artifactSlug,
  artifactTicketCookie,
  clearArtifactTicketCookie,
  privateArtifactGate,
  readArtifactTicket,
  slugFromUrl,
} from '../../../convex/artifactPage.ts';

const slug = '8fd09e30f5903a93471048c1c6c32d33';
const ticket = 'a'.repeat(48);

test('the public route takes exactly one artifact slug', () => {
  assert.equal(artifactSlug(`/a/${slug}`), slug);
  assert.equal(slugFromUrl(`https://threadbear.example/a/${slug}#cost`), slug);
  assert.equal(slugFromUrl('not-a-url'), null);
  for (const path of ['/a/', '/a/auth', '/s/' + slug, `/a/${slug}/more`, `/a/${slug}/`, '/a/%ff', '/a/Trip']) {
    assert.equal(artifactSlug(path), null, path);
  }
});

test('artifacts allow up to 10 MiB and run authored scripts inside an opaque offline sandbox', async () => {
  assert.equal(MAX_ARTIFACT_BYTES, 10 * 1024 * 1024);
  const html = '<!doctype html><title>Interactive</title><script>window.ok = true;</script><p>Hi</p>';
  const response = artifactPage(html);
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.ok(!page.includes(html));
  assert.match(page, /sandbox="allow-scripts allow-forms allow-downloads"/);
  const encoded = [...page.matchAll(/parts.push\("([A-Za-z0-9+/=]+)"\)/g)].map((m) => Buffer.from(m[1], 'base64'));
  assert.equal(Buffer.concat(encoded).toString('utf8'), html);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  const policy = response.headers.get('content-security-policy') ?? '';
  assert.equal(policy, ARTIFACT_CSP);
  assert.match(policy, /(?:^|; )frame-src 'none'(?:;|$)/);
  assert.doesNotMatch(policy, /allow-same-origin/);
  assert.match(policy, /(?:^|; )default-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )connect-src 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )form-action 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  assert.match(policy, /(?:^|; )script-src 'unsafe-inline' 'unsafe-eval' blob: data:(?:;|$)/);
  assert.match(policy, /(?:^|; )media-src data: blob:(?:;|$)/);
});

test('artifactPage streams stored Blob content as inert base64 for the viewer', async () => {
  const blob = new Blob(['<h1>Stored</h1>'], { type: 'application/octet-stream' });
  const response = artifactPage(blob, { 'Set-Cookie': clearArtifactTicketCookie(slug, true) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  const text = await response.text();
  assert.ok(text.includes(Buffer.from('<h1>Stored</h1>').toString('base64')));
  assert.ok(!text.includes('<h1>Stored</h1>'));
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('private artifact gate uses a fresh nonce CSP and never embeds authored HTML', async () => {
  const a = privateArtifactGate(slug);
  const b = privateArtifactGate(slug);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('cache-control'), 'no-store');
  const policyA = a.headers.get('content-security-policy') ?? '';
  const policyB = b.headers.get('content-security-policy') ?? '';
  const nonceA = policyA.match(/script-src 'nonce-([+/a-zA-Z0-9=]+)'/)?.[1];
  assert.ok(nonceA);
  assert.equal(Buffer.from(nonceA, 'base64').length, 16);
  assert.notEqual(policyA, policyB);
  assert.match(policyA, /(?:^|; )connect-src 'self'(?:;|$)/);
  assert.match(policyA, /(?:^|; )frame-ancestors 'none'(?:;|$)/);
  const html = await a.text();
  assert.ok(html.includes(`<script nonce="${nonceA}">`));
  assert.ok(html.includes("localStorage.getItem('threadbear.token')"));
  assert.ok(html.includes('"/a/auth"'));
  // Same specificity, so the dark rules only win if they come after the light card.
  assert.ok(html.indexOf('@media (prefers-color-scheme: dark)') > html.indexOf('.card {'));
});

test('ticket cookie helpers format, parse, skip malformed values, and clear cleanly', () => {
  const cookie = artifactTicketCookie(slug, ticket, true);
  assert.match(cookie, new RegExp(`^${ARTIFACT_TICKET_COOKIE}=${ticket}; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=30; Secure$`));
  assert.equal(readArtifactTicket(`other=1; ${ARTIFACT_TICKET_COOKIE}=bad; ${ARTIFACT_TICKET_COOKIE}=${ticket}`), ticket);
  assert.equal(readArtifactTicket(`${ARTIFACT_TICKET_COOKIE}=not-hex`), null);
  assert.equal(readArtifactTicket(null), null);
  assert.match(clearArtifactTicketCookie(slug, false), new RegExp(`^${ARTIFACT_TICKET_COOKIE}=; Path=/a/${slug}; HttpOnly; SameSite=Lax; Max-Age=0$`));
});

test('missing and unpublished links return an uncached 404', async () => {
  const response = artifactPage(null);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), 'This artifact is unavailable.');
});

test('artifact viewer streams stop cleanly on a reader cancellation', async () => {
  const response = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES)]));
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  const tooBig = artifactPage(new Blob(['x'.repeat(MAX_ARTIFACT_BYTES + 1)]), { 'Set-Cookie': 'cleared' });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.headers.get('set-cookie'), 'cleared');
});
