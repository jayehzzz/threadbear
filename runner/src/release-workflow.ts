// Trusted-main release coordinator. No candidate code runs until its exact
// annotated tag has verified against main's current key and revocation lists.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { splitSignedTag, sshVerified } from "./upstream.ts";
import { keysIn, keyFilesHash, signedWithCert, signatureCert, REVOKED_FILE, SIGNERS_FILE } from "./release-keys.ts";

export async function verifyRelease(
  remote: string,
  tag: string,
): Promise<{ tag: string; tagOid: string; commit: string; main: string }> {
  if (!/^release\/\d{4}-\d{2}-\d{2}$/.test(tag))
    throw new Error("Expected release/YYYY-MM-DD");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-release-workflow-"));
  // A fresh repository, no caller Git configuration, hooks, replacements, grafts
  // or attributes. This process fetches objects; it never checks candidate code out.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: dir,
    TMP: dir,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(dir, "no-config"),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "fetch.fsckObjects=true",
        ...args,
      ],
      { env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
    );
  try {
    git("init", "--bare", "--quiet");
    git(
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      remote,
      "+refs/heads/main:refs/incoming/main",
      `+refs/tags/${tag}:refs/incoming/tag`,
    );
    const tagOid = git("rev-parse", "--verify", "refs/incoming/tag")
      .toString()
      .trim();
    if (git("cat-file", "-t", tagOid).toString().trim() !== "tag")
      throw new Error("Release must be an annotated signed tag");
    const size = Number(git("cat-file", "-s", tagOid).toString());
    if (!(size > 0 && size <= 128 * 1024))
      throw new Error("Release tag is too large");
    const signed = splitSignedTag(git("cat-file", "tag", tagOid), tag);
    if (!signed)
      throw new Error("Release tag name, payload or SSH signature is invalid");
    const main = git("rev-parse", "--verify", "refs/incoming/main^{commit}")
      .toString()
      .trim();
    git("merge-base", "--is-ancestor", signed.commit, main);
    const signers = git("show", `${main}:${SIGNERS_FILE}`).toString();
    const revoked = git("show", `${main}:${REVOKED_FILE}`).toString();
    if (!keysIn(signers).length) throw new Error("Main pins no release key");
    const signerFile = path.join(dir, "signers");
    const revokeFile = path.join(dir, "revoked");
    fs.writeFileSync(signerFile, signers, { mode: 0o600 });
    fs.writeFileSync(revokeFile, keysIn(revoked).join("\n") + "\n", {
      mode: 0o600,
    });
    // A revoked weekly key is refused independently of its certificate authority.
    fs.copyFileSync(revokeFile, `${revokeFile}-weekly`);
    if (
      !(await sshVerified(
        signed,
        signerFile,
        keysIn(revoked).length ? revokeFile : undefined,
      ))
    )
      throw new Error("Release signature is not trusted by current main");
    if (signedWithCert(signed.signature)) {
      const candidateSigners = git('show', `${signed.commit}:${SIGNERS_FILE}`).toString();
      const hasRevocations = git('ls-tree', '--name-only', signed.commit, '--', REVOKED_FILE).toString().trim() === REVOKED_FILE;
      const candidateRevoked = hasRevocations ? git('show', `${signed.commit}:${REVOKED_FILE}`).toString() : '';
      if (signatureCert(signed.signature)?.keys !== keyFilesHash(candidateSigners, candidateRevoked)) throw new Error('Weekly release key did not authorize these key files');
    }
    return { tag, tagOid, commit: signed.commit, main };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
    throw new Error("Missing repository");
  if (
    process.env.GITHUB_REF !== "refs/heads/main" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch"
  )
    throw new Error("Releases run from a dispatch on main only");
  const tag = process.env.RELEASE_TAG ?? "";
  const result = await verifyRelease(`https://github.com/${repo}.git`, tag);
  if (!process.env.GITHUB_OUTPUT) throw new Error("Missing workflow output");
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(result)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}
