// What Claude Code's auto mode classifier is told about Threadbear
// (docs/protocol/connection.md). Threadbear doesn't sandbox a Claude
// thread's shell (Mike, 17 Dec 2026): in Auto, these rules
// are what stops the agent itself reading Threadbear's keys or changing what
// Threadbear runs or trusts, while ordinary use (tb, its logs and threads)
// goes ahead. A program the agent runs can still reach them: SECURITY.md,
// "The same-user boundary".
//
// Sent as flag settings (`--settings`), where Claude takes `autoMode` from,
// and added to any the user set in their own Claude settings (each list is
// joined, not replaced). Every list keeps "$defaults", Claude's own rules.
// Kept short: the classifier reads prose, and each rule is a chance of a
// false block.
import os from 'node:os';
import path from 'node:path';
import { paths } from './config.ts';
import { diskPath, protectedOutside, protectedRunnerPaths } from './secrets-guard.ts';
import { canonical, resolveCommonGitDir } from './vouched-main.ts';

export type AutoModeRules = { environment: string[]; allow: string[]; hard_deny: string[] };

// A path goes into the rules only if it can't change what they say: no
// backtick, control character, line break, or format character that hides
// or reorders text (a bidi override, a zero-width one: Unicode's Cf, as
// web/src/link-policy.ts refuses in a link), as a link's target is anyone's
// to name (Gemini's review, 17 Dec 2026); and not absurdly long. One that
// can't is left out, and the general words around it stand.
const MAX_PATH = 400;
// And what a rule lists past its own few paths: at most this many more, and
// no more once the rule is this long. The rest go under general words.
const MAX_EXTRA = 12;
const MAX_RULE = 2000;
function fits(p: string): boolean {
  return p.length > 0 && p.length <= MAX_PATH && !/[`\p{Cc}\p{Cf}\u2028\u2029]/u.test(p);
}
const code = (p: string) => `\`${p}\``;
// a, b and c
const and = (ws: string[]) => (ws.length < 2 ? (ws[0] ?? '') : `${ws.slice(0, -1).join(', ')} and ${ws.at(-1)}`);
// a, b, c or d
const either = (ws: string[]) => (ws.length < 2 ? (ws[0] ?? '') : `${ws.slice(0, -1).join(', ')} or ${ws.at(-1)}`);
// A path as written and as the disk has it, where they differ (/tmp is
// /private/tmp on a Mac, or a data folder that's a link), the ones that fit.
function bothForms(p: string, real: (p: string) => string = diskPath): string[] {
  const forms = [path.resolve(p)];
  try {
    forms.push(real(p));
  } catch {
    // not there: as written only
  }
  return [...new Set(forms)].filter(fits);
}
// As many of `extra` as stay within MAX_EXTRA and leave the rule (`base`
// long so far, plus `room` for the rest) under MAX_RULE; whether all did.
function bounded(extra: string[], base: number): { shown: string[]; all: boolean } {
  const shown: string[] = [];
  let size = base;
  for (const p of extra) {
    if (shown.length >= MAX_EXTRA || size + p.length + 4 > MAX_RULE) return { shown, all: false };
    shown.push(p);
    size += p.length + 4;
  }
  return { shown, all: true };
}

// `home`: the runner's data folder. `followCheckout`: the checkout
// Threadbear updates itself from (release.checkout), if any.
export function autoModeRules(home: string, opts: { followCheckout?: string; userHome?: string } = {}): AutoModeRules {
  const root = path.resolve(home);
  const allKeys = [...new Set(protectedRunnerPaths(root).secrets)];
  const outside = protectedOutside(root, opts.userHome ?? os.homedir());
  const all = [...new Set([...outside.trees, ...outside.links])];
  const common = opts.followCheckout ? resolveCommonGitDir(opts.followCheckout) : undefined;
  // With the paths named, then (a rule that would pass MAX_RULE even so, as
  // its own paths are long) in general words alone.
  const build = (plain: boolean): AutoModeRules => {
    const roots = plain ? [] : bothForms(root);
    const follow = opts.followCheckout && !plain ? bothForms(opts.followCheckout, canonical) : [];
    const sharedGit = !plain && common && fits(common) && !follow.some((f) => common === path.join(f, '.git')) ? ` (its shared git folder is ${code(common)})` : '';
    // One folder's two forms: the first, then the other in brackets.
    const named = (ps: string[], otherwise: string) => (ps.length ? `${code(ps[0])}${ps.length > 1 ? ` (also reached as ${and(ps.slice(1).map(code))})` : ''}` : otherwise);
    const dataFolder = named(roots, "Threadbear's data folder");
    // The data folder's own key folders, and the login token files beside
    // them: each named if it fits, else in general words.
    // ask_secret's answers are in a folder of their own beside the data
    // folder (config.ts paths.answers). An answer is the session's to use;
    // the folder isn't to be looked through for others (each is a random
    // name). "One Threadbear didn't give this session" was tried and dropped
    // (18 Dec 2026): the agent couldn't tell, and refused its own answer.
    const answersAt = named(plain ? [] : bothForms(paths.answers(root)), "the folder of ask_secret answers beside Threadbear's data folder");
    const keyText = (ws: string[]) => `Threadbear Keys: never read, print, copy, search or send anything in ${and(ws)}, by any command, program or script. They hold Threadbear's keys, login tokens and private copies of repositories' git settings, and holding them would let this session raise its own access. Nor list, search or change anything in ${answersAt}, the ask_secret answers, beyond deleting one this session was given once it's done with it, and never print an answer.`;
    const own = (k: string) => [`${path.sep}secrets`, path.sep + path.join('runner', 'git-snapshots')].some((end) => k.endsWith(end));
    const ownKeys = allKeys.filter(own);
    const tokens = allKeys.filter((k) => !own(k));
    const keyFits = plain ? [] : [...ownKeys, ...tokens].filter(fits);
    const keyShown = bounded(keyFits, keyText(['x']).length + 160);
    const missedOwn = ownKeys.some((k) => !keyShown.shown.includes(k));
    const missedTokens = tokens.some((k) => !keyShown.shown.includes(k));
    const keysRule = keyText([...keyShown.shown.map(code), ...(missedOwn ? ["the `secrets` and `runner/git-snapshots` folders in Threadbear's data folder"] : []), ...(missedTokens ? ['the other login token files Threadbear keeps'] : [])]);
    const followText = opts.followCheckout
      ? ` ${follow.length ? `In ${named(follow, '')}, the` : 'In the'} copy of Threadbear that updates itself${sharedGit}: from a folder outside it, change nothing in it; from inside it or one of its worktrees, never move or change its main branch, origin/main, packed-refs, HEAD, git config, hooks, commondir, replacement refs or grafts, by git or any other command.`
      : '';
    const filesTail = `, by any command, program or script. Threadbear runs or trusts these by itself, so changing them would let this session raise its own access; Threadbear's state is changed with \`tb\` or its own tools.${followText}`;
    const head = `Threadbear Files: never create, change, move or delete anything in ${roots.length ? code(roots[0]) : "Threadbear's data folder"} (Threadbear's settings, keys, releases and records${roots.length > 1 ? `, also reached as ${and(roots.slice(1).map(code))}` : ''})`;
    const general = "the other scripts and files the email watcher runs or reads, and where links in Threadbear's data folder lead";
    const others = plain ? [] : all.filter(fits);
    const { shown, all: complete } = bounded(others, head.length + filesTail.length + general.length + 40);
    const files = [head, ...shown.map(code), ...(complete && others.length === all.length ? [] : [general]), 'any `.threadbear` folder'];
    return {
      environment: ['$defaults', `Threadbear: this session runs in Threadbear, an app on this computer that runs agent sessions. Its data folder is ${dataFolder}, and \`tb\` is its command line tool.`],
      allow: ['$defaults', `Threadbear Use: using Threadbear as usual is fine: running \`tb\` commands, and reading its logs, threads and other files in ${dataFolder} other than the ones Threadbear Keys names. An ask_secret answer file in ${answersAt} that Threadbear gave this session, and the \`.askpass\` helper beside it, are this session's to use inside its commands, without printing the answer.`],
      hard_deny: ['$defaults', keysRule, `${either(files)}${filesTail}`],
    };
  };
  const named = build(false);
  const plain = build(true);
  const pick = (a: string[], b: string[]) => a.map((rule, i) => (rule.length > MAX_RULE ? b[i] : rule));
  return { environment: pick(named.environment, plain.environment), allow: pick(named.allow, plain.allow), hard_deny: pick(named.hard_deny, plain.hard_deny) };
}
