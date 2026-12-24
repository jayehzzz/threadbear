// Days as text ("2026-12-25"), for a saved view's date ops (task-views.ts)
// and the month calendar that picks one (day-calendar.tsx): reading and
// moving them, the calendar's weeks and quick picks, and how a chip says
// them. No clock or time zone in here: "today" is passed in. No React, so
// the tests run it bare: node --test web/src/days.test.ts
export const DAY_MS = 86_400_000;

// Days since 1970-01-01, a month or day past its end rolling over. (Not
// Date.UTC, which reads years up to 99 as 1900 and after.)
export function dayNumber(year: number, month: number, day: number): number {
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  return Math.floor(at.getTime() / DAY_MS);
}

// "YYYY-MM-DD" as a day number, undefined when it isn't a real day.
export function findPlainDay(text: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = dayNumber(y, mo, d);
  const at = new Date(day * DAY_MS);
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d ? day : undefined;
}

// How far into its week a day number is, Monday 0 to Sunday 6.
export const countFromMonday = (day: number) => (((day + 3) % 7) + 7) % 7;

const FIRST = dayNumber(0, 1, 1);
const LAST = dayNumber(9999, 12, 31);

// A day number as text, kept to the years four digits can say.
const writeDay = (day: number) => new Date(Math.min(LAST, Math.max(FIRST, day)) * DAY_MS).toISOString().slice(0, 10);

const readParts = (day: string) => day.split('-').map(Number) as [number, number, number];
const numberOf = (day: string) => dayNumber(...readParts(day));

export const addDays = (day: string, by: number) => writeDay(numberOf(day) + by);

// The same day another month, or that month's last when it's shorter.
export function addMonths(day: string, by: number): string {
  const [y, m, d] = readParts(day);
  const last = dayNumber(y, m + by + 1, 0);
  return writeDay(Math.min(dayNumber(y, m + by, 1) + d - 1, last));
}

export const getMonday = (day: string) => addDays(day, -countFromMonday(numberOf(day)));

export const isSameMonth = (a: string, b: string) => a.slice(0, 7) === b.slice(0, 7);

// The six weeks a month's page shows, Monday first, with the days either
// side that fill them: always six, so the page keeps its height. A day
// outside the years four digits can say is a gap.
export function listWeeks(day: string): (string | undefined)[][] {
  const first = numberOf(`${day.slice(0, 8)}01`);
  const start = first - countFromMonday(first);
  return Array.from({ length: 6 }, (_, week) =>
    Array.from({ length: 7 }, (_, n) => {
      const at = start + week * 7 + n;
      return at < FIRST || at > LAST ? undefined : writeDay(at);
    }),
  );
}

// The day it is in this browser at `nowMs`.
export function getToday(nowMs: number): string {
  const at = new Date(nowMs);
  return writeDay(dayNumber(at.getFullYear(), at.getMonth() + 1, at.getDate()));
}

// The calendar's quick picks, as the Mac's DuePreset
// (desktop/core/src/task_capture.rs): the weekend and next week are the
// coming Saturday and Monday, never today.
export function listQuickDays(today: string): { label: string; day: string }[] {
  const ahead = (weekday: number) => addDays(today, (weekday - countFromMonday(numberOf(today)) + 7) % 7 || 7);
  const [y, m] = readParts(today);
  return [
    { label: 'Today', day: today },
    { label: 'Tomorrow', day: addDays(today, 1) },
    { label: 'This weekend', day: ahead(5) },
    { label: 'Next week', day: ahead(0) },
    { label: 'In 2 weeks', day: addDays(today, 14) },
    { label: 'End of month', day: writeDay(dayNumber(y, m + 1, 0)) },
  ];
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// "December 2026", over the calendar.
export function nameMonth(day: string): string {
  const [y, m] = readParts(day);
  return `${MONTHS[m - 1]} ${y}`;
}

// "Friday 25 December 2026", for a day's tooltip.
export function nameDay(day: string): string {
  return `${WEEKDAYS[countFromMonday(numberOf(day))]} ${readParts(day)[2]} ${nameMonth(day)}`;
}

// "25 Dec", with the year when it isn't today's: "25 Dec 2027".
export function describeDay(day: string, today: string): string {
  const [y, m, d] = readParts(day);
  return `${d} ${MONTHS[m - 1].slice(0, 3)}${y === readParts(today)[0] ? '' : ` ${y}`}`;
}

// A date op's days: one, or "25 Dec – 31 Dec" (one when both are the same).
export function describeDays(days: string[], today: string): string {
  return [...new Set(days)].map((day) => describeDay(day, today)).join(' – ');
}
