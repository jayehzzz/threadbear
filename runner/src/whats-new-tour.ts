// A signed release tells us what came from upstream, not what the fork
// kept. Only the bring-in thread can narrow the tour down to those cards.
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppBuild } from './app-restarts.ts';
import { CHANGELOG_SITES, fetchFeed, readFeed } from './changelog.ts';
import type { ReleaseJson } from './release.ts';
import { gitAsync, RELEASE_NAME, TAG_PREFIX, type Upstream } from './upstream.ts';
import { releaseTreeAtAsync } from './update.ts';

const SITE = CHANGELOG_SITES['github.com/mikecann/threadbear'];
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type Highlight = { kind: 'added' | 'changed' | 'fixed'; title: string; text: string; picture: string; video?: string };
export type ReleaseTour = { tag: string; link: string; offer: boolean; threadId?: string; highlights: Highlight[] };
type Receipt = { date: string; commit: string; threadId: string; pictures: string[] };
type Running = Pick<ReleaseJson, 'commit' | 'checkout' | 'dirty' | 'tree' | 'prefix'>;
type Options = { runner: Running; desktop: AppBuild; upstream: Upstream; publisher: boolean; get?: typeof fetchFeed };

// Use the ordinary changelog's text and media checks. An older unmarked
// card stays out, even if its feature happens to be on in this copy.
export function selectHighlights(feed: unknown, tag: string, pictures?: string[]): Highlight[] {
  const releases = (feed as { releases?: unknown } | null)?.releases;
  if (!Array.isArray(releases)) return [];
  const release = releases.find(r => TAG_PREFIX + r?.release === tag);
  if (!Array.isArray(release?.highlights)) return [];
  const highlights: Highlight[] = [];
  for (const h of release.highlights) {
    if (h?.audience !== 'public' || 'experiment' in h || 'experimental' in h || 'flag' in h || 'featureFlag' in h) continue;
    const one = { releases: [{ release: release.release, highlights: [h] }] };
    const card = readFeed(SITE, one, [tag])?.releases[0]?.highlights[0];
    if (!card || /experiment/i.test(card.title + ' ' + card.text)) continue;
    const { title, text, kind, picture } = card;
    if (pictures && !pictures.includes(path.basename(picture))) continue;
    const src = h.media.src;
    const video = card.clip && typeof src === 'string' && /^[a-z0-9][a-z0-9-]*\.mp4$/.test(src)
      ? SITE + '/media/changelog/' + release.release + '/' + src : undefined;
    highlights.push({ title, text, kind, picture, ...(video ? { video } : {}) });
    if (highlights.length === 6) break;
  }
  return highlights;
}

async function includesCommit(repo: string, commit: string, build: string): Promise<boolean> {
  if (build !== 'refs/heads/main' && !COMMIT.test(build)) return false;
  return gitAsync(repo, ['merge-base', '--is-ancestor', commit, build]).then(() => true, () => false);
}

// A desktop-only change never rebuilds the runner and vice versa.
async function running(options: Options, commit: string): Promise<boolean> {
  const { runner, desktop } = options;
  const repo = runner.checkout!;
  if (!(await includesCommit(repo, commit, runner.commit))
    && runner.tree !== await releaseTreeAtAsync(repo, runner.prefix ?? 'runner/', commit)) return false;
  return await includesCommit(repo, commit, desktop.commit)
    || desktop.tree === await gitAsync(repo, ['rev-parse', '--verify', commit + ':desktop']);
}

export async function findTour(options: Options): Promise<ReleaseTour | undefined> {
  const { runner, desktop, upstream, publisher, get = fetchFeed } = options;
  const repo = runner.checkout;
  if (!repo || runner.dirty || !runner.tree || !desktop.tree) return undefined;
  if (publisher) {
    // The daily illustrated entry usually lands hours after the tag.
    // Use the newest reviewed entry in main that has a signed release.
    const entries = await gitAsync(repo, ['ls-tree', '--name-only', 'refs/heads/main:site/changelog']);
    const dates = entries.split('\n').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(d => RELEASE_NAME.test(d));
    for (const date of dates.sort().reverse().slice(0, 20)) {
      const tag = TAG_PREFIX + date;
      const entry = await gitAsync(repo, ['cat-file', 'blob', 'refs/heads/main:site/changelog/' + date + '.json']);
      const highlights = selectHighlights({ releases: [JSON.parse(entry)] }, tag);
      if (!highlights.length) continue;
      const signed = await upstream.tourRelease(date, true);
      if (signed && await running(options, signed)) return { tag, link: SITE + '/changelog#' + date, highlights, offer: false };
    }
    return undefined;
  }
  const common = await gitAsync(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const file = path.join(common, 'threadbear-tour.json');
  const stat = await fs.lstat(file).catch(() => undefined);
  if (!stat?.isFile() || stat.size > 4096) return undefined;
  const receipt: Receipt = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!receipt || !RELEASE_NAME.test(receipt.date) || !COMMIT.test(receipt.commit) || !/^[a-f0-9-]{36}$/.test(receipt.threadId)
    || !Array.isArray(receipt.pictures) || !receipt.pictures.length || receipt.pictures.length > 6) return undefined;
  const { date, commit, threadId, pictures } = receipt;
  const signed = await upstream.tourRelease(date, false);
  if (!signed || !(await includesCommit(repo, signed, commit)) || !(await includesCommit(repo, commit, 'refs/heads/main'))
    || !(await running(options, commit))) return undefined;
  const tag = TAG_PREFIX + date;
  const highlights = selectHighlights(await get(SITE), tag, pictures);
  if (!highlights.length) return undefined;
  return { tag, link: SITE + '/changelog#' + date, highlights, threadId, offer: true };
}
