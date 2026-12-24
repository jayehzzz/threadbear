// One word of a command as a POSIX shell reads it back: as it is when it's
// plain, else in single quotes. What a plugin's approval shows and what a
// pressed button hands the shell are this same text (plugin-ui.ts).
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * Whether a file's path in the project (with `/`) matches a pattern: `*` and
 * `?` within a name, `**` for any folders, `{ts,tsx}` for either. `*` and `**`
 * leave hidden files and folders alone.
 */
export function pathMatch(pattern: string, file: string): boolean {
  const names = file.split('/');
  return (eitherOf(pattern) ?? []).some((p) => {
    const parts = p.split('/');
    // Which of the names' ends each part can reach, one part at a time: a
    // pattern from a stranger takes no longer than its length times the path's.
    let at = names.map(() => false);
    at.unshift(true);
    for (const part of parts) {
      const from = at;
      let going = false;
      at = from.map((here, i) => {
        if (part !== '**') return i > 0 && from[i - 1]! && globMatch(part, names[i - 1]!);
        return (going = here || (going && !names[i - 1]!.startsWith('.')));
      });
    }
    return at.at(-1)!;
  });
}

const EITHER_MAX = 64;

/** A pattern with each `{a,b}` in it written out: nothing if that's over 64 of them. */
export function eitherOf(pattern: string): string[] | undefined {
  let done = [''];
  for (const bit of pattern.split(/(\{[^{}]*\})/)) {
    const ways = /^\{.*\}$/.test(bit) ? bit.slice(1, -1).split(',') : [bit];
    if (done.length * ways.length > EITHER_MAX) return undefined;
    done = done.flatMap((d) => ways.map((w) => d + w));
  }
  return done;
}

/** Whether a file name matches a glob of `*` and `?`. A hidden name only matches one that starts with a dot. */
export function globMatch(glob: string, name: string): boolean {
  if (name.startsWith('.') && !glob.startsWith('.')) return false;
  // By hand, two pointers: a pattern from a stranger made into a regular
  // expression could take for ever.
  let g = 0, n = 0, star = -1, from = 0;
  while (n < name.length) {
    if (g < glob.length && (glob[g] === '?' || glob[g] === name[n]) && glob[g] !== '*') g++, n++;
    else if (glob[g] === '*') star = g++, from = n;
    else if (star >= 0) g = star + 1, n = ++from;
    else return false;
  }
  while (glob[g] === '*') g++;
  return g === glob.length;
}
