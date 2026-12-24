// The month calendar a chip's date op picks from (view-top.tsx), the
// website's only one: Monday first, with quick picks beside it for one day,
// or two clicks for `between`, the first day then the last, in either order.
// The chip holds the first (`first`), so it can show it. Arrows move the
// day, Page Up and Page Down the month, Enter picks, Escape closes (the
// chip's own press-outside does that). The date maths is days.ts.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { addDays, addMonths, describeDay, getMonday, isSameMonth, listQuickDays, listWeeks, nameDay, nameMonth, WEEKDAYS } from './days';
import * as Icon from './icons';

type DayCalendarProps = {
  // What a pick means, for its tooltips: "due date is before".
  what: string;
  // The saved day, or the first and last; none on a chip with none yet.
  days: string[];
  today: string;
  // For between: the first day once it's clicked, and that click.
  between?: { first?: string; start: (day: string) => void };
  // The day, or both of them.
  pick: (days: string[]) => void;
  // Escape, before the chip closes it: the focus goes back to the chip.
  leave: () => void;
  // Under the month: the chip's Or…
  foot?: ReactNode;
};

const STEPS: Record<string, (day: string) => string> = {
  ArrowLeft: (day) => addDays(day, -1),
  ArrowRight: (day) => addDays(day, 1),
  ArrowUp: (day) => addDays(day, -7),
  ArrowDown: (day) => addDays(day, 7),
  Home: getMonday,
  End: (day) => addDays(getMonday(day), 6),
  PageUp: (day) => addMonths(day, -1),
  PageDown: (day) => addMonths(day, 1),
};

export function DayCalendar({ what, days, today, between, pick, leave, foot }: DayCalendarProps) {
  const first = between?.first;
  // The day the arrows are on, and a day of the month showing. A click on a
  // day of the next month leaves the page where it is, so the same day can
  // be clicked again as the last.
  const [cursor, setCursor] = useState(first ?? days[0] ?? today);
  const [page, setPage] = useState(cursor);
  const moveTo = (day: string) => {
    setCursor(day);
    setPage(day);
  };
  // The day the pointer or the arrows are on, for the range before its last
  // day is picked.
  const [over, setOver] = useState<string>();
  const cell = useRef<HTMLButtonElement>(null);
  // The day takes the focus as the calendar opens and as a key moves it, but
  // not from the month's own arrows.
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current) cell.current?.focus({ preventScroll: true });
    follow.current = false;
  }, [cursor]);

  const range = first ? [first, over ?? first].sort() : days;
  const [from, to = from] = range as [string | undefined, string?];
  const click = (day: string) => {
    if (!between) pick([day]);
    else if (first) pick([first, day].sort());
    else {
      setCursor(day);
      between.start(day);
    }
  };
  const press = (e: KeyboardEvent) => {
    const move = STEPS[e.key];
    if (!move) return;
    e.preventDefault();
    follow.current = true;
    const to = move(cursor);
    setOver(to);
    moveTo(to);
  };
  const turn = (by: number) => moveTo(addMonths(page, by));
  const step = first ? 'Pick the last day' : 'Pick the first day';

  return (
    <div className={`day-cal ${between ? '' : 'with-quick'}`} onKeyDown={(e) => e.key === 'Escape' && leave()}>
      {between ? null : (
        <div className="day-cal-quick">
          {listQuickDays(today).map(({ label, day }) => (
            <button key={label} type="button" className="menu-choice" title={`${label}: ${what} ${nameDay(day)}`} onClick={() => pick([day])}>
              <span className="menu-label">{label}</span>
              <span className="menu-note">{describeDay(day, today)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="day-cal-month">
        {between ? (
          <p className="day-cal-step" role="status">
            {step}
          </p>
        ) : null}
        <div className="day-cal-head">
          <button type="button" className="day-cal-turn" title="The month before" aria-label="The month before" onClick={() => turn(-1)}>
            <Icon.Back />
          </button>
          <b aria-live="polite">{nameMonth(page)}</b>
          <button type="button" className="day-cal-turn" title="The month after" aria-label="The month after" onClick={() => turn(1)}>
            <Icon.Chevron />
          </button>
        </div>
        <div className="day-cal-grid" role="grid" aria-label={nameMonth(page)} onKeyDown={press} onMouseLeave={() => setOver(undefined)}>
          <div role="row" className="day-cal-row names">
            {WEEKDAYS.map((name) => (
              <span key={name} role="columnheader" aria-label={name}>
                {name.slice(0, 2)}
              </span>
            ))}
          </div>
          {listWeeks(page).map((week, n) => (
            <div key={n} role="row" className="day-cal-row">
              {week.map((day, column) => {
                if (day === undefined) return <span key={`gap-${column}`} role="gridcell" />;
                const inside = from !== undefined && day >= from && day <= to!;
                const end = inside && (day === from || day === to);
                const look = [end ? 'end' : inside ? 'inside' : '', from !== to && day === from ? 'opens' : '', from !== to && day === to ? 'closes' : '', day === today ? 'today' : '', isSameMonth(day, page) ? '' : 'other'];
                return (
                  <button
                    key={day}
                    ref={day === cursor ? cell : undefined}
                    type="button"
                    role="gridcell"
                    className={`day-cal-day ${look.filter(Boolean).join(' ')}`}
                    tabIndex={day === cursor ? 0 : -1}
                    aria-selected={inside}
                    aria-current={day === today ? 'date' : undefined}
                    aria-label={nameDay(day)}
                    title={between ? `${step}: ${nameDay(day)}` : `${what} ${nameDay(day)}`}
                    onMouseEnter={() => setOver(day)}
                    onClick={() => click(day)}
                  >
                    {Number(day.slice(8))}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {foot ? <div className="day-cal-foot">{foot}</div> : null}
    </div>
  );
}
