// The top of the Tasks page while a saved view is picked, as the Mac's
// (desktop/gpui/src/task_views.rs, task_view_dialog.rs, task_workspace.rs's
// render_task_top): the view's name (click to rename), a ⋯ menu, its counts
// and the tools, then its conditions as chips that change it at once, ＋,
// Edit and Undo, and the dialog a sentence is said in, for Edit and for
// New view. Every change goes up whole through phone:setUserPrefs
// (useViewEditing); the moves themselves are task-view-edit.ts. A dashed
// chip or a Group being filled is on this page alone until it's finished.
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { errorText } from './command';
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
  getChoiceJoin,
  getFieldLabel,
  getJoin,
  getOpLabel,
  hasRoomForChoice,
  hasRoomForCondition,
  isEmptyOp,
  isSameList,
  listChipEntries,
  listFieldValues,
  listOps,
  makeClause,
  PICKABLE,
  readOp,
  removeCondition,
  setJoin,
  setOp,
  toggleValue,
  BADGE_LABELS,
  GROUP_MAX,
  type At,
  type MenuOp,
  type ViewsEdit,
} from './task-view-edit';
import type { ProjectTask } from './project-tasks';
import { GROUPS, SORTS, VIEW_DEFAULT, type Show, type View } from './task-view';
import { BADGE_COLORS, otherJoin, readClause, type BadgeColor, type Join, type ViewClause, type ViewField } from './task-views';
import type { ViewParser } from './view-parse';

type Raw = Record<string, unknown>;

// The synced list as the backend has it (userPrefs.taskViews, raw), its
// revision, the save, and the Mac that reads sentences.
export type SavedViews = { list: unknown[]; rev: number; save: (list: unknown[]) => Promise<number>; parser: ViewParser };

// The list as this page shows it: saved at once on every change, rolled
// back with a note if the backend refuses it, and replaced (with Undo gone)
// by a list that arrives from elsewhere while nothing of ours is on its way.
export function useViewEditing(source: SavedViews | undefined) {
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
  return { edit, change, undo, resets, problem, setProblem, clearProblem: () => setProblem(undefined) };
}

const FIELD_ICONS: Record<ViewField, () => ReactNode> = {
  status: Icon.Circle,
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
const FieldIcon = ({ field }: { field: ViewField }) => FIELD_ICONS[field]();

// Closes on a press outside `ref` or Escape, while `open`.
function useOutside(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('mousedown', down);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', down);
      window.removeEventListener('keydown', key);
    };
  }, [ref, open, close]);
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

// A menu under one part of something whose own press-outside closes it (a chip).
function Drop({ open, children, trigger }: { open: boolean; children: ReactNode; trigger: ReactNode }) {
  return (
    <span className="hung">
      {trigger}
      {open ? <div className="pop-panel menu hung-panel" role="menu">{children}</div> : null}
    </span>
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
function FieldList({ pick, group }: { pick: (field: ViewField) => void; group?: () => void }) {
  return (
    <>
      {PICKABLE.map((f) => (
        <button key={f} type="button" className="menu-choice" title={`Show tasks by ${getFieldLabel(f).toLowerCase()}`} onClick={() => pick(f)}>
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

// A chip's Or… (And… on an "or" line): the fields, then a field's empty ops
// and values; picking one adds it beside the chip.
function ChoiceMenu({ values, projects, pick }: { values: (field: ViewField) => string[]; projects: Map<string, string>; pick: (clause: Raw) => void }) {
  const [field, setField] = useState<ViewField>();
  if (!field) {
    return PICKABLE.map((f) => (
      <button key={f} type="button" className="menu-choice" title={`Show tasks by ${getFieldLabel(f).toLowerCase()}`} onClick={() => setField(f)}>
        <FieldIcon field={f} />
        <span className="menu-label">{getFieldLabel(f)}</span>
        <Icon.Chevron />
      </button>
    ));
  }
  const empties = listOps(field).filter(isEmptyOp);
  const offered = values(field);
  const take = (op: MenuOp, value?: string) => {
    const clause = makeClause(field, op, value);
    if (clause) pick(clause);
  };
  return (
    <>
      <button type="button" className="menu-choice menu-back" title="Back to the fields" onClick={() => setField(undefined)}>
        <Icon.Back />
        <span className="menu-label">{getFieldLabel(field)}</span>
      </button>
      <hr />
      {empties.map((op) => (
        <button key={op} type="button" className="menu-choice" title={`${getFieldLabel(field)} ${getOpLabel(field, op).toLowerCase()}`} onClick={() => take(op)}>
          <FieldIcon field={field} />
          <span className="menu-label">{getOpLabel(field, op)}</span>
        </button>
      ))}
      {empties.length && offered.length ? <hr /> : null}
      {offered.map((v) => (
        <button key={v} type="button" className="menu-choice" title={describeValue(field, v, projects)} onClick={() => take('is', v)}>
          <FieldIcon field={field} />
          <span className="menu-label">{describeValue(field, v, projects)}</span>
        </button>
      ))}
    </>
  );
}

type ChipMenu = 'op' | 'values' | 'choice';

type ChipProps = {
  field: ViewField;
  // Undefined on a dashed Threads chip before an op is picked.
  op: MenuOp | undefined;
  values: string[];
  projects: Map<string, string>;
  offered: (field: ViewField) => string[];
  // Dashed: not saved until a value is ticked or an empty op picked.
  pending?: boolean;
  // The menu it opens with.
  start?: ChipMenu;
  setOp: (op: MenuOp, value?: string) => void;
  toggle: (value: string) => void;
  remove: () => void;
  // Or… (And… on an "or" line), when there's room for one.
  choice?: { join: Join; pick: (clause: Raw) => void };
  // Its menu closed by a press outside it or Escape.
  closed?: () => void;
};

// One condition: Field | op ▾ | values | ×. The op opens the field's ops,
// the values a menu to tick several (with Or… for another condition beside
// it), × takes it away. An empty op has no values. Picking is or is not on
// an empty op holds it here, nothing ticked, until a value is: closing the
// menu first leaves the chip as it was.
function Chip({ field, op, values, projects, offered, pending, start, setOp, toggle, remove, choice, closed }: ChipProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [menu, setMenu] = useState<ChipMenu | undefined>(start);
  const [held, setHeld] = useState<'is' | 'isNot'>();
  const close = useCallback(() => {
    setMenu(undefined);
    setHeld(undefined);
    closed?.();
  }, [closed]);
  useOutside(ref, menu !== undefined, close);
  const label = getFieldLabel(field);
  const shownOp = held ?? op;
  const shownValues = held ? [] : values;
  const empty = shownOp !== undefined && isEmptyOp(shownOp);
  const opWord = shownOp === undefined ? 'choose…' : getOpLabel(field, shownOp).toLowerCase();
  const said = shownValues.map((v) => describeValue(field, v, projects)).join(', ');
  const choices = [...offered(field), ...shownValues.filter((v) => !offered(field).includes(v))];
  const whole = `${label} ${opWord}${empty || !said ? '' : ` ${said}`}`;
  const openMenu = (m: ChipMenu) => {
    if (menu === m) close();
    else setMenu(m);
  };
  const pickOp = (o: MenuOp) => {
    if (isEmptyOp(o)) {
      setHeld(undefined);
      setMenu(undefined);
      setOp(o);
    } else if (!pending && op !== undefined && isEmptyOp(op)) {
      setHeld(o as 'is' | 'isNot');
      setMenu('values');
    } else {
      setOp(o);
      setMenu(pending ? 'values' : undefined);
    }
  };
  const tick = (v: string) => {
    if (held) {
      setOp(held, v);
      setHeld(undefined);
      return;
    }
    // The last value going takes the condition, and its menu, with it.
    if (!pending && values.length === 1 && values[0] === v) setMenu(undefined);
    toggle(v);
  };
  return (
    <span className={`view-chip ${pending ? 'pending' : ''}`} ref={ref} title={pending ? 'Not saved until you pick a value' : undefined}>
      <span className="view-chip-part dim">{label}</span>
      <Drop
        open={menu === 'op'}
        trigger={
          <button type="button" className="view-chip-part dim view-chip-op" title={`Change how ${label.toLowerCase()} is matched`} aria-haspopup="menu" aria-expanded={menu === 'op'} onClick={() => openMenu('op')}>
            {shownOp === undefined ? <i className="view-chip-choose">{opWord}</i> : opWord}
            <Icon.ChevronDown />
          </button>
        }
      >
        {listOps(field).map((o) => (
          <MenuChoice key={o} icon={null} label={getOpLabel(field, o)} tip={`${label} ${getOpLabel(field, o).toLowerCase()}`} on={shownOp === o} pick={() => pickOp(o)} />
        ))}
      </Drop>
      {empty || shownOp === undefined ? null : field === 'title' ? (
        <span className="view-chip-part value">{said}</span>
      ) : (
        <Drop
          open={menu === 'values' || menu === 'choice'}
          trigger={
            <button type="button" className="view-chip-part value" title={`Choose which ${label.toLowerCase()} it shows`} aria-haspopup="menu" aria-expanded={menu === 'values'} onClick={() => openMenu('values')}>
              {said || <i className="view-chip-choose">choose…</i>}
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
          ) : (
            <>
              {choices.map((v) => (
                <MenuChoice key={v} toggle icon={<FieldIcon field={field} />} label={describeValue(field, v, projects)} on={shownValues.includes(v)} pick={() => tick(v)} />
              ))}
              {choices.length ? null : <p className="view-menu-empty">No {label.toLowerCase()} on any task yet</p>}
              {choice && !pending && !held ? (
                <>
                  <hr />
                  <button type="button" className="menu-choice" title={choice.join === 'any' ? 'Add another condition, either of which will do' : 'Add another condition that must hold too'} onClick={() => setMenu('choice')}>
                    <Icon.Plus />
                    <span className="menu-label">{choice.join === 'any' ? 'Or…' : 'And…'}</span>
                    <Icon.Chevron />
                  </button>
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
type Draft = { field: ViewField; op: MenuOp | undefined };
const draftFor = (field: ViewField): Draft => ({ field, op: field === 'threads' ? undefined : 'is' });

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
// never hands its open menu, or an op held from an empty one, to another.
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
export function ConditionLine({ view, tasks, projects, change: save, edit, undo }: { view: Raw; tasks: ProjectTask[]; projects: Map<string, string>; change: (next: Raw) => void; edit: () => void; undo?: () => void }) {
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
  const offered = (field: ViewField) => listFieldValues(field, tasks, projects);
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
    return (
      <Chip
        key={`${shape}|${key}`}
        field={clause.field}
        op={readOp(clause)}
        values={clause.values}
        projects={projects}
        offered={offered}
        start={opened?.key === key ? opened.menu : undefined}
        setOp={(op, value) => change(setOp(view, at, op, value))}
        toggle={(v) => change(toggleValue(view, at, v))}
        remove={() => change(removeCondition(view, at))}
        choice={hasRoomForChoice(view, at) ? { join: getChoiceJoin(view, at), pick: (c) => change(addChoice(view, at, c)) } : undefined}
        closed={forget}
      />
    );
  };

  // A dashed chip: its op changes here; a value ticked or an empty op picked
  // finishes it (`done`); its menu closing with neither drops it.
  const draftChip = (draft: Draft, setDraft: (d: Draft) => void, done: (clause: Raw) => void, gone: () => void, key: string) => {
    const take = (op: MenuOp | undefined, value?: string) => {
      const clause = op === undefined ? undefined : makeClause(draft.field, op, value);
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
        start={draft.op === undefined ? 'op' : 'values'}
        setOp={(op) => (isEmptyOp(op) ? take(op) : setDraft({ ...draft, op }))}
        toggle={(v) => take(draft.op, v)}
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
          key="group-0"
          field={firstClause.field}
          op={readOp(firstClause)}
          values={firstClause.values}
          projects={projects}
          offered={offered}
          start={opened?.key === 'group-0' ? opened.menu : undefined}
          setOp={(op, value) => update(setOp(alone(first), { entry: 0 }, op, value))}
          toggle={(v) => update(toggleValue(alone(first), { entry: 0 }, v))}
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
// after an empty op.
const opensValues = (clause: Raw) => {
  const read = readClause(clause);
  return !!read && !isEmptyOp(readOp(read));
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
function GroupAdd({ open, setOpen, room, pick }: { open: boolean; setOpen: (open: boolean) => void; room: boolean; pick: (field: ViewField) => void }) {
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
