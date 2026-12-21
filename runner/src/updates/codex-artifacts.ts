import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CODEX_PINS } from './codex-pins.ts';
import type { Exec } from './exec.ts';
import { ARCHIVES, archiveAlgorithm, codexPackageDir } from './codex-integrity.ts';

export function pinnedCodexVersion(version: string, platform = `${process.platform}-${process.arch}`): boolean {
  return Object.hasOwn(CODEX_PINS, version) && Boolean(CODEX_PINS[version]?.launcher && CODEX_PINS[version]?.[platform]);
}

const windowsRoot = () => process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';

// The native binary's probes do not inherit runner keys, CLI credentials,
// loader flags or user configuration. The verified package never runs npm.
export function codexProbeEnv(folder: string): NodeJS.ProcessEnv {
  const home = path.join(folder, '.verify-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: process.platform === 'win32' ? path.win32.join(windowsRoot(), 'System32') : '/usr/bin:/bin', ...(process.platform === 'win32' ? { SystemRoot: windowsRoot() } : {}) };
}

export async function installCodexArtifacts(folder: string, version: string, exec: Exec, options: { platform?: string; fetch?: typeof fetch; pins?: typeof CODEX_PINS } = {}): Promise<void> {
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  const pins = (options.pins ?? CODEX_PINS)[version];
  if (!pins?.launcher || !pins[platform]) throw new Error(`Codex ${version} (${platform}) is not pinned in this runner release`);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const downloads: { chunks: Uint8Array[]; destination: string }[] = [];
  try {
    for (const target of ['launcher', platform]) {
      const name = `codex-npm-${target === 'launcher' ? '' : target + '-'}${version}.tgz`;
      const url = `https://github.com/openai/codex/releases/download/rust-v${version}/${name}`;
      const response = await (options.fetch ?? fetch)(url, { signal: AbortSignal.timeout(5 * 60_000) });
      if (!response.ok || !response.body) throw new Error(`Codex archive download failed: HTTP ${response.status}`);
      const hash = crypto.createHash(archiveAlgorithm(pins[target]));
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 256 * 1024 * 1024) throw new Error('Codex archive exceeds 256 MiB');
        const owned = Uint8Array.from(chunk);
        hash.update(owned);
        chunks.push(owned);
      }
      if (hash.digest('hex') !== pins[target]) throw new Error(`Codex ${name} failed the approved release digest`);
      // Kept beside the install: CodexIntegrity checks the extracted files
      // against these bytes, and these bytes against the pin, every time.
      fs.mkdirSync(path.join(folder, ARCHIVES), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(folder, ARCHIVES, `${target}.tgz`), Buffer.concat(chunks), { mode: 0o600 });
      downloads.push({ chunks, destination: path.join(folder, 'node_modules', codexPackageDir(target)) });
    }
    // Every byte is authenticated before an archive is extracted or any
    // downloaded program runs. These official archives have a package/ root.
    const tar = process.platform === 'win32' ? path.win32.join(windowsRoot(), 'System32', 'tar.exe') : fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : '/bin/tar';
    for (const { chunks, destination } of downloads) {
      fs.mkdirSync(destination, { recursive: true });
      const result = await exec(tar, ['-xzf', '-', '-C', destination, '--strip-components=1'], { cwd: folder, env: codexProbeEnv(folder), timeoutMs: 60_000, input: chunks });
      if (result.code !== 0) throw new Error(`Codex extraction failed: ${result.stderr}`);
    }
  } finally {
    downloads.length = 0;
  }
}
