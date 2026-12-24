import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, addMonths, describeDay, describeDays, findPlainDay, getMonday, getToday, listQuickDays, listWeeks, nameDay, nameMonth } from './days.ts';

test('days and months move across a year end and a leap February', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2027-02-28', 1), '2027-03-01');
  assert.equal(addMonths('2026-12-25', 1), '2027-01-25');
  assert.equal(addMonths('2027-01-15', -1), '2026-12-15');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29', "a shorter month's last day");
  assert.equal(addMonths('2027-03-31', -1), '2027-02-28');
  assert.equal(addMonths('2026-12-31', 14), '2028-02-29');
  assert.equal(addDays('9999-12-31', 1), '9999-12-31', 'never a year of five digits');
  assert.equal(addMonths('0000-01-01', -1), '0000-01-01');
});

test("a month's page: six weeks from the Monday on or before the 1st", () => {
  assert.equal(getMonday('2026-12-25'), '2026-12-21');
  assert.equal(getMonday('2026-12-21'), '2026-12-21');
  assert.equal(getMonday('2026-12-27'), '2026-12-21', 'Sunday ends the week');
  const december = listWeeks('2026-12-25');
  assert.equal(december.length, 6);
  assert.ok(december.every((w) => w.length === 7));
  assert.equal(december[0][0], '2026-11-30');
  assert.equal(december[0][1], '2026-12-01');
  assert.equal(december[4][4], '2027-01-01');
  assert.equal(december[5][6], '2027-01-10');
  const leap = listWeeks('2028-02-10');
  assert.equal(leap[0][0], '2028-01-31');
  assert.ok(leap.flat().includes('2028-02-29'));
  assert.equal(listWeeks('2027-02-14')[0][0], '2027-02-01', 'a month that starts on a Monday');
  assert.equal(new Set(leap.flat()).size, 42);
  // Past the years four digits can say there's a gap, not a day twice.
  const last = listWeeks('9999-12-31').flat();
  assert.equal(last.filter((day) => day === '9999-12-31').length, 1);
  assert.equal(last.at(-1), undefined);
  assert.ok(listWeeks('0000-01-01').flat().includes('0000-01-01'));
});

test('the quick picks, as the Mac has them', () => {
  const days = (today: string) => listQuickDays(today).map((q) => q.day);
  assert.deepEqual(listQuickDays('2026-12-22').map((q) => q.label), ['Today', 'Tomorrow', 'This weekend', 'Next week', 'In 2 weeks', 'End of month']);
  assert.deepEqual(days('2026-12-22'), ['2026-12-22', '2026-12-23', '2026-12-26', '2026-12-28', '2027-01-05', '2026-12-31']);
  assert.deepEqual(days('2026-12-26').slice(2, 4), ['2027-01-02', '2026-12-28'], 'on a Saturday the weekend is the next one');
  assert.deepEqual(days('2026-12-28').slice(2, 4), ['2027-01-02', '2027-01-04'], 'on a Monday next week is the next one');
  assert.equal(days('2028-02-03')[5], '2028-02-29');
  assert.equal(days('2026-12-31')[5], '2026-12-31');
});

test('a day in words: the year only when it is not this one', () => {
  assert.equal(describeDay('2026-12-25', '2026-12-22'), '25 Dec');
  assert.equal(describeDay('2027-12-05', '2026-12-22'), '5 Dec 2027');
  assert.equal(describeDays(['2026-12-25', '2027-01-03'], '2026-12-22'), '25 Dec – 3 Jan 2027');
  assert.equal(describeDays(['2026-12-25', '2026-12-25'], '2026-12-22'), '25 Dec');
  assert.equal(nameDay('2026-12-25'), 'Friday 25 December 2026');
  assert.equal(nameMonth('2028-02-29'), 'February 2028');
});

test('only a real day written YYYY-MM-DD is one, and today is the local day', () => {
  for (const text of ['2026-02-29', '2026-13-01', '2026-1-01', ' 2026-01-01', '2026-01-01T00:00:00Z', 'today']) assert.equal(findPlainDay(text), undefined, text);
  assert.equal(findPlainDay('1970-01-02'), 1);
  assert.equal(getToday(new Date(2026, 11, 31, 23, 59).getTime()), '2026-12-31');
  assert.equal(getToday(new Date(2027, 0, 1, 0, 1).getTime()), '2027-01-01');
});
