// Where `tb archive build --keep` puts a build's segments: looked at on the
// main thread before a build starts (archive-search.ts), and again in the
// index worker just before the files go in (archive-build.ts), so a folder
// loosened or replaced meanwhile is refused too. No SQLite here: the main
// thread loads it.
import fs from 'node:fs';

/**
 * A `--keep` folder: made 0700 if new; one that isn't a folder, can't be
 * made, or (where there are modes) others can open is refused, saying why.
 */
export function keepFolder(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} isn't a folder`);
  if (process.platform !== 'win32' && st.mode & 0o077) throw new Error(`${dir} can be opened by others (mode ${(st.mode & 0o777).toString(8)}); make it 0700 first`);
}
