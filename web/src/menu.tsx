// A small button with a menu under it: the thread's ..., the sidebar's sort
// and filter, a Done card follow-up's ⋯. A <details>, so it opens with no
// state of its own; this adds what <details> doesn't do, closing on a click
// outside or Escape.
import { useCallback, useEffect, useRef, type ReactNode } from 'react';

// summaryClass: the button's look, an icon button unless said.
// float: the menu is placed on the page beside its button rather than inside
// what holds it, so a card that scrolls or clips (the Done card in the dock)
// doesn't cut it off; it opens above when there's no room below, keeps
// inside the window, and closes when the page under it scrolls.
export function Pop({ title, icon, lit, summaryClass = 'icon-btn', float, children }: {
  title: string;
  icon: ReactNode;
  lit?: boolean;
  summaryClass?: string;
  float?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => {
    if (ref.current) ref.current.open = false;
  };
  const place = useCallback(() => {
    const d = ref.current;
    const p = panel.current;
    const button = d?.firstElementChild;
    if (!float || !d || !p || !button) return;
    if (!d.open) {
      p.style.visibility = '';
      return;
    }
    const b = button.getBoundingClientRect();
    const margin = 8;
    const gap = 4;
    const w = p.offsetWidth;
    const h = p.offsetHeight;
    const left = Math.max(margin, Math.min(b.right - w, window.innerWidth - w - margin));
    const below = b.bottom + gap;
    const above = b.top - gap - h;
    const top = below + h <= window.innerHeight - margin || above < margin ? below : above;
    p.style.left = `${left}px`;
    p.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - h - margin))}px`;
    p.style.visibility = 'visible';
  }, [float]);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current) ref.current.open = false;
    };
    const onScroll = (e: Event) => {
      if (ref.current?.open && !panel.current?.contains(e.target as Node)) ref.current.open = false;
    };
    window.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    if (float) {
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', place);
    }
    return () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    };
  }, [float, place]);
  return (
    <details className="pop" ref={ref} onToggle={place}>
      <summary className={`${summaryClass} ${lit ? 'lit-btn' : ''}`} title={title} aria-label={title}>
        {icon}
      </summary>
      <div ref={panel} className={`pop-panel menu ${float ? 'float' : ''}`}>
        {children(close)}
      </div>
    </details>
  );
}

// A menu row that's one of a set: its icon, its words, and a tick on the one
// in force.
// `toggle`: a switch of its own rather than one of a set.
// `tip`: its tooltip, when the words alone don't say enough.
export function MenuChoice({ icon, label, note, on, pick, toggle, tip, disabled }: { icon: ReactNode; label: string; note?: ReactNode; on: boolean; pick: () => void; toggle?: boolean; tip?: string; disabled?: boolean }) {
  return (
    <button className="menu-choice" role={toggle ? 'menuitemcheckbox' : 'menuitemradio'} aria-checked={on} title={tip ?? label} disabled={disabled} onClick={pick}>
      {icon}
      <span className="menu-label">{label}</span>
      {note !== undefined ? <span className="menu-note">{note}</span> : null}
      <span className="menu-tick">{on ? <Tick /> : null}</span>
    </button>
  );
}

// A menu row that does something once: its icon (a spinner while `busy`,
// taking no clicks), its words, and the tick column kept empty so it lines
// up with MenuChoice rows beside it. `disabled`: takes no clicks, no spinner.
export function MenuAction({ icon, label, title, busy, disabled, run }: { icon: ReactNode; label: string; title?: string; busy?: boolean; disabled?: boolean; run: () => void }) {
  return (
    <button className="menu-choice" role="menuitem" title={title ?? label} disabled={busy || disabled} aria-busy={busy} onClick={run}>
      {busy ? <span className="spinner" /> : icon}
      <span className="menu-label">{label}</span>
      <span className="menu-tick" />
    </button>
  );
}

function Tick() {
  return (
    <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m3 8.5 3.3 3.3L13 4.7" />
    </svg>
  );
}
