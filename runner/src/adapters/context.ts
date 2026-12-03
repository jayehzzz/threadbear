// What a normaliser may do with files: read the files a tool touched (for
// diffs), and save images and big output into the thread's folder. Shared by
// the Claude and Codex normalisers; pure apart from these helpers, each can
// be tested by feeding recorded CLI output through it.
import fs from 'node:fs';
import path from 'node:path';
import type { ImageRef } from '../protocol.ts';
import { LIMITS } from '../protocol.ts';
import { copyImageFileInto, saveBase64Image, saveDataUrl } from '../media.ts';
import { safeEnd } from '../safe-cut.ts';
import { ToolImageQuota, type ToolImageLimits } from '../tool-image-quota.ts';
import { isRunnerSecret, readRegular } from '../fsutil.ts';

export type NormalizerContext = {
  cwd: string;
  // Upper bound for serialized local image/blob paths, for side-effect-free
  // transcript preflight. File names here are ASCII and filesystem bounded.
  savedPathBudget?: number;
  imageScope?: string;
  readFile(p: string): string | null;
  saveImage(data: string, mediaType: string, hint: string): ImageRef;
  saveBlob(itemId: string, text: string): string;
  // Copies a file the CLI saved big output to into the thread, so it
  // outlives the CLI's own cleanup. Returns the copy's path.
  copyBlob(itemId: string, src: string): string | null;
  // Copies an image file the CLI saved or looked at (a generated image, a
  // local image it viewed) into the thread's media folder. Null when it
  // can't be read as an image.
  copyImage?(src: string, hint: string): ImageRef | null;
  // Saves a data: URL image into the media folder. Null when it isn't one.
  saveDataUrl?(url: string, hint: string): ImageRef | null;
  beginTurn?(): void;
};

// Biggest CLI output file copied into blobs/.
const MAX_BLOB_COPY = 64 * 1024 * 1024;

// Whether src is output the Claude CLI saved for a big tool result: a file
// in a tool-results folder under the login's projects/ (configDir). The
// runner has no sandbox, so a copy from anywhere else could put a file the
// thread's shell may not read (the runner's secrets) where it can (R15).
export function cliSavedOutput(src: string, configDir: string): string | null {
  try {
    const real = fs.realpathSync(src);
    const projects = fs.realpathSync(path.join(configDir, 'projects')) + path.sep;
    // The CLI may name it with another case (a drive letter) on a disk that
    // doesn't care.
    const fold = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
    return fold(real).startsWith(fold(projects)) && path.basename(path.dirname(real)) === 'tool-results' ? real : null;
  } catch {
    return null;
  }
}

// cliConfigDir: the Claude login's folder, the only place copyBlob copies
// from (cliSavedOutput); without one it copies nothing. Only a live CLI's
// own results: a sub-agent's transcript there is a file an agent can write,
// naming any file it likes (Gemini's review).
export function fileContext(cwd: string, mediaDir: string, blobsDir: string, imageLimits?: ToolImageLimits, cliConfigDir?: string): NormalizerContext {
  const quota = new ToolImageQuota(mediaDir, imageLimits);
  const imageOptions = { maxBytes: quota.limits.imageBytes, reserve: (bytes: number) => quota.reserve(bytes) };
  return {
    cwd,
    imageScope: mediaDir,
    savedPathBudget: Math.max(Buffer.byteLength(JSON.stringify(mediaDir)), Buffer.byteLength(JSON.stringify(blobsDir))) + 1024,
    beginTurn: () => quota.beginTurn(),
    readFile(p) {
      try {
        // The agent's path: not blocking on a named pipe swapped in (R15).
        return readRegular(path.isAbsolute(p) ? p : path.join(cwd, p), 4 * 1024 * 1024)?.toString('utf8') ?? null;
      } catch {
        return null;
      }
    },
    saveImage: (data, mediaType, hint) => saveBase64Image(mediaDir, data, mediaType, hint, imageOptions),
    copyImage: (src, hint) => copyImageFileInto(mediaDir, src, hint, imageOptions),
    saveDataUrl: (url, hint) => saveDataUrl(mediaDir, url, hint, imageOptions),
    saveBlob(itemId, text) {
      fs.mkdirSync(blobsDir, { recursive: true });
      const file = path.join(blobsDir, `${itemId.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`);
      fs.writeFileSync(file, text);
      return file;
    },
    copyBlob(itemId, src) {
      const real = cliConfigDir ? cliSavedOutput(src, cliConfigDir) : null;
      if (!real) return null;
      // Read from what was opened, not the name again: no link at the end,
      // no named pipe (which would block the runner), and not a hard link
      // to a file elsewhere.
      let fd: number | undefined;
      try {
        fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BLOB_COPY || isRunnerSecret(st)) return null;
        fs.mkdirSync(blobsDir, { recursive: true });
        const file = path.join(blobsDir, `${itemId.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`);
        copyFd(fd, file, st.size);
        return file;
      } catch {
        return null;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
  };
}

// Copies at most size bytes (what fstat said) from an open file to dest.
function copyFd(fd: number, dest: string, size: number): void {
  const out = fs.openSync(dest, 'w');
  try {
    const buf = Buffer.allocUnsafe(Math.min(size, 1024 * 1024) || 1);
    for (let done = 0; done < size; ) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - done), null);
      if (n <= 0) break;
      for (let put = 0; put < n; ) put += fs.writeSync(out, buf, put, n - put);
      done += n;
    }
  } finally {
    fs.closeSync(out);
  }
}

// A tool result's text cut to the protocol's 64 KB, with the whole of it
// saved to a blob when it's longer.
export function truncateResultText(text: string, itemId: string, ctx: NormalizerContext): { text: string; truncated: boolean; blobPath?: string } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= LIMITS.toolResultText) return { text, truncated: false };
  let blobPath: string | undefined;
  try {
    blobPath = ctx.saveBlob(itemId, text);
  } catch {
    blobPath = undefined;
  }
  // Back up over UTF-8 continuation bytes so the cut never splits a character.
  let end = LIMITS.toolResultText;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const bytesCut = buf.subarray(0, end).toString('utf8');
  const cut = bytesCut.slice(0, safeEnd(text, bytesCut.length));
  return blobPath ? { text: cut, truncated: true, blobPath } : { text: cut, truncated: true };
}
