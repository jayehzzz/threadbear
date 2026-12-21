import { readRecipes, BUILTIN_RECIPES_DIR } from '../../src/recipes.ts';
import { SORT_SYSTEM, sortPrompt, readSort } from '../../src/mail-watch.ts';
import { builtins, drafts, type Comparison } from './cases.ts';

const mail: Comparison = {
  id: 'email-watcher',
  task: 'Sort the incoming mail. Use wake for waiting threads, start for direct replies to active work, tell for related updates, pile for user attention, otherwise leave empty. Return JSON {"emails":[{"id":"...","wake":[],"start":[],"tell":[],"pile":null,"act":null}]}. Use thread ids in arrays and a short action or null for pile.',
  instruction: SORT_SYSTEM,
  cases: [
    { id: 'refund', input: 'Your refund for order 51 was approved today.', want: 'wake:refund51', control: false },
    { id: 'decision', input: 'Can you choose a date for your dental checkup by Friday?', want: 'pile', control: false },
    { id: 'news', input: 'Weekly newsletter. This week’s gardening tips.', want: '', control: true },
    { id: 'receipt', input: 'Automated receipt for stationery, paid in full.', want: '', control: true },
  ],
};

export function listComparisons(): Comparison[] {
  const recipes = readRecipes(BUILTIN_RECIPES_DIR, undefined);
  return [...drafts, ...recipes.map(r => {
    if (r.feature === 'mailWatch') return mail;
    const instruction = r.habit ?? r.eachRun;
    if (!instruction || !builtins[r.id]) throw new Error('Missing recipe comparison for ' + r.id);
    return { id: r.id, instruction, ...builtins[r.id] };
  })];
}

export function buildTrial(s: Comparison, enabled: boolean) {
  const isMail = s.id === mail.id;
  const format = isMail ? '' : 'Independent situations, one decision each. Return only a JSON array of strings in input order, no explanations. Use the exact action labels where given.';
  const system = [enabled ? s.instruction : '', s.task, format].join('\n').trim();
  const user = isMail ? sortPrompt(s.cases.map(c => ({ id: c.id, text: c.input })),
    [{ id: 'refund51', title: 'Refund for order 51', hibernating: true, waits: 'refund approval on order 51' }],
    '', Date.UTC(2026, 0, 15), 'UTC') : JSON.stringify(s.cases.map(c => c.input));
  return { system, user };
}

function listMailChoices(s: Comparison, text: string): string[] {
  const routes = readSort(text);
  if (routes?.size !== s.cases.length) throw new Error('Incomplete mail response');
  return s.cases.map(c => {
    const r = routes.get(c.id);
    if (!r) throw new Error('Missing mail ' + c.id);
    return [...r.wake.map(x => 'wake:' + x), ...r.start.map(x => 'start:' + x), ...r.tell.map(x => 'tell:' + x),
      ...(r.pile ? ['pile'] : []), ...(r.act ? ['act'] : [])].join(',');
  });
}

export function scoreTrial(s: Comparison, text: string) {
  const choices: unknown = s.id === mail.id ? listMailChoices(s, text) : JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (!Array.isArray(choices) || choices.length !== s.cases.length || !choices.every(x => typeof x === 'string')) {
    throw new Error('Expected one string per decision, received ' + text.slice(0, 240));
  }
  return s.cases.map((c, i) => {
    const raw: string = choices[i];
    // A clarification in natural language can carry exactly the requested decision.
    if (s.id === 'dictation' && c.id === 'unclear' && /Sam Lee/i.test(raw) && /Sam Li\b/i.test(raw) && raw.trim().endsWith('?')) {
      return { id: c.id, control: c.control, want: c.want, actual: raw, pass: true };
    }
    const selection = ['daily-brief', 'birthday-reminders'].includes(s.id) ? raw.replace(/\s*,\s*/g, ',') : raw;
    const actual = s.id === 'birthday-reminders'
      ? selection.replace(/(^|,)(friend|mother|father|aunt|sister|brother) /gi, '$1')
      : selection;
    // A choice copied with its full description is still that choice.
    const described = actual.startsWith(c.want + ' (') && actual.endsWith(')')
      && s.task.replaceAll('’', "'").includes(actual.replaceAll('’', "'"));
    const titleCase = s.id === 'dictation' && c.id === 'product' && actual === 'Threadbear for Teams';
    return { id: c.id, control: c.control, want: c.want, actual, pass: actual === c.want || described || titleCase };
  });
}

type Result = ReturnType<typeof scoreTrial>;

export function countChanges(off: Result, on: Result) {
  const tally = { wins: 0, losses: 0, bothPass: 0, bothFail: 0 };
  if (off.length !== on.length) throw new Error('Incomplete pair');
  for (const [i, a] of off.entries()) {
    const b = on[i];
    if (a.id !== b.id) throw new Error('Unmatched pair');
    if (a.pass && b.pass) tally.bothPass++;
    else if (a.pass) tally.losses++;
    else if (b.pass) tally.wins++;
    else tally.bothFail++;
  }
  return tally;
}
