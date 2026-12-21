// A thread shared by link (/s/<slug>; docs/website.md, "Sharing"):
// read-only, for anyone, with its pictures. Uses the exact same Desktop
// transcript renderer (transcript-rows.tsx) as Mike's private web threads so
// public and private views look identical to Threadbear Desktop.
import { useEffect, useMemo, useRef, useState } from 'react';
import { BudgetedPicture } from './budgeted-picture';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useLiveQuery } from './live';
import { api } from '../../convex/_generated/api';
import { WorkingLine, type PageMessage, type Picture } from './messages';
import { TranscriptRows } from './transcript-rows';
import { CommandNote, useCommand } from './command-state';
import { empty, hasMore, nextBefore, pictures, rows, takeLive, takeOlder, type History } from './share-history';
import { fold, roughly, splitTurns } from './turns';
import { day, modelLabel, sentences } from './format';
import { readTheme, setTheme } from './theme';
import * as Icon from './icons';

// Big enough that most threads arrive whole: older rows are read once each
// (share-history.ts).
const FIRST_PAGE = 400;
const MORE = 200;
const SITE = 'https://threadbear.mikecann.app';

export function SharePage({ slug, token }: { slug: string; token: string | null }) {
  const convex = useConvex();
  const data = useLiveQuery(api.share.view, { slug, limit: FIRST_PAGE, ...(token ? { token } : {}) });
  const [shown, setShown] = useState<typeof data>(undefined);
  const [history, setHistory] = useState<History<Row, Pic>>(empty);
  const [loadingChunk, setLoadingChunk] = useState(false);
  const [took, setTook] = useState<typeof data>(undefined);
  if (data !== took) {
    setTook(data);
    if (data) {
      setShown(data);
      if (data.state === 'ok') setHistory((h) => takeLive(h, data));
    }
  }

  const more = () => {
    const before = nextBefore(history);
    if (before === undefined || loadingChunk) return;
    setLoadingChunk(true);
    convex
      .query(api.share.view, { slug, limit: MORE, beforeSeq: before, ...(token ? { token } : {}) })
      .then((chunk) => {
        if (chunk.state !== 'ok') return;
        setHistory((h) => takeOlder(h, chunk, before) ?? h);
      })
      .catch((e) => console.warn('could not load earlier messages', e))
      .finally(() => setLoadingChunk(false));
  };

  const all = useMemo(() => {
    if (shown?.state !== 'ok' || !history.live) return shown;
    return { ...shown, messages: rows(history), images: pictures(history), hasMore: hasMore(history) };
  }, [shown, history]);

  const title = shown?.state === 'ok' ? shown.title || 'Untitled' : undefined;
  useEffect(() => {
    document.title = title ? `${title} · Threadbear` : 'Threadbear';
  }, [title]);

  if (!shown) return <div className="pad muted">Loading…</div>;
  if (shown.state === 'gone') {
    return (
      <main className="signin">
        <img src="/icon.png" alt="" width={72} height={72} />
        <h1>This link doesn’t work</h1>
        <p className="muted">It may not be shared any more, or it has a new link now.</p>
      </main>
    );
  }
  return <SharedThread slug={slug} token={token} data={all as Shared} loading={data !== shown || loadingChunk} onMore={more} />;
}

type Row = Shared['messages'][number];
type Pic = Shared['images'][number];

type Shared = Extract<NonNullable<ReturnType<typeof useQuery<typeof api.share.view>>>, { state: 'ok' }>;

function SharedThread({ slug, token, data, loading, onMore }: { slug: string; token: string | null; data: Shared; loading: boolean; onMore: () => void }) {
  const messages = data.messages as PageMessage[];
  const items = useMemo(() => fold(messages, data.running), [messages, data.running]);
  const turns = useMemo(() => splitTurns(messages), [messages]);
  const askedCount = turns.filter((t) => t.starter).length;
  const worked = turns.reduce((n, t) => n + (t.ms ?? 0), 0);
  const openingSeq = data.hasMore ? undefined : messages.find((m) => m.role === 'user')?.seq;

  // After loading earlier messages, keep the top visible row anchored so the
  // transcript doesn't jump.
  const keep = useRef<{ rows: { seq: string; top: number }[]; first: number } | null>(null);
  useEffect(() => {
    const k = keep.current;
    if (!k || (messages[0]?.seq ?? Infinity) >= k.first) return;
    keep.current = null;
    for (const r of k.rows) {
      const el = document.querySelector(`[data-seq="${r.seq}"]`);
      if (!el) continue;
      window.scrollBy(0, el.getBoundingClientRect().top - r.top);
      return;
    }
  }, [messages]);

  const started = data.createdAt ?? messages[0]?.at;
  const model = modelLabel(data.provider, data.model);
  const headerMeta = [model, started ? day(started) : null].filter(Boolean).join(' · ');
  const footMeta = [
    askedCount ? `${askedCount} ${askedCount === 1 ? 'turn' : 'turns'}` : null,
    worked >= 60_000 ? `worked ${roughly(worked)}` : null,
    model,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="share-page">
      <header className="tb-header">
        <div className="tb-header-left">
          <img className="tb-brand-icon" src="/icon.png" alt="" width={18} height={18} />
          <h1 className="tb-title">{data.title || 'Untitled'}</h1>
          {headerMeta ? <span className="tb-header-meta">· {headerMeta}</span> : null}
        </div>
        <div className="tb-header-actions">
          <ThemeToggle />
          {data.manage && token ? (
            <ShareControl token={token} threadId={data.manage.threadId} share={{ access: data.manage.shared ? 'link' : 'off', slug }} onSharePage preview={previewOf(data.title, messages, data.images)} />
          ) : null}
          <CopyButton text={() => location.origin + location.pathname} label="Copy link" className="tb-pill-btn" />
        </div>
      </header>
      <main className="share-body">
        <div className="messages share-messages">
          {data.hasMore ? (
            <button
              type="button"
              className="btn earlier"
              disabled={loading}
              onClick={() => {
                const visible = [...document.querySelectorAll<HTMLElement>('.share-messages [data-seq]')]
                  .filter((el) => el.getBoundingClientRect().bottom > 38)
                  .slice(0, 5)
                  .map((el) => ({ seq: el.dataset.seq!, top: el.getBoundingClientRect().top }));
                keep.current = { rows: visible, first: messages[0]?.seq ?? Infinity };
                onMore();
              }}
            >
              {loading ? 'Loading…' : 'Load earlier messages'}
            </button>
          ) : null}
          <TranscriptRows
            items={items}
            messages={messages}
            pictures={data.images}
            busy={data.running}
            openingSeq={openingSeq}
            showWorkPictures
            showTurnDurations
            turnAnchors
          />
          {data.running ? <WorkingLine text={data.working} /> : null}
          <footer className="share-foot">
            <span>{footMeta}</span>
            <span>
              Made with <a href={SITE}>Threadbear</a>
            </span>
          </footer>
        </div>
      </main>
    </div>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(() => {
    const saved = readTheme();
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
    return typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : true;
  });
  const toggle = () => {
    const next = !dark;
    setDark(next);
    setTheme(next ? 'dark' : 'light');
  };
  return (
    <button type="button" className="tb-icon-btn" onClick={toggle} aria-label={dark ? 'Switch to light appearance' : 'Switch to dark appearance'} title={dark ? 'Switch to light appearance' : 'Switch to dark appearance'}>
      {dark ? <Icon.Sun /> : <Icon.Moon />}
    </button>
  );
}

function CopyButton({ text, label, className = 'btn' }: { text: () => string; label: string; className?: string }) {
  // In-app browsers can refuse the clipboard: say so, rather than nothing.
  const [copied, setCopied] = useState<'Copied' | "Couldn't copy">();
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        let said: 'Copied' | "Couldn't copy" = 'Copied';
        try {
          await navigator.clipboard.writeText(text());
        } catch {
          said = "Couldn't copy";
        }
        setCopied(said);
        setTimeout(() => setCopied(undefined), 1500);
      }}
    >
      <Icon.Link />
      {copied ?? label}
    </button>
  );
}

// What a link unfurls as (convex/http.ts): the title, the start of the
// last reply, the first picture.
export type Unfurl = { title: string; description: string; image?: string };

export function previewOf(title: string, messages: PageMessage[], images: Picture[]): Unfurl {
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.text.trim());
  const text = last ? sentences(last.text) : '';
  return { title: title || 'Untitled', description: text.length > 200 ? `${text.slice(0, 197)}…` : text, image: images[0]?.url };
}

// Mike's sharing controls, on his own thread page and on the shared page
// when he's signed in: a switch for sharing by link, the link to copy, how
// it unfurls, and a new link.
export function ShareControl({
  token,
  threadId,
  share,
  onSharePage,
  compact,
  preview,
}: {
  token: string;
  threadId: string;
  share?: { access: string; slug: string };
  onSharePage?: boolean;
  compact?: boolean;
  preview?: Unfurl;
}) {
  const send = useMutation(api.phone.share);
  const cmd = useCommand<'switch' | 'new'>(token);
  const shared = share?.access === 'link';
  const link = share ? `${location.origin}/s/${share.slug}` : undefined;
  const run = (access: 'off' | 'link', newLink?: boolean) => void cmd.run(() => send({ token, threadId, access, ...(newLink ? { newLink: true } : {}) }), newLink ? 'new' : 'switch');
  return (
    <details className="pop">
      <summary
        className={compact ? `tb-icon-btn share-icon-btn ${shared ? 'accent' : ''}` : `tb-pill-btn share-pill ${shared ? 'shared' : ''}`}
        title={shared ? 'Shared: anyone with the link can read it' : 'Share this thread on the web'}
        aria-label={shared ? 'Shared: anyone with the link can read it' : 'Share this thread on the web'}
      >
        {compact ? (
          <Icon.Share />
        ) : shared ? (
          <>
            <span className="live" />
            <span className="word">Shared</span>
          </>
        ) : (
          <>
            <Icon.Share />
            <span className="word">Share</span>
          </>
        )}
      </summary>
      <div className="pop-panel share-panel">
        <div className="row-line">
          <h3>Share with a link</h3>
          <button type="button" className={`switch ${shared ? 'on' : ''}`} role="switch" aria-checked={shared} aria-label="Share with a link" aria-busy={cmd.spinning} disabled={cmd.busy} onClick={() => run(shared ? 'off' : 'link')} />
        </div>
        <p>{shared ? 'Anyone with the link can read this thread, and new replies show up as they come in. No sign-in.' : 'Only you can see this thread.'}</p>
        {shared && link ? (
          <div className="share-link">
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Link" />
            <CopyButton text={() => link} label="Copy" className="btn primary" />
          </div>
        ) : null}
        {shared && preview ? (
          <>
            <div className="split" />
            <span className="label">How the link shows up in Slack, X or Messages</span>
            <div className="unfurl">
              <span className="site">
                <img src="/icon.png" alt="" width={16} height={16} /> Threadbear
              </span>
              <span className="t">{preview.title}</span>
              {preview.description ? <span className="d">{preview.description}</span> : null}
              {preview.image ? <BudgetedPicture src={preview.image} alt="" /> : null}
            </div>
          </>
        ) : null}
        {shared && !onSharePage ? (
          <div className="buttons">
            <button type="button" className="btn" disabled={cmd.busy} onClick={() => run('link', true)} title="The old link stops working">
              {(cmd.state.kind === 'sending' || cmd.state.kind === 'waiting') && cmd.state.payload === 'new' ? <span className="spinner" /> : null}
              New link
            </button>
          </div>
        ) : null}
        <CommandNote command={cmd} sending />
      </div>
    </details>
  );
}
