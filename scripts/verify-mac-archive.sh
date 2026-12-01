#!/bin/bash
# Run from a trusted source checkout, before opening a downloaded Mac bundle.
# The Sigstore root is gh's trust store, never a key from the release assets.
set -euo pipefail
archive="${1:?Usage: verify-mac-archive.sh /path/to/threadbear-mac-arm64.zip <expected-commit>}"
expected="${2:?Pass the source commit your runner verified for this release}"
[[ "$expected" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a verified 40-digit commit." >&2; exit 1; }
dir="$(cd "$(dirname "$archive")" && pwd)"
archive="$dir/$(basename "$archive")"
bundle="$dir/threadbear-mac-arm64.sigstore.jsonl"
manifest="$dir/threadbear-mac-arm64.provenance.json"
for subject in "$archive" "$manifest"; do
  gh attestation verify "$subject" --bundle "$bundle" \
    --repo mikecann/threadbear \
    --signer-workflow mikecann/threadbear/.github/workflows/mac-release.yml \
    --source-ref refs/heads/main --deny-self-hosted-runners
 done
python3 -I - "$archive" "$manifest" "$expected" <<'PY'
import hashlib, json, re, sys
archive, manifest, expected = sys.argv[1:]
with open(manifest) as f:
    proof = json.load(f)
with open(archive, 'rb') as f:
    h = hashlib.sha256()
    for chunk in iter(lambda: f.read(1024 * 1024), b''):
        h.update(chunk)
    digest = h.hexdigest()
if proof.get('sha256') != digest:
    raise SystemExit('Archive does not match its authenticated source manifest')
if not re.fullmatch(r'release/\d{4}-\d{2}-\d{2}', proof.get('tag', '')) or not re.fullmatch(r'[0-9a-f]{40}', proof.get('commit', '')) or not re.fullmatch(r'[0-9a-f]{40}', proof.get('tagOid', '')):
    raise SystemExit('Authenticated source manifest is malformed')
if expected and proof['commit'] != expected:
    raise SystemExit('Archive was built from another source commit')
print('Verified archive from', proof['tag'], 'at', proof['commit'])
PY
