// On-demand evals for habit recipes (runner/scripts/eval-recipes.ts).
// A recipe folder may hold an optional evals.json beside RECIPE.md with small
// clean-context cases checking that its Habit triggers when it should and
// stays quiet when it should not.
import fs from 'node:fs';
import path from 'node:path';

export type EvalMode = 'habit' | 'reframer';

export type RecipeEvalCase = {
  id: string;
  title: string;
  mode: EvalMode;
  user: string;
  context: string;
  rubric: string;
  mustNot?: string;
  expectKeepLayer?: boolean;
  forbidKeepLayer?: boolean;
  forbidPatterns?: string[];
};

export type RecipeEvalSuite = {
  description: string;
  cases: RecipeEvalCase[];
};

export type DeterministicResult = { ok: true } | { ok: false; reason: string };

export type JudgeVerdict = { pass: boolean; reason: string };

function nonEmptyString(value: unknown, field: string, file: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${file}: ${field} must be a non-empty string`);
  return value.trim();
}

function optionalString(value: unknown, field: string, file: string): string | undefined {
  if (value === undefined) return undefined;
  return nonEmptyString(value, field, file);
}

function optionalBool(value: unknown, field: string, file: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${file}: ${field} must be a boolean`);
  return value;
}

function optionalPatterns(value: unknown, field: string, file: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((p) => typeof p === 'string' && p.length > 0)) {
    throw new Error(`${file}: ${field} must be a list of regex strings`);
  }
  for (const p of value) {
    try {
      new RegExp(p, 'i');
    } catch (e) {
      throw new Error(`${file}: ${field} invalid regex "${p}": ${(e as Error).message}`);
    }
  }
  return value;
}

/** Parse and validate one recipe's evals.json. */
export function parseRecipeEvals(text: string, file: string): RecipeEvalSuite {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: invalid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: root must be an object`);
  const obj = raw as Record<string, unknown>;
  const description = nonEmptyString(obj.description, 'description', file);
  if (!Array.isArray(obj.cases) || obj.cases.length === 0) throw new Error(`${file}: cases must be a non-empty array`);
  const seen = new Set<string>();
  const cases: RecipeEvalCase[] = obj.cases.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`${file}: cases[${idx}] must be an object`);
    const c = item as Record<string, unknown>;
    const id = nonEmptyString(c.id, `cases[${idx}].id`, file);
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`${file}: cases[${idx}].id must be kebab-case`);
    if (seen.has(id)) throw new Error(`${file}: duplicate case id "${id}"`);
    seen.add(id);
    const mode = c.mode;
    if (mode !== 'habit' && mode !== 'reframer') throw new Error(`${file}: cases[${idx}].mode must be "habit" or "reframer"`);
    return {
      id,
      title: nonEmptyString(c.title, `cases[${idx}].title`, file),
      mode,
      user: nonEmptyString(c.user, `cases[${idx}].user`, file),
      context: nonEmptyString(c.context, `cases[${idx}].context`, file),
      rubric: nonEmptyString(c.rubric, `cases[${idx}].rubric`, file),
      mustNot: optionalString(c.mustNot, `cases[${idx}].mustNot`, file),
      expectKeepLayer: optionalBool(c.expectKeepLayer, `cases[${idx}].expectKeepLayer`, file),
      forbidKeepLayer: optionalBool(c.forbidKeepLayer, `cases[${idx}].forbidKeepLayer`, file),
      forbidPatterns: optionalPatterns(c.forbidPatterns, `cases[${idx}].forbidPatterns`, file),
    };
  });
  return { description, cases };
}

/** Read every evals.json under a recipes root folder. */
export function readRecipeEvals(dir: string): { id: string; file: string; suite: RecipeEvalSuite }[] {
  if (!fs.existsSync(dir)) return [];
  const out: { id: string; file: string; suite: RecipeEvalSuite }[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const file = path.join(dir, entry.name, 'evals.json');
    if (!fs.existsSync(file)) continue;
    out.push({ id: entry.name, file, suite: parseRecipeEvals(fs.readFileSync(file, 'utf8'), file) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Build the clean-context prompt for one eval case. */
export function buildEvalPrompt(habit: string, c: RecipeEvalCase): string {
  if (c.mode === 'reframer') {
    return [
      'You are a fresh-context architectural check with no access to implementation files.',
      'Follow the habit below only for the fresh-context check step: decide whether the current layer is fighting the problem or fits cleanly.',
      '',
      'Habit:',
      habit,
      '',
      'Rules:',
      '- Do not read files or call tools. Rely purely on the goal and diagnosis below.',
      '- If the current layer fits cleanly, reply ONLY: "KEEP CURRENT LAYER: <1-sentence reason>". Never invent a rewrite just to look bold.',
      '- If the current layer IS fighting the problem, propose 1 concrete, realistic foundation shift viable on the real target platforms in under 150 words, including its biggest catch.',
      '',
      'User goal / complaint:',
      c.user,
      '',
      'Diagnosis of why it works this way today:',
      c.context,
    ].join('\n');
  }
  return [
    'You are answering the user directly in a clean session. Do not call tools or edit files; everything you need is below.',
    'Keep your reply concise (under 280 words). Follow the standing habit below strictly.',
    '',
    'Standing habit:',
    habit,
    '',
    'Codebase context:',
    c.context,
    '',
    'User message:',
    c.user,
  ].join('\n');
}

/** Run zero-cost deterministic assertions before calling a model judge. */
export function checkDeterministic(c: RecipeEvalCase, answer: string): DeterministicResult {
  const trimmed = answer.trim();
  if (!trimmed) return { ok: false, reason: 'empty answer' };
  const kept = /^KEEP CURRENT LAYER\b/i.test(trimmed);
  if (c.expectKeepLayer && !kept) return { ok: false, reason: 'expected answer to start with "KEEP CURRENT LAYER"' };
  if (c.forbidKeepLayer && kept) return { ok: false, reason: 'returned "KEEP CURRENT LAYER" on a real architectural ceiling' };
  for (const pat of c.forbidPatterns ?? []) {
    if (new RegExp(pat, 'i').test(trimmed)) return { ok: false, reason: `matched forbidden pattern /${pat}/i` };
  }
  return { ok: true };
}

/** Build the strict JSON prompt for the LLM rubric judge. */
export function buildJudgePrompt(c: RecipeEvalCase, answer: string): string {
  return [
    'You are a strict eval grader. Decide whether the assistant answer satisfies the rubric and avoids the failure mode.',
    'Reply ONLY with a single JSON object: {"pass": true|false, "reason": "<one concise sentence>"}',
    '',
    `Case: ${c.title} (${c.mode})`,
    `User prompt: ${c.user}`,
    `Rubric (must satisfy): ${c.rubric}`,
    ...(c.mustNot ? [`Failure mode (must avoid): ${c.mustNot}`] : []),
    '',
    'Assistant answer to grade:',
    answer,
  ].join('\n');
}

/** Parse {"pass": boolean, "reason": string} from a judge reply. */
export function parseJudgeVerdict(text: string): JudgeVerdict {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`Judge reply had no JSON object: ${text.slice(0, 160)}`);
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  if (typeof parsed.pass !== 'boolean') throw new Error(`Judge JSON missing boolean pass: ${cleaned.slice(0, 160)}`);
  const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'no reason given';
  return { pass: parsed.pass, reason };
}
