// The top of the Tasks page while a saved view is picked, as the Mac's
// (desktop/gpui/src/task_views.rs, task_view_dialog.rs, task_workspace.rs's
// render_task_top): the view's name (click to rename), a ⋯ menu, its counts
// and the tools, then its conditions as chips that change it at once, ＋,
// Edit and Undo, and the dialog a sentence is said in, for Edit and for
// New view. Every change goes up whole through phone:setUserPrefs
// (useViewEditing); the moves themselves are task-view-edit.ts. A dashed
// chip or a Group being filled is on this page alone until it's finished.
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { errorText } from './command';
import { DayCalendar } from './day-calendar';
import { describeDay, describeDays } from './days';
import * as Icon from './icons';
import { MenuChoice } from './menu';
import {
  addChoice,
  addCondition,
  addGroup,
  adoptList,
  applyChange,
  applyUndo,
  canSetJoin,
  countEntries,
  countGroup,
  describeValue,
  describeValues,
  flipValues,
  getChipField,
  getChoiceJoin,
  getFieldLabel,
  getJoin,
  getOpLabel,
  hasRoomForChoice,
  hasRoomForCondition,
  isSameList,
  keepValues,
  listChipEntries,
  listFieldValues,
  listOpParts,
  listOps,
  listTicked,
  makeClause,
  PICKABLE,
  readOp,
  removeCondition,
  setJoin,
  setOp,
  STATUS_MENU,
  takesValues,
  toggleValue,
  BADGE_LABELS,
  GROUP_MAX,
  type At,
  type ChipField,
  type MenuOp,
  type ViewsEdit,
} from './task-view-edit';
import { STATUS_LABELS, type ProjectTask } from './project-tasks';
import { Mark } from './task-mark';
import { GROUPS, SORTS, VIEW_DEFAULT, type Show, type View } from './task-view';
import { BADGE_COLORS, isDateOp, otherJoin, readClause, type BadgeColor, type Join, type ViewClause } from './task-views';
import type { ViewParser } from './view-parse';

type Raw = Record<string, unknown>;

// The synced list as the backend has it (userPrefs.taskViews, raw), its
// revision, the save, and the Mac that reads sentences.
export type SavedViews = { list: unknown[]; rev: number; save: (list: unknown[]) => Promise<number>; parser: ViewParser };

// The list as this page shows it: saved at once on every change, rolled
// back with a note if the backend refuses it, and replaced (with Undo gone)
// by a list that arrives from elsewhere while nothing of ours is on its way.
export function useViewEditing(source: Pick<SavedViews, 'list' | 'rev' | 'save'> | undefined) {
  const [edit, setEdit] = useState<ViewsEdit>(() => adoptList(source?.list ?? []));
  const [pending, setPending] = useState(0);
  const [problem, setProblem] = useState<string>();
  // Counts lists put in place other than by a change here (one from
  // elsewhere, Undo, a refused save put back): what the chips hold that isn't
  // saved (a dashed chip, a Group being filled) points into the list by
  // place, so it goes when one comes.
  const [resets, setResets] = useState(0);
  const shown = useRef(edit);
  useEffect(() => {
    shown.current = edit;
  }, [edit]);
  const baseRev = useRef(source?.rev ?? 0);
  const rev = source?.rev ?? 0;
  const incoming = source?.list;
  useEffect(() => {
    if (!incoming || pending > 0 || rev <= baseRev.current) return;
    baseRev.current = rev;
    if (isSameList(shown.current.list, incoming)) return;
    setEdit(adoptList(incoming));
    setResets((n) => n + 1);
  }, [incoming, rev, pending]);
  const write = useCallback(
    async (next: ViewsEdit, before: ViewsEdit) => {
      if (!source) return;
      setEdit(next);
      setProblem(undefined);
      setPending((n) => n + 1);
      try {
        baseRev.current = Math.max(baseRev.current, await source.save(next.list));
      } catch (e) {
        setEdit(adoptList(before.list));
        setResets((n) => n + 1);
        setProblem(`Couldn’t save that: ${errorText(e)}`);
      } finally {
        setPending((n) => n - 1);
      }
    },
    [source],
  );
  // A change: `before` is the pick it leaves, for Undo; `show` the pick after.
  const change = (list: unknown[], before: string, show: string, note?: string) => void write(applyChange(edit, list, before, show, note), edit);
  // Undo: gives the pick to go back to.
  const undo = (): string | undefined => {
    const back = applyUndo(edit);
    if (!back) return undefined;
    setResets((n) => n + 1);
    void write(back.edit, edit);
    return back.pick;
  };
  // A change made away from the chips (in words): what they hold that isn't
  // saved may be about a condition that has gone.
  const changeAll = (...args: Parameters<typeof change>) => {
    setResets((n) => n + 1);
    change(...args);
  };
  return { edit, change, changeAll, undo, resets, problem, setProblem, clearProblem: () => setProblem(undefined) };
}

const FIELD_ICONS: Record<ChipField, () => ReactNode> = {
  status: Icon.Circle,
  needsYou: Icon.Hand,
  list: Icon.Tray,
  priority: Icon.Flag,
  due: Icon.Calendar,
  project: Icon.Folder,
  tag: Icon.Tag,
  kind: Icon.Bug,
  owner: Icon.CircleUser,
  addedBy: Icon.Sparkle,
  threads: Icon.Bubble,
  title: Icon.FileText,
  added: Icon.Clock,
  changed: Icon.Clock,
};
const FieldIcon = ({ field }: { field: ChipField }) => FIELD_ICONS[field]();
const fieldTip = (field: ChipField) => (field === 'needsYou' ? 'Show tasks that need you, or those that don’t' : `Show tasks by ${getFieldLabel(field).toLowerCase()}`);
const opTip = (field: ChipField, op: MenuOp) => (field !== 'needsYou' ? `${getFieldLabel(field)} ${getOpLabel(field, op).toLowerCase()}` : op === 'is' ? 'Tasks that need you' : 'Tasks that don’t need you');

// Closes on a press outside `ref` or Escape, while `open`. The press closes
// it once it's let go and its click, if it makes one, has landed: closing can
// put a chip's words back and move what's beside it (Undo) from under the
// pointer. Something the click took off the page is closed by that.
export function useOutside(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  const latest = useRef<() => void>(undefined);
  useEffect(() => {
    latest.current = open ? close : undefined;
    return () => {
      latest.current = undefined;
    };
  }, [open, close]);
  useEffect(() => {
    if (!open) return;
    const shut = () => latest.current?.();
    const letGo = () => {
      stop();
      // eslint-disable-next-line mikecann-lint/no-render-wait-timer -- not waiting on a render: the click comes in the same task as its release, or never does (a drag), and no event says which
      setTimeout(shut);
    };
    // A link dragged gives no mouseup, only the end of its drag.
    const stop = () => ['mouseup', 'dragend'].forEach((type) => window.removeEventListener(type, letGo, true));
    const down = (e: MouseEvent) => {
      stop();
      if (!ref.current || ref.current.contains(e.target as Node)) return;
      if (e.button === 0) ['mouseup', 'dragend'].forEach((type) => window.addEventListener(type, letGo, true));
      else shut();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') shut();
    };
    window.addEventListener('mousedown', down);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', down);
      stop();
      window.removeEventListener('keydown', key);
    };
  }, [ref, open]);
}

// A menu hung under its button: closes on a press outside it or Escape.
function Hung({ open, close, children, className = '', trigger }: { open: boolean; close: () => void; children: ReactNode; className?: string; trigger: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useOutside(ref, open, close);
  return (
    <span className={`hung ${className}`} ref={ref}>
      {trigger}
      {open ? <div className="pop-panel menu hung-panel" role="menu">{children}</div> : null}
    </span>
  );
}

// A menu under one part of something whose own press-outside closes it (a
// chip), or with `dialog`, its name, a calendar.
function Drop({ open, children, trigger, dialog }: { open: boolean; children: ReactNode; trigger: ReactNode; dialog?: string }) {
  return (
    <span className="hung">
      {trigger}
      {open ? (
        <DropPanel key={dialog ?? 'menu'} dialog={dialog}>
          {children}
        </DropPanel>
      ) : null}
    </span>
  );
}

// Room kept between a chip's menu and the edge of the page's list.
const EDGE = 8;

// The panel, moved left when it would run off the right of the list it's in
// (a calendar on a phone, a chip at the end of a line).
function DropPanel({ dialog, children }: { dialog?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    const place = () => {
      panel.style.left = '0px';
      const box = panel.getBoundingClientRect();
      const list = (panel.closest('.workspace-list') ?? document.documentElement).getBoundingClientRect();
      const over = Math.max(0, box.right - (list.right - EDGE));
      panel.style.left = `${-Math.min(over, Math.max(0, box.left - (list.left + EDGE)))}px`;
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, []);
  return (
    <div ref={ref} className={`pop-panel menu hung-panel ${dialog ? 'dated' : ''}`} role={dialog ? 'dialog' : 'menu'} aria-label={dialog}>
      {children}
    </div>
  );
}

export function useOpen() {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return { open, close, toggle: () => setOpen((o) => !o) };
}

const joinWord = (join: Join) => (join === 'any' ? 'or' : 'and');

// ＋'s menu: the fields, and on the line, then Group. Picking a field puts a
// dashed chip for it where the ＋ is.
function FieldList({ pick, group }: { pick: (field: ChipField) => void; group?: () => void }) {
  return (
    <>
      {PICKABLE.map((f) => (
        <button key={f} type="button" className="menu-choice" title={fieldTip(f)} onClick={() => pick(f)}>
          <FieldIcon field={f} />
          <span className="menu-label">{getFieldLabel(f)}</span>
        </button>
      ))}
      {group ? (
        <>
          <hr />
          <button type="button" className="menu-choice" title="Add a box of conditions joined the other way to the line" onClick={group}>
            <Icon.Stack />
            <span className="menu-label">Group</span>
            <span className="menu-note">conditions joined the other way</span>
          </button>
        </>
      ) : null}
    </>
  );
}

// Status's values, the statuses under their groups. With `ticked` each has a
// box, a group's own line showing a dash when only some of it is on; without,
// picking a line is all there is to do. Either way a group's line is all of it.
function StatusChoices({ ticked, pick }: { ticked?: string[]; pick: (...values: string[]) => void }) {
  const line = (key: string, values: string[], words: ReactNode, tip: string, name?: string) => {
    const on = ticked && values.filter((v) => ticked.includes(v)).length;
    const state = on === values.length ? true : on ? 'mixed' : false;
    return (
      <button key={key} type="button" className="menu-choice status-choice" role={ticked ? 'menuitemcheckbox' : 'menuitem'} aria-checked={ticked ? state : undefined} aria-label={name} title={tip} onClick={() => pick(...values)}>
        {ticked ? <span className={`menu-box ${state === true ? 'on' : state ? 'mixed' : ''}`} aria-hidden="true" /> : null}
        {words}
      </button>
    );
  };
  return STATUS_MENU.map(({ title, whole, choices }) => (
    <div key={title} role="group" aria-label={title} className="status-group">
      {line(title, choices.map((c) => c.value), <b className="menu-label">{title}</b>, ticked ? `Tick or untick all of ${title}` : `Any ${title} status`, whole)}
      {choices.map(({ status, value }) => line(value, [value], <><Mark status={status} /><span className="menu-label">{STATUS_LABELS[status]}</span></>, STATUS_LABELS[status]))}
    </div>
  ));
}

// A chip's Or… (And… on an "or" line): the fields, then a field's ops that
// need no value and its values; picking one adds it beside the chip.
function ChoiceMenu({ values, projects, pick }: { values: (field: ChipField) => string[]; projects: Map<string, string>; pick: (clause: Raw) => void }) {
  const [field, setField] = useState<ChipField>();
  if (!field) {
    return PICKABLE.map((f) => (
      <button key={f} type="button" className="menu-choice" title={fieldTip(f)} onClick={() => setField(f)}>
        <FieldIcon field={f} />
        <span className="menu-label">{getFieldLabel(f)}</span>
        <Icon.Chevron />
      </button>
    ));
  }
  const plain = listOps(field).filter((op) => !takesValues(field, op));
  const offered = values(field);
  const take = (op: MenuOp, values?: string[]) => {
    const clause = makeClause(field, op, values);
    if (clause) pick(clause);
  };
  return (
    <>
      <button type="button" className="menu-choice menu-back" title="Back to the fields" onClick={() => setField(undefined)}>
        <Icon.Back />
        <span className="menu-label">{getFieldLabel(field)}</span>
      </button>
      <hr />
      {plain.map((op) => (
        <button key={op} type="button" className="menu-choice" title={opTip(field, op)} onClick={() => take(op)}>
          <FieldIcon field={field} />
          <span className="menu-label">{getOpLabel(field, op)}</span>
        </button>
      ))}
      {plain.length && offered.length ? <hr /> : null}
      {field === 'status' ? <StatusChoices pick={(...picked) => take('is', picked)} /> : offered.map((v) => (
        <button key={v} type="button" className="menu-choice" title={describeValue(field, v, projects)} onClick={() => take('is', [v])}>
          <FieldIcon field={field} />
          <span className="menu-label">{describeValue(field, v, projects)}</span>
        </button>
      ))}
    </>
  );
}

type ChipMenu = 'op' | 'values' | 'choice';

type ChipProps = {
  field: ChipField;
  // Undefined on a dashed Threads or Needs you chip before an op is picked.
  op: MenuOp | undefined;
  values: string[];
  projects: Map<string, string>;
  offered: (field: ChipField) => string[];
  // The day it is, for a date op's days and calendar.
  today: string;
  // Dashed: not saved until a value is ticked, a day picked or an empty op picked.
  pending?: boolean;
  // The menu it opens with.
  start?: ChipMenu;
  // An op picked, with its values when it needs some or its days change.
  setOp: (op: MenuOp, values?: string[]) => void;
  toggle: (...values: string[]) => void;
  remove: () => void;
  // Or… (And… on an "or" line), when there's room for one.
  choice?: { join: Join; pick: (clause: Raw) => void };
  // Its menu closed by a press outside it or Escape.
  closed?: () => void;
};

// One condition: Field | op ▾ | values | ×. The op opens the field's ops,
// the values a menu to tick several, or for a date op a calendar (each with
// Or… for another condition beside it), × takes it away. An empty op has no
// values, nor has Needs you, whose ops are Yes and No. An op that needs values it can't keep (from an empty op, to or
// from a date op) is held here with its menu open until they're picked, as
// is the first day of a between: closing the menu first leaves the chip as
// it was.
function Chip({ field, op, values, projects, offered, today, pending, start, setOp, toggle, remove, choice, closed }: ChipProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const valuePart = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<ChipMenu | undefined>(start);
  const [held, setHeld] = useState<MenuOp>();
  // A between's first day, waiting for its last.
  const [first, setFirst] = useState<string>();
  const letGo = () => {
    setHeld(undefined);
    setFirst(undefined);
  };
  const close = useCallback(() => {
    setMenu(undefined);
    setHeld(undefined);
    setFirst(undefined);
    closed?.();
  }, [closed]);
  useOutside(ref, menu !== undefined, close);
  const label = getFieldLabel(field);
  const shownOp = held ?? op;
  const shownValues = held ? [] : values;
  const bare = shownOp !== undefined && !takesValues(field, shownOp);
  const dateOp = isDateOp(shownOp) ? shownOp : undefined;
  const opWord = shownOp === undefined ? 'choose…' : field === 'needsYou' ? getOpLabel(field, shownOp) : getOpLabel(field, shownOp).toLowerCase();
  const said = first ? describeDay(first, today) : dateOp ? describeDays(shownValues, today) : describeValues(field, shownValues, projects);
  const ticked = listTicked(field, shownValues);
  // Values the menu doesn't offer show only while they're ticked: Needs you
  // mixed in with statuses, or a tag no task has now.
  const kept = ticked.filter((v) => !offered(field).includes(v));
  const choices = field === 'status' ? kept : [...offered(field), ...kept];
  const whole = `${label} ${opWord}${bare || !said ? '' : ` ${said}`}`;
  const openMenu = (m: ChipMenu) => {
    if (menu === m) close();
    else setMenu(m);
  };
  const pickOp = (o: MenuOp) => {
    letGo();
    if (pending) {
      setOp(o);
      setMenu(takesValues(field, o) ? 'values' : undefined);
    } else if (op !== undefined && takesValues(field, o) && !keepValues(op, values, o)) {
      setHeld(o);
      if (o === 'between' && isDateOp(op)) setFirst(values[0]);
      setMenu('values');
    } else {
      setMenu(undefined);
      setOp(o);
    }
  };
  const tick = (...picked: string[]) => {
    if (held) {
      setOp(held, picked);
      letGo();
      return;
    }
    // The last value going takes the condition, and its menu, with it.
    if (!pending && !flipValues(field, values, picked).length) setMenu(undefined);
    toggle(...picked);
  };
  const pickDays = (days: string[]) => {
    if (!dateOp) return;
    valuePart.current?.focus();
    letGo();
    setMenu(undefined);
    setOp(dateOp, days);
  };
  const waitsFor = dateOp === 'between' ? 'both days' : dateOp ? 'a day' : 'a value';
  const more = choice && !pending && !held ? (
    <button type="button" className="menu-choice" title={choice.join === 'any' ? 'Add another condition, either of which will do' : 'Add another condition that must hold too'} onClick={() => { letGo(); setMenu('choice'); }}>
      <Icon.Plus />
      <span className="menu-label">{choice.join === 'any' ? 'Or…' : 'And…'}</span>
      <Icon.Chevron />
    </button>
  ) : null;
  return (
    <span className={`view-chip ${pending ? 'pending' : ''}`} ref={ref} title={pending || held || first ? `Not saved until you pick ${waitsFor}` : undefined}>
      <span className="view-chip-part dim">{label}</span>
      <Drop
        open={menu === 'op'}
        trigger={
          <button type="button" className="view-chip-part dim view-chip-op" title={field === 'needsYou' ? 'Choose tasks that need you, or those that don’t' : `Change how ${label.toLowerCase()} is matched`} aria-haspopup="menu" aria-expanded={menu === 'op'} onClick={() => openMenu('op')}>
            {shownOp === undefined ? <i className="view-chip-choose">{opWord}</i> : opWord}
            <Icon.ChevronDown />
          </button>
        }
      >
        {listOpParts(field).map((part, n) => (
          <Fragment key={part[0]}>
            {n ? <hr /> : null}
            {part.map((o) => (
              <MenuChoice key={o} icon={null} label={getOpLabel(field, o)} tip={opTip(field, o)} on={shownOp === o} pick={() => pickOp(o)} />
            ))}
          </Fragment>
        ))}
      </Drop>
      {bare || shownOp === undefined ? null : field === 'title' ? (
        <span className="view-chip-part value">{said}</span>
      ) : (
        <Drop
          open={menu === 'values' || menu === 'choice'}
          dialog={dateOp && menu === 'values' ? `${label} ${opWord}` : undefined}
          trigger={
            <button
              ref={valuePart}
              type="button"
              className="view-chip-part value"
              title={dateOp === 'between' ? 'Choose the first and last day' : dateOp ? 'Choose the day' : `Choose which ${label.toLowerCase()} it shows`}
              aria-haspopup={dateOp ? 'dialog' : 'menu'}
              aria-expanded={menu === 'values'}
              onClick={() => openMenu('values')}
            >
              {first ? `${said} – ` : said}
              {first || !said ? <i className="view-chip-choose">choose…</i> : null}
            </button>
          }
        >
          {menu === 'choice' && choice ? (
            <ChoiceMenu
              values={offered}
              projects={projects}
              pick={(clause) => {
                setMenu(undefined);
                choice.pick(clause);
              }}
            />
          ) : dateOp ? (
            <DayCalendar
              key={dateOp}
              what={`${label} ${opWord}`}
              days={shownValues}
              today={today}
              between={dateOp === 'between' ? { first, start: setFirst } : undefined}
              pick={pickDays}
              leave={() => valuePart.current?.focus()}
              foot={more}
            />
          ) : (
            <>
              {field === 'status' ? <StatusChoices ticked={ticked} pick={tick} /> : null}
              {field === 'status' && choices.length ? <hr /> : null}
              {choices.map((v) => (
                <MenuChoice key={v} toggle icon={<FieldIcon field={v === 'needsYou' ? v : field} />} label={describeValue(field, v, projects)} on={ticked.includes(v)} pick={() => tick(v)} />
              ))}
              {field === 'status' || choices.length ? null : <p className="view-menu-empty">No {label.toLowerCase()} on any task yet</p>}
              {more ? (
                <>
                  <hr />
                  {more}
                </>
              ) : null}
            </>
          )}
        </Drop>
      )}
      <button type="button" className="view-chip-part dim" title={pending ? `Drop this ${label.toLowerCase()} condition` : `Remove ${whole}`} aria-label={pending ? `Drop this ${label.toLowerCase()} condition` : `Remove ${whole}`} onClick={remove}>
        ×
      </button>
    </span>
  );
}

// A condition being added: its field and op, not saved yet.
type Draft = { field: ChipField; op: MenuOp | undefined };
const draftFor = (field: ChipField): Draft => ({ field, op: listOps(field).some((op) => takesValues(field, op)) ? 'is' : undefined });

// What's on the line and not saved: a dashed chip at the end of the line
// (`in: 'line'`) or of the saved group at `in`; or a Group being filled,
// with the condition it holds so far (`done`) and the chip being picked.
type Pending = { kind: 'chip'; in: 'line' | number; draft: Draft } | { kind: 'group'; done: Raw[]; draft?: Draft; adding: boolean };

// A chip to open with its values menu, once the change that makes it lands:
// where it is (`group-0` for a Group's first, not yet saved).
type Opened = { key: string; menu: ChipMenu };
const chipKey = (at: At) => `${at.entry}-${at.choice ?? ''}`;

// The line's shape: the entries and how many chips each group has. A chip's
// React key holds it, so a chip taken away (or one moving into its place)
// never hands its open menu, or an op held on it, to another.
const shapeOf = (entries: ReturnType<typeof listChipEntries>) => entries.map((e) => `${e.entry}${e.join ?? ''}${e.chips.length}`).join(',');

// A finished clause as a one-clause view, so the chip moves work on a
// condition that's only on this page (a Group's first).
const alone = (clause: Raw) => ({ filter: { all: [clause] } });
const firstOf = (view: Raw) => (view.filter as { all: Raw[] }).all[0] as Raw | undefined;

// The line: the conditions as chips with the joiner word between them (the
// first a menu switching the whole line between and and or), a group in an
// outline with its own word and ＋, then ＋, Edit, and Undo while there's a
// change to undo. They wrap. A dashed chip or a Group being filled is this
// page's alone until it's finished.
export function ConditionLine({ view, tasks, projects, today, change: save, edit, undo }: { view: Raw; tasks: ProjectTask[]; projects: Map<string, string>; today: string; change: (next: Raw) => void; edit: () => void; undo?: () => void }) {
  const [opened, setOpened] = useState<Opened>();
  // A move that changes nothing (the op already picked, a join already in
  // force) saves nothing and leaves Undo as it was. A saved change opens the
  // menu `open` says, and no other.
  const change = (next: Raw, open?: Opened) => {
    if (next === view) return false;
    setOpened(open);
    save(next);
    return true;
  };
  const add = useOpen();
  const [pending, setPending] = useState<Pending>();
  const [groupAdd, setGroupAdd] = useState<number>();
  const offered = (field: ChipField) => listFieldValues(field, tasks, projects);
  const join = getJoin(view);
  const entries = listChipEntries(view);
  const shape = shapeOf(entries);
  const atLine = pending && (pending.kind === 'group' || pending.in === 'line') ? 1 : 0;
  const room = hasRoomForCondition(view, atLine);
  const drop = () => setPending(undefined);
  const forget = () => setOpened(undefined);

  // A finished condition from a dashed chip: saved, and its values left open
  // for more ticks. Left as it is when there's no room for it.
  const finish = (clause: Raw, where: 'line' | number) => {
    const next = addCondition(view, clause, where === 'line' ? undefined : where);
    const at: At = where === 'line' ? { entry: countEntries(next) - 1 } : { entry: where, choice: countGroup(view, where) ?? 0 };
    if (change(next, opensValues(clause) ? { key: chipKey(at), menu: 'values' } : undefined)) drop();
  };

  const savedChip = (at: At, clause: ViewClause) => {
    const key = chipKey(at);
    const field = getChipField(clause);
    return (
      <Chip
        // Unticking all but Needs you turns a Status chip into another chip.
        key={`${shape}|${key}|${field}`}
        field={field}
        op={readOp(clause)}
        values={clause.values}
        projects={projects}
        offered={offered}
        today={today}
        start={opened?.key === key ? opened.menu : undefined}
        setOp={(op, picked) => change(setOp(view, at, op, picked))}
        toggle={(...picked) => change(toggleValue(view, at, ...picked))}
        remove={() => change(removeCondition(view, at))}
        choice={hasRoomForChoice(view, at) ? { join: getChoiceJoin(view, at), pick: (c) => change(addChoice(view, at, c)) } : undefined}
        closed={forget}
      />
    );
  };

  // A dashed chip: its op changes here; a value ticked, a date op's days
  // picked or an empty op picked finishes it (`done`); its menu closing with
  // none of them drops it.
  const draftChip = (draft: Draft, setDraft: (d: Draft) => void, done: (clause: Raw) => void, gone: () => void, key: string) => {
    const take = (op: MenuOp | undefined, picked?: string[]) => {
      const clause = op === undefined ? undefined : makeClause(draft.field, op, picked);
      if (clause) done(clause);
    };
    return (
      <Chip
        key={key}
        pending
        field={draft.field}
        op={draft.op}
        values={[]}
        projects={projects}
        offered={offered}
        today={today}
        start={draft.op === undefined ? 'op' : 'values'}
        setOp={(op, picked) => (picked || !takesValues(draft.field, op) ? take(op, picked) : setDraft({ ...draft, op }))}
        toggle={(...picked) => take(draft.op, picked)}
        remove={gone}
        closed={gone}
      />
    );
  };

  // A Group being filled: the box, the condition it holds so far, the chip
  // being picked and its own ＋. Its second finished condition saves it.
  const pendingGroup = (p: Extract<Pending, { kind: 'group' }>) => {
    const inner = otherJoin(join);
    const finishInGroup = (clause: Raw) => {
      if (!p.done.length) {
        setPending({ kind: 'group', done: [clause], adding: false });
        setOpened(opensValues(clause) ? { key: 'group-0', menu: 'values' } : undefined);
        return;
      }
      const next = addGroup(view, [...p.done, clause]);
      if (change(next, opensValues(clause) ? { key: chipKey({ entry: countEntries(next) - 1, choice: 1 }), menu: 'values' } : undefined)) drop();
    };
    const first = p.done[0];
    const firstClause = first ? readClause(first) : undefined;
    // The box goes once there's nothing in it.
    const empty = () => setPending(p.draft || p.adding ? { ...p, done: [] } : undefined);
    const update = (moved: Raw) => {
      const clause = firstOf(moved);
      if (clause) setPending({ ...p, done: [clause] });
      else empty();
    };
    const dropDraft = () => (p.done.length ? setPending({ ...p, draft: undefined }) : drop());
    const items: ReactNode[] = [];
    if (firstClause) {
      items.push(
        <Chip
          key={`group-0|${getChipField(firstClause)}`}
          field={getChipField(firstClause)}
          op={readOp(firstClause)}
          values={firstClause.values}
          projects={projects}
          offered={offered}
          today={today}
          start={opened?.key === 'group-0' ? opened.menu : undefined}
          setOp={(op, picked) => update(setOp(alone(first), { entry: 0 }, op, picked))}
          toggle={(...picked) => update(toggleValue(alone(first), { entry: 0 }, ...picked))}
          remove={empty}
          closed={forget}
        />,
      );
    }
    if (p.draft) items.push(draftChip(p.draft, (d) => setPending({ ...p, draft: d }), finishInGroup, dropDraft, 'group-draft'));
    return (
      <span key="pending-group" className="view-group pending" title="Not saved until it holds two conditions">
        {withJoiners(items, inner, false)}
        <GroupAdd
          open={p.adding}
          setOpen={(open) => (open ? setPending({ ...p, draft: undefined, adding: true }) : p.done.length || p.draft ? setPending({ ...p, adding: false }) : drop())}
          room
          pick={(field) => setPending({ ...p, draft: draftFor(field), adding: false })}
        />
      </span>
    );
  };

  const lineItems: ReactNode[] = entries.map(({ entry, join: groupJoin, chips }) => {
    const inGroup = pending?.kind === 'chip' && pending.in === entry ? pending : undefined;
    if (!groupJoin) return savedChip(chips[0].at, chips[0].clause);
    const size = countGroup(view, entry) ?? chips.length;
    const items: ReactNode[] = chips.map(({ at, clause }) => savedChip(at, clause));
    if (inGroup) items.push(draftChip(inGroup.draft, (d) => setPending({ ...inGroup, draft: d }), (c) => finish(c, entry), drop, `${entry}-draft`));
    return (
      <span key={`group-${entry}`} className="view-group">
        {withJoiners(items, groupJoin, false)}
        <GroupAdd
          open={groupAdd === entry}
          setOpen={(open) => setGroupAdd(open ? entry : undefined)}
          room={size + (inGroup ? 1 : 0) < GROUP_MAX}
          pick={(field) => {
            setGroupAdd(undefined);
            setOpened(undefined);
            setPending({ kind: 'chip', in: entry, draft: draftFor(field) });
          }}
        />
      </span>
    );
  });
  if (pending?.kind === 'chip' && pending.in === 'line') lineItems.push(draftChip(pending.draft, (d) => setPending({ ...pending, draft: d }), (c) => finish(c, 'line'), drop, 'line-draft'));
  if (pending?.kind === 'group') lineItems.push(pendingGroup(pending));

  const tooMany = 'Its groups would spread into more than 12 conditions';
  // The joiner is a menu once two entries are saved; beside one being added
  // it's a plain word.
  const joinMenu = countEntries(view) >= 2 ? <JoinMenu key="join" join={join} can={(j) => canSetJoin(view, j, atLine)} why={tooMany} pick={(j) => change(setJoin(view, j))} /> : undefined;
  return (
    <div className="view-conditions">
      {withJoiners(lineItems, join, true, joinMenu)}
      <Hung
        open={add.open}
        close={add.close}
        trigger={
          <button type="button" className="view-add" disabled={!room} title={room ? 'Add a condition or a group' : 'There’s room for no more conditions'} aria-label="Add a condition" aria-haspopup="menu" aria-expanded={add.open} onClick={add.toggle}>
            ＋
          </button>
        }
      >
        <FieldList
          pick={(field) => {
            add.close();
            setOpened(undefined);
            setPending({ kind: 'chip', in: 'line', draft: draftFor(field) });
          }}
          group={() => {
            add.close();
            setOpened(undefined);
            setPending({ kind: 'group', done: [], adding: true });
          }}
        />
      </Hung>
      <button type="button" className="view-edit" title="Say what to change" onClick={edit}>
        <Icon.Bubble />
        Edit
      </button>
      {undo ? (
        <button type="button" className="view-undo" title="Put the views back as they were before that change" onClick={undo}>
          Undo
        </button>
      ) : null}
    </div>
  );
}

// Whether a finished clause keeps its values menu open for more ticks: not
// after an op that takes none, or a date op, whose days are all picked.
const opensValues = (clause: Raw) => {
  const read = readClause(clause);
  return !!read && !isDateOp(read.op) && takesValues(getChipField(read), readOp(read));
};

// Items with the joiner word between them: on the line the first is the
// menu (`menu`, when there is one) and the rest follow it; in a group all
// are dim words.
function withJoiners(items: ReactNode[], join: Join, line: boolean, menu?: ReactNode): ReactNode[] {
  return items.flatMap((item, n) => {
    if (!n) return [item];
    if (line && n === 1 && menu) return [menu, item];
    const tip = !line ? 'A group joins the other way to the line' : !menu ? 'With two conditions saved you can switch this to or' : `${join === 'any' ? 'Any one condition is enough' : 'Every condition must hold'}. Change it at the first ${joinWord(join)}`;
    const word = (
      <span key={`joiner-${n}`} className={`view-joiner ${line ? '' : 'inner'}`} title={tip}>
        {joinWord(join)}
      </span>
    );
    return [word, item];
  });
}

// The first joiner on the line: And (every one must hold) or Or (any one is
// enough) for the whole line, greyed out when its groups would spread into
// more than 12.
function JoinMenu({ join, can, why, pick }: { join: Join; can: (join: Join) => boolean; why: string; pick: (join: Join) => void }) {
  const menu = useOpen();
  const rows: { j: Join; label: string; note: string }[] = [
    { j: 'all', label: 'And', note: 'every one must hold' },
    { j: 'any', label: 'Or', note: 'any one is enough' },
  ];
  return (
    <Hung
      open={menu.open}
      close={menu.close}
      className="view-join"
      trigger={
        <button type="button" className="view-joiner lead" title="Choose how the conditions join: every one, or any one" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>
          {joinWord(join)}
          <Icon.ChevronDown />
        </button>
      }
    >
      {rows.map(({ j, label, note }) => (
        <button
          key={j}
          type="button"
          className="menu-choice"
          role="menuitemradio"
          aria-checked={join === j}
          disabled={!can(j)}
          title={can(j) ? `${label}: ${note}` : why}
          onClick={() => {
            menu.close();
            pick(j);
          }}
        >
          <span className="menu-label">{label}</span>
          <span className="menu-note">{note}</span>
          <span className="menu-tick">{join === j ? <Icon.Check /> : null}</span>
        </button>
      ))}
    </Hung>
  );
}

// A group's own small ＋: the fields, the dashed chip going inside the box.
function GroupAdd({ open, setOpen, room, pick }: { open: boolean; setOpen: (open: boolean) => void; room: boolean; pick: (field: ChipField) => void }) {
  const close = useCallback(() => setOpen(false), [setOpen]);
  return (
    <Hung
      open={open}
      close={close}
      trigger={
        <button type="button" className="view-add small" disabled={!room} title={room ? 'Add a condition to this group' : 'There’s room for no more in this group'} aria-label="Add a condition to this group" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          ＋
        </button>
      }
    >
      <FieldList pick={pick} />
    </Hung>
  );
}

// The view's name as the page's title: a click (or Rename) makes it a box;
// Return or a click away saves it, Escape leaves it as it was.
export function ViewTitle({ name, renaming, canRename, start, commit, cancel }: { name: string; renaming: boolean; canRename: boolean; start: () => void; commit: (name: string) => void; cancel: () => void }) {
  const box = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    if (!renaming) return;
    done.current = false;
    box.current?.focus();
    box.current?.select();
  }, [renaming]);
  if (renaming) {
    const finish = (save: boolean) => {
      if (done.current) return;
      done.current = true;
      if (save) commit(box.current?.value ?? name);
      else cancel();
    };
    return (
      <input
        ref={box}
        className="view-title-box"
        defaultValue={name}
        maxLength={40}
        aria-label="View name"
        title="Type a name and press Return"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(true);
          if (e.key === 'Escape') finish(false);
        }}
        onBlur={() => finish(true)}
      />
    );
  }
  return canRename ? (
    <h1>
      <button type="button" className="view-title" title="Rename this view" onClick={start}>
        {name}
      </button>
    </h1>
  ) : (
    <h1>{name}</h1>
  );
}

// ⋯ beside the title: Rename, Duplicate, Delete. Delete asks nothing: Undo
// brings it back.
// The open view's Tasks badge (docs/protocol/task-workspace.md, "The Tasks
// badge"): the colour it has, the other views holding a colour, and the pick.
export type ViewBadge = { color?: BadgeColor; holders: Partial<Record<BadgeColor, string>>; pick: (color: BadgeColor | undefined) => void };

// The view's ⋯ menu, which a right-click on its name opens too (`menu`):
// Rename, Duplicate, Tasks badge ▸ (Red, Amber, Blue, None, as the Mac's
// submenu) and Delete.
export function ViewMore({ name, rename, duplicate, remove, full, badge, menu }: { name: string; rename: () => void; duplicate: () => void; remove: () => void; full: boolean; badge: ViewBadge; menu: ReturnType<typeof useOpen> }) {
  const [badges, setBadges] = useState(false);
  const { close: shut } = menu;
  const close = useCallback(() => {
    shut();
    setBadges(false);
  }, [shut]);
  const run = (act: () => void) => () => {
    close();
    act();
  };
  return (
    <Hung
      open={menu.open}
      close={close}
      className="view-more"
      trigger={
        <button type="button" className="view-icon" title={`More for ${name}`} aria-label={`More for ${name}`} aria-haspopup="menu" aria-expanded={menu.open} onClick={() => (menu.open ? close() : menu.toggle())}>
          <Icon.More />
        </button>
      }
    >
      {badges ? (
        <>
          <button type="button" className="menu-choice menu-back" title="Back to the view's menu" onClick={() => setBadges(false)}>
            <Icon.Back />
            <span className="menu-label">Tasks badge</span>
          </button>
          <hr />
          {BADGE_COLORS.map((color) => {
            const other = badge.holders[color];
            const label = BADGE_LABELS[color];
            const tip = badge.color === color ? `The ${color} Tasks badge counts this view` : other ? `Count this view in the ${color} Tasks badge, in place of ${other}` : `Count this view in the ${color} Tasks badge`;
            return <MenuChoice key={color} icon={<span className={`badge-dot ${color}`} aria-hidden="true" />} label={label} note={other} tip={tip} on={badge.color === color} pick={run(() => badge.pick(color))} />;
          })}
          <hr />
          <MenuChoice icon={<span className="badge-dot" aria-hidden="true" />} label="None" tip="No Tasks badge counts this view" on={!badge.color} pick={run(() => badge.pick(undefined))} />
        </>
      ) : (
        <>
          <button type="button" className="menu-choice" title="Rename this view" onClick={run(rename)}>
            <Icon.Pencil />
            <span className="menu-label">Rename</span>
          </button>
          <button type="button" className="menu-choice" title={full ? 'There’s room for no more views' : 'Make a copy of this view'} disabled={full} onClick={run(duplicate)}>
            <Icon.Copy />
            <span className="menu-label">Duplicate</span>
          </button>
          <button type="button" className="menu-choice" title="Pick the Tasks badge colour that counts this view" aria-haspopup="menu" onClick={() => setBadges(true)}>
            <span className={`badge-dot ${badge.color ?? ''}`} aria-hidden="true" />
            <span className="menu-label">Tasks badge</span>
            <Icon.Chevron />
          </button>
          <hr />
          <button type="button" className="menu-choice" title={badge.color ? 'Delete this view, after asking, as a Tasks badge counts it' : 'Delete this view. Undo brings it back'} onClick={run(remove)}>
            <Icon.Trash />
            <span className="menu-label">Delete</span>
          </button>
        </>
      )}
    </Hung>
  );
}

const SWITCHES: { key: keyof Show; label: string }[] = [
  { key: 'closed', label: 'Done and dropped' },
  { key: 'subtaskRows', label: 'Subtasks as their own rows' },
  { key: 'agentAdded', label: 'Tasks agents added' },
];

// Sort, Group and Show, named as on the Mac: the dim name and what it's set
// to, blue once it's off its default. In a saved view sort and grouping are
// the view's own and saved on it; the Show switches are this browser's, and
// one the view asks for is ticked and fixed.
export function OrderTools({ shown, switches, forced, sort, group, setShow }: { shown: View; switches: Show; forced: Show; sort: (s: View['sort']) => void; group: (g: View['group']) => void; setShow: (s: Show) => void }) {
  const sortMenu = useOpen();
  const groupMenu = useOpen();
  const showMenu = useOpen();
  const sortLabel = SORTS.find((s) => s.sort === shown.sort)?.label ?? '';
  const groupLabel = shown.group === 'none' ? 'None' : (GROUPS.find((g) => g.group === shown.group)?.label ?? '');
  const showing = SWITCHES.some(({ key }) => switches[key] !== VIEW_DEFAULT.show[key]);
  const tool = (name: string, value: string | undefined, lit: boolean, tip: string, m: ReturnType<typeof useOpen>) => (
    <button type="button" className={`view-tool ${value === undefined ? 'bare' : ''}`} title={tip} aria-haspopup="menu" aria-expanded={m.open} onClick={m.toggle}>
      <span className={value === undefined && lit ? 'lit' : 'dim'}>{name}</span>
      {value !== undefined ? <b className={lit ? 'lit' : ''}>{value}</b> : null}
      <Icon.ChevronDown />
    </button>
  );
  return (
    <div className="view-tools">
      <Hung open={sortMenu.open} close={sortMenu.close} trigger={tool('Sort', sortLabel, shown.sort !== VIEW_DEFAULT.sort, 'Sort tasks', sortMenu)}>
        {SORTS.map(({ sort: s, label }) => (
          <MenuChoice key={s} icon={<Icon.Sort />} label={label} on={shown.sort === s} pick={() => { sort(s); sortMenu.close(); }} />
        ))}
      </Hung>
      <Hung open={groupMenu.open} close={groupMenu.close} trigger={tool('Group', groupLabel, shown.group !== VIEW_DEFAULT.group, 'Group tasks', groupMenu)}>
        {GROUPS.map(({ group: g, label }) => (
          <MenuChoice key={g} icon={<Icon.Stack />} label={label} on={shown.group === g} pick={() => { group(g); groupMenu.close(); }} />
        ))}
      </Hung>
      <Hung open={showMenu.open} close={showMenu.close} trigger={tool('Show', undefined, showing, 'Choose which tasks show', showMenu)}>
        {SWITCHES.map(({ key, label }) =>
          forced[key] ? (
            <MenuChoice key={key} toggle icon={<Icon.Check />} label={label} note="This view asks for it" on pick={() => undefined} />
          ) : (
            <MenuChoice key={key} toggle icon={<Icon.Check />} label={label} on={switches[key]} pick={() => setShow({ ...switches, [key]: !switches[key] })} />
          ),
        )}
      </Hung>
    </div>
  );
}
