// Which links to a pull request are drawn as its pill, and what it says: a
// link whose words name the PR ("#72", "PR #72", "Timer confirmation #72").
// One whose words are part of a sentence stays a link. The Mac's rules
// (PrName in desktop/core/src/pull_requests.rs), kept the same by
// shared/cases/pr-names.json.

export type PrRef = { owner: string; repo: string; number: number };
export type PrName = { label: string; words?: string };

/** The PR a link opens, whatever comes after its number, or undefined. */
export function parsePr(url: string): PrRef | undefined {
  const m = /^https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,10})(?=$|[/?#])/i.exec(url.trim());
  if (!m || m[1]!.startsWith('-') || m[2]!.startsWith('-') || Number(m[3]) === 0) return undefined;
  return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

/** Its own page: the one address its title and state are kept under. */
export const prUrl = (pr: PrRef): string => `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;

// The longest name of a link's own a pill shows; a longer one stays a link.
const NAME_ROOM = 40;

// Words that lead up to a PR's number in a sentence, so the words before it
// aren't its name: "fixed in #72", "the open PR #72".
const LEADS_TO_A_NUMBER = new Set('a after and as at before by for from in into is of on or per pr prs pull request see than the to via was with'.split(' '));

/** The PR as the link's words name it, or undefined when they're part of a sentence. */
function prName(words: string, pr: PrRef): PrName | undefined {
  words = words.trim();
  const number = `#${pr.number}`;
  const address = parsePr(words) ?? parsePr(`https://${words}`);
  if (address && prUrl(address) === prUrl(pr)) return { label: `${pr.repo}${number}` };
  const said = /^(?:pull request|pr) (.*)$/i.exec(words)?.[1]?.trim();
  if (said === number || said === String(pr.number)) return { label: number };
  if (!words.endsWith(number)) return undefined;
  const before = words.slice(0, -number.length);
  if (!before) return { label: number };
  if ([pr.repo, `${pr.owner}/${pr.repo}`].some((r) => r.toLowerCase() === before.toLowerCase())) return { label: words };
  if (!before.endsWith(' ')) return undefined;
  const name = before.trim();
  const last = name.split(' ').at(-1)!.toLowerCase();
  if (!name.includes(' ') || [...name].length > NAME_ROOM || LEADS_TO_A_NUMBER.has(last) || /[:,(\-\u2013\u2014]$/.test(last)) return undefined;
  return { label: number, words: name };
}

/** The first few words of a title, with an ellipsis when some are left off. */
function shortTitle(title: string): string {
  const room = 22;
  title = title.trim();
  if ([...title].length <= room) return title;
  let out = '';
  for (const word of title.split(/\s+/)) {
    const more = out ? `${out} ${word}` : word;
    if ([...more].length > room) break;
    out = more;
  }
  return `${out || [...title].slice(0, room).join('')}…`;
}

/** What a link's pill says, with GitHub's title once it's known, or undefined for a link that stays one. */
export function pillName(words: string, href: string, title?: string): PrName | undefined {
  const pr = parsePr(href);
  const name = pr && prName(words, pr);
  return name && !name.words && title ? { ...name, words: shortTitle(title) } : name;
}
