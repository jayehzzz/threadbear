// The installation wrapper must require an independent publisher verification
// for both the archive and its source manifest before trusting either's data.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../helpers/tmp.ts";

const script = fileURLToPath(
  new URL("../../../scripts/verify-mac-archive.sh", import.meta.url),
);
const commit = "a".repeat(40);
const sha = (file: string) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test(
  "the Mac installer rejects swapped assets, wrong publisher identity and another source revision",
  { skip: process.platform === "win32" },
  () => {
    const dir = tmpDir("tb-mac-archive-");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const archive = path.join(dir, "threadbear-mac-arm64.zip");
    const manifest = path.join(dir, "threadbear-mac-arm64.provenance.json");
    fs.writeFileSync(archive, "approved archive");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        tag: "release/2026-11-30",
        tagOid: "b".repeat(40),
        commit,
        sha256: sha(archive),
      }),
    );
    fs.writeFileSync(
      path.join(dir, "threadbear-mac-arm64.sigstore.jsonl"),
      "untrusted transport",
    );
    // gh owns Sigstore cryptography. This stand-in represents its independent
    // root and lets the wrapper test substitution without a live workflow run.
    const approved = { [archive]: sha(archive), [manifest]: sha(manifest) };
    const gh = path.join(bin, "gh");
    fs.writeFileSync(
      gh,
      `#!${process.execPath}\nconst fs=require('fs'),crypto=require('crypto');\nconst a=process.argv.slice(2);\nconst must=['--repo','mikecann/threadbear','--signer-workflow','mikecann/threadbear/.github/workflows/mac-release.yml','--source-ref','refs/heads/main','--deny-self-hosted-runners'];\nif(must.some(x=>!a.includes(x))||process.env.WRONG_PUBLISHER)process.exit(1);\nconst roots=JSON.parse(process.env.TRUSTED_DIGESTS);\nif(crypto.createHash('sha256').update(fs.readFileSync(a[2])).digest('hex')!==roots[a[2]])process.exit(1);\n`,
      { mode: 0o755 },
    );
    const run = (expected = commit, extra: Record<string, string> = {}) =>
      spawnSync("/bin/bash", [script, archive, expected], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TRUSTED_DIGESTS: JSON.stringify(approved),
          ...extra,
        },
      });
    assert.equal(run().status, 0);
  assert.equal(run("").status, 1, "an expected source commit is mandatory");
    assert.equal(
      run("c".repeat(40)).status,
      1,
      "another valid release cannot satisfy an expected commit",
    );
    assert.equal(run(commit, { WRONG_PUBLISHER: "1" }).status, 1);
    fs.writeFileSync(archive, "attacker archive");
    fs.writeFileSync(
      path.join(dir, "threadbear-mac-arm64.sha256"),
      `${sha(archive)}  threadbear-mac-arm64.zip\n`,
    );
    assert.equal(
      run().status,
      1,
      "replacing both colocated assets cannot forge the independent signature",
    );
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        tag: "release/2026-11-30",
        tagOid: "b".repeat(40),
        commit,
        sha256: sha(archive),
      }),
    );
    assert.equal(
      run().status,
      1,
      "replacing source provenance cannot forge its signature either",
    );
  },
);
