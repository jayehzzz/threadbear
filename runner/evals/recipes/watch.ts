// One complete score = three pairs on the same suite. Keep old scores when
// instructions change, but never compare different questions or graders.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Comparison } from './cases.ts';
import { buildTrial, scoreTrial } from './compare.ts';

type Job = { revision: number; recipe: string; model: string; month: string; questions: string; prompt: string };
type Score = Job & { evidence?: string; finished?: string; on: number; off: number; controls: number; total: number };
type Watch = {
  known: string[];
  anchor: string;
  pending: string[];
  history: Score[];
  retries: Record<string, { count: number; after: number }>;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mailGrader = digest(fs.readFileSync(new URL('../../src/mail-watch.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n'));
const grader = digest(['compare.ts', 'run.ts', 'clean.sh'].map(name =>
  fs.readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n')));

export function startWatch(models: string[], anchor: string): Watch {
  return { known: [...models], anchor, pending: [], history: [], retries: {} };
}

export function planWatch(state: Watch, suites: Comparison[], models: string[], month: string, now = Date.now()): Job | undefined {
  if (!models.includes(state.anchor)) throw new Error('Reference model unavailable: ' + state.anchor);
  for (const model of models) {
    if (state.known.includes(model)) continue;
    state.known.push(model);
    state.pending.push(model);
  }
  const jobs = suites.map(s => ({
    revision: state.history.filter(r => r.model === state.anchor && r.recipe === s.id).length,
    recipe: s.id, month, questions: digest([grader, s.id === 'email-watcher' ? mailGrader : '', s.cases, buildTrial(s, false)]),
    prompt: digest(buildTrial(s, true)),
  }));
  const due = (job: Job) => (state.retries[watchKey(job)]?.after ?? 0) <= now;
  for (const job of jobs) {
    const previous = state.history.findLast(r => r.recipe === job.recipe && r.model === state.anchor);
    const target = { ...job, model: state.anchor };
    if (due(target) && (previous?.month !== month || previous.prompt !== job.prompt || previous.questions !== job.questions)) return target;
  }
  for (const model of [...state.pending]) {
    if (!models.includes(model)) continue;
    let waitingForReference = false;
    const earlier = state.known.slice(0, state.known.indexOf(model));
    for (const job of jobs) {
      const matches = (s: Score) => s.recipe === job.recipe && s.questions === job.questions && s.prompt === job.prompt;
      if (state.history.some(s => s.model === model && matches(s))) continue;
      // A failed challenger must not keep retesting unrelated edits forever.
      const target = { ...job, model };
      const failed = (candidate: Job) => (state.retries[watchKey(candidate)]?.count ?? 0) >= 3;
      if (failed(target)) continue;
      if (!state.history.some(s => s.model === state.anchor && matches(s))) {
        waitingForReference = true;
        continue;
      }
      // Refresh the previous model if an edit made its scores incomparable.
      const previous = earlier.findLast(id => id !== state.anchor && models.includes(id)
        && state.history.some(s => s.model === id && s.recipe === job.recipe));
      if (previous && !state.history.some(s => s.model === previous && matches(s))) {
        const refresh = { ...job, model: previous };
        if (!failed(refresh)) return refresh;
      }
      return target;
    }
    if (!waitingForReference) state.pending = state.pending.filter(id => id !== model);
  }
  return undefined;
}

function watchKey(job: Job): string {
  return digest([job.revision, job.model, job.recipe, job.month, job.questions, job.prompt]);
}

export function finishWatch(state: Watch, score: Score): string {
  const reference = score.model === state.anchor;
  const earlier = state.known.slice(0, state.known.indexOf(score.model));
  const comparable = (s: Score) => s.recipe === score.recipe && s.questions === score.questions
    && (reference ? s.model === state.anchor : s.prompt === score.prompt && s.model !== score.model);
  const previousModel = earlier.findLast(id => id !== state.anchor && state.history.some(s => s.model === id && comparable(s)));
  const previous = state.history.findLast(s => s.model === previousModel && comparable(s));
  const anchor = state.history.findLast(s => s.model === state.anchor && comparable(s));
  state.history.push(score);
  delete state.retries[watchKey(score)];
  const line = (s: Score) => s.model + ' ' + s.on + '/' + s.total + ' correct with recipe (' + s.controls + ' controls), ' + s.off + '/' + s.total + ' without';
  const drops: string[] = [];
  for (const prior of new Set([previous, anchor])) {
    if (prior && (score.on < prior.on || score.controls < prior.controls)) drops.push(line(prior) + ' → ' + line(score));
  }
  return drops.length ? score.recipe + ' dropped. ' + drops.join('\n') : '';
}

// A schedule check has five minutes. Run at most one pair (two 90s calls),
// and checkpoint each validated reply pair before returning to the scheduler.
export function runWatchStep(root: string, state: Watch, job: Job, suite: Comparison,
  run: (round: number, file: string) => void, now = Date.now()): string {
  const key = watchKey(job);
  const dir = path.join(root, key);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const score = { ...job, evidence: key, finished: new Date(now).toISOString(), on: 0, off: 0, controls: 0, total: 0 };
  let ran = false;
  for (let round = 1; round <= 3; round++) {
    const file = path.join(dir, round + '.jsonl');
    const saved = fs.existsSync(file);
    if (!saved && ran) return '';
    const temp = file + '.' + process.pid + '.' + now + '.tmp';
    try {
      if (!saved) {
        run(round, temp);
        ran = true;
      }
      const pair = JSON.parse(fs.readFileSync(saved ? file : temp, 'utf8'));
      const offset = (round - 1) % suite.cases.length;
      const rotated = { ...suite, cases: [...suite.cases.slice(offset), ...suite.cases.slice(0, offset)] };
      if (pair.model !== job.model || pair.round !== round || digest(pair.suite) !== digest(rotated)) {
        throw new Error('Inputs changed during the check');
      }
      const off = scoreTrial(rotated, pair.off.text);
      const on = scoreTrial(rotated, pair.on.text);
      score.on += on.filter(c => c.pass).length;
      score.off += off.filter(c => c.pass).length;
      score.controls += on.filter(c => c.control && c.pass).length;
      score.total += on.length;
      if (!saved) {
        fs.renameSync(temp, file);
        delete state.retries[key];
      }
    } catch (error) {
      if (saved) fs.renameSync(file, file + '.' + now + '.invalid');
      else fs.rmSync(temp, { force: true });
      const count = (state.retries[key]?.count ?? 0) + 1;
      state.retries[key] = { count, after: now + (count < 3 ? 0 : 24 * 3600_000) };
      const reason = (error as Error).message.slice(0, 500);
      fs.appendFileSync(path.join(dir, 'failures.log'), new Date(now).toISOString() + ' round ' + round + ' ' + reason + '\n', { mode: 0o600 });
      return count === 3 ? `Could not score ${job.recipe} on ${job.model} after three attempts. See ${dir}/failures.log` : '';
    }
  }
  return finishWatch(state, score);
}
