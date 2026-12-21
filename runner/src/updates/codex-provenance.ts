// The two bundles come from npm. Only the signed statements identify the
// GitHub release archives. Keep the bundles so offline restarts can check
// them again, without trusting a digest written in the runner's data dir.
import fs from 'node:fs';
import path from 'node:path';
import { bundleFromJSON, isBundleWithDsseEnvelope } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { toSignedEntity, toTrustMaterial, Verifier } from '@sigstore/verify';
// Public trusted_root.json from Sigstore's production TUF repository,
// retrieved with @sigstore/tuf initTUF().getTarget('trusted_root.json').
import root from './sigstore-root.json' with { type: 'json' };

const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(root)));
const PROVENANCE = 'https://slsa.dev/provenance/v1';
const MAX_BYTES = 256 * 1024;
const RECORD = 'provenance.json';

export function isStableCodexVersion(version: string): boolean {
  return /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version);
}

function packageVersion(version: string, target: string): string {
  return target === 'launcher' ? version : `${version}-${target}`;
}

export function verifyCodexBundle(raw: unknown, version: string, target: string): string {
  const bundle = bundleFromJSON(raw);
  if (!isStableCodexVersion(version) || !isBundleWithDsseEnvelope(bundle)) throw new Error('Expected stable Codex release provenance');
  const signer = verifier.verify(toSignedEntity(bundle), { extensions: { issuer: 'https://token.actions.githubusercontent.com' } });
  const workflow = `https://github.com/openai/codex/.github/workflows/rust-release.yml@refs/tags/rust-v${version}`;
  if (signer.identity?.subjectAlternativeName !== workflow) throw new Error('Unexpected Codex release workflow or tag');
  const envelope = bundle.content.dsseEnvelope;
  const statement = JSON.parse(envelope.payload.toString('utf8'));
  const name = `pkg:npm/%40openai/codex@${packageVersion(version, target)}`;
  const subject = statement.subject?.[0];
  const digest = subject?.digest?.sha512;
  if (envelope.payloadType !== 'application/vnd.in-toto+json' || statement._type !== 'https://in-toto.io/Statement/v1' ||
      statement.predicateType !== PROVENANCE || !Array.isArray(statement.subject) || statement.subject.length !== 1 ||
      subject?.name !== name || typeof digest !== 'string' || !/^[0-9a-f]{128}$/.test(digest)) {
    throw new Error(`Codex provenance does not cover ${name}`);
  }
  return digest;
}

async function fetchBundle(version: string, target: string): Promise<unknown> {
  const url = `https://registry.npmjs.org/-/npm/v1/attestations/@openai%2fcodex@${packageVersion(version, target)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
  if (!response.ok || !response.body) throw new Error(`Codex provenance unavailable (HTTP ${response.status})`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('Oversize Codex provenance');
    chunks.push(chunk);
  }
  const records = JSON.parse(Buffer.concat(chunks).toString('utf8')).attestations;
  return records.find((r: { predicateType: string }) => r.predicateType === PROVENANCE)?.bundle;
}

function verifyPair(bundles: Record<string, unknown>, version: string, platform: string): Record<string, string> {
  return { launcher: verifyCodexBundle(bundles.launcher, version, 'launcher'), [platform]: verifyCodexBundle(bundles[platform], version, platform) };
}

export async function fetchCodexPins(folder: string, version: string, platform: string): Promise<Record<string, string>> {
  const [launcher, native] = await Promise.all([fetchBundle(version, 'launcher'), fetchBundle(version, platform)]);
  const bundles = { launcher, [platform]: native };
  const pins = verifyPair(bundles, version, platform);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(folder, RECORD), JSON.stringify(bundles), { mode: 0o600, flag: 'wx' });
  return pins;
}

export function readCodexPins(folder: string, version: string, platform: string): Record<string, string> {
  const file = path.join(folder, RECORD);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 2 * MAX_BYTES) throw new Error('Invalid cached Codex provenance');
  return verifyPair(JSON.parse(fs.readFileSync(file, 'utf8')), version, platform);
}
