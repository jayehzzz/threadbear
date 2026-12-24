// A pull request a message names, as the Mac's pill (desktop/gpui/src/pr_pills.rs):
// a solid tab in its state's colour, its number, then its title. The tab
// tells it from a task with the same number (Mike, 22 Dec 2026).
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import * as Icon from './icons';
import { OutLink } from './link-confirm';
import type { PrFacts } from './pr-facts';
import { parsePr, pillName, prUrl } from './pr-name';

/** What's known of the page's PRs. None on a shared page: its readers have no Mac to ask. */
export const PrFactsContext = createContext<PrFacts | undefined>(undefined);

const never = () => () => {};

/** Whether a link's words name its PR, so its pill can stand in for them. */
export function namesPr(words: string, href: string): boolean {
  return pillName(words, href) !== undefined;
}

export function PrPill({ href, words }: { href: string; words: string }) {
  const facts = useContext(PrFactsContext);
  const url = prUrl(parsePr(href)!);
  const fact = useSyncExternalStore(facts?.subscribe ?? never, useCallback(() => facts?.get(url), [facts, url]));
  useEffect(() => {
    if (!facts) return;
    const want = () => document.hidden || facts.want(url);
    want();
    document.addEventListener('visibilitychange', want);
    return () => document.removeEventListener('visibilitychange', want);
  }, [facts, url]);
  const name = pillName(words, href, fact?.title)!;
  const state = fact && fact.state[0]!.toUpperCase() + fact.state.slice(1);
  return (
    <OutLink className={fact ? `pr-pill pr-${fact.state}` : 'pr-pill'} href={href} title={[`${name.label} ${fact?.title ?? name.words ?? ''}`.trim(), state].filter(Boolean).join(' · ')}>
      <span className="pr-tab">
        <Icon.PullRequest />
      </span>
      <span>{name.label}</span>
      {name.words ? <span className="pr-words">{name.words}</span> : null}
    </OutLink>
  );
}
