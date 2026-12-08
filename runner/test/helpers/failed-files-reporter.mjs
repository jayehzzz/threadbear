// A node:test reporter that writes the test files with a failure, one
// path per line, and nothing else. check.sh runs the unit tests with it
// beside the spec reporter, so it can run just those files again, one at
// a time, when the whole suite under load failed tests that time out on a
// busy machine (6 Nov: six real-process tests took 13 to 145 s while other
// threads built the app). Plain .mjs so node loads it without a loader.
const norm = (s) => String(s).replaceAll('\\', '/');
const fileItself = (d) => d?.nesting === 0 && d.entryFile === undefined && (d.line ?? 1) === 1 && (d.column ?? 1) === 1
  && typeof d.file === 'string' && d.name !== undefined && norm(d.file).endsWith(norm(d.name));

export default async function* failedFiles(source) {
  const files = new Set();
  // Before Node 24.22 a helper's test has no entryFile, only the helper as
  // its file: keep only files actually run (those with a file-level event or
  // an entryFile), and count a test file whose own test:complete failed.
  const run = new Set();
  for await (const event of source) {
    const d = event.data;
    if (event.type === 'test:complete' && fileItself(d)) {
      run.add(d.file);
      if (d.details?.passed === false) files.add(d.file);
    }
    // A file that fails to load or is killed reports a test:fail for the file
    // itself, with the same `file`, so it's caught here too. A test that a
    // helper the file imports defines has the helper as its `file`, and the
    // test file as `entryFile`: the test file is the one to run again.
    if (event.type === 'test:fail' && d?.file) {
      if (d.entryFile) {
        run.add(d.entryFile);
        files.add(d.entryFile);
      } else {
        if (fileItself(d)) run.add(d.file);
        files.add(d.file);
      }
    }
  }
  for (const f of files) if (run.size === 0 || run.has(f)) yield `${f}\n`;
}
