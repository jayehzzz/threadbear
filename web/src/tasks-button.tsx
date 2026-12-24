// The rail's Tasks button (docs/protocol/task-workspace.md, "The Tasks
// badge"): its pills, and the right-click menu that picks which saved view
// each colour counts, as on the Mac: Red, Amber and Blue, then that colour's
// views and None. A pick goes back to the colours, which show it at once.
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { BADGE_COLORS, listSettledPills, readTaskViews, type BadgeColor, type BadgePill } from './task-views';
import { BADGE_LABELS, clearBadge, findBadgeHolder, getBadge, isSameList, setBadge } from './task-view-edit';
import { useOpen, useOutside, useViewEditing, type SavedViews } from './view-top';
import { MenuChoice } from './menu';
import * as Icon from './icons';

type Changed = { resets: number; views: ReadonlyMap<BadgeColor, string | undefined> };

// `source`: the synced views; without them (the Mac hasn't sent any, or runs
// a runner from before the pills) a right-click is the browser's own.
export function TasksButton({ pills, source, link }: { pills?: BadgePill[]; source?: Pick<SavedViews, 'list' | 'rev' | 'save'>; link: (pills?: BadgePill[]) => ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const menu = useOpen();
  const [picking, setPicking] = useState<BadgeColor>();
  const editing = useViewEditing(source);
  // The colours given from here, until the runner's counts are of the views
  // they went to. A list from elsewhere, or a refused save, forgets them.
  const [changed, setChanged] = useState<Changed>({ resets: 0, views: new Map() });
  const settled = changed.resets === editing.resets ? changed.views : new Map<BadgeColor, string | undefined>();
  const { close: shut } = menu;
  const close = useCallback(() => {
    shut();
    setPicking(undefined);
  }, [shut]);
  useOutside(ref, menu.open, close);

  const list = editing.edit.list;
  const give = (next: unknown[]) => {
    setPicking(undefined);
    if (isSameList(next, list)) return;
    const views = new Map(settled);
    for (const color of BADGE_COLORS) {
      const holder = findBadgeHolder(next, color);
      if (holder?.id !== findBadgeHolder(list, color)?.id) views.set(color, holder?.name);
    }
    setChanged({ resets: editing.resets, views });
    editing.change(next, '', '');
  };

  const holder = picking ? findBadgeHolder(list, picking) : undefined;
  return (
    <span
      className="rail-tasks"
      ref={ref}
      onContextMenu={(e) => {
        if (!source) return;
        e.preventDefault();
        setPicking(undefined);
        if (!menu.open) menu.toggle();
      }}
      onClick={(e) => {
        if ((e.target as Element).closest('a')) close();
      }}
    >
      {link(pills && listSettledPills(pills, settled))}
      {menu.open && source ? (
        <div className="pop-panel menu" role="menu" aria-label="Tasks badges">
          {picking ? (
            <>
              <button type="button" className="menu-choice menu-back" title="Back to the badge colours" onClick={() => setPicking(undefined)}>
                <Icon.Back />
                <span className="menu-label">{BADGE_LABELS[picking]} badge</span>
              </button>
              <hr />
              <div className="menu-scroll">
                {readTaskViews(list).map((v) => (
                  <MenuChoice
                    key={v.id}
                    icon={<span className={`badge-dot ${getBadge(list.find((raw) => (raw as { id?: unknown } | null)?.id === v.id)) ?? ''}`} aria-hidden="true" />}
                    label={v.name}
                    tip={holder?.id === v.id ? `The ${picking} badge counts ${v.name}` : `Count ${v.name} in the ${picking} badge`}
                    on={holder?.id === v.id}
                    pick={() => give(setBadge(list, v.id, picking))}
                  />
                ))}
              </div>
              <hr />
              <MenuChoice icon={<span className="badge-dot" aria-hidden="true" />} label="None" tip={`Show no ${picking} badge`} on={!holder} pick={() => give(clearBadge(list, picking))} />
            </>
          ) : (
            <>
              <div className="note-line" title="Each colour counts the open tasks in one of your views">Badges</div>
              {BADGE_COLORS.map((color) => {
                const held = findBadgeHolder(list, color);
                return (
                  <button key={color} type="button" className="menu-choice" aria-haspopup="menu" title={held ? `The ${color} badge counts ${held.name}. Pick another view` : `Pick a view for the ${color} badge`} onClick={() => setPicking(color)}>
                    <span className={`badge-dot ${color}`} aria-hidden="true" />
                    <span className="menu-label">{BADGE_LABELS[color]}</span>
                    <span className="menu-note">{held?.name ?? 'None'}</span>
                    <Icon.Chevron />
                  </button>
                );
              })}
              {editing.problem ? <div className="note-line" role="alert">{editing.problem}</div> : null}
            </>
          )}
        </div>
      ) : null}
    </span>
  );
}
