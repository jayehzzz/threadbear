// settings.get and settings.update (docs/protocol.md): the runner's side
// of the Settings window. Everything lives in runner.json.
import { DEFAULT_LAB_REVIEWERS, labReviewerProblem, parseLabReviewers, ticked, type LabReviewer } from './lab-reviewers.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { expandHome, parseSmallJobProviders, peekRunnerJson, readRunnerJson, smallJobProviderProblem, writeRunnerJson } from './config.ts';
import { ErrorCode, RpcError, type Provider } from './protocol.ts';
import type { Notification } from './runner.ts';
import type { Models } from './models/index.ts';
import type { BringInSetting } from './bring-in.ts';
import { DEFAULT_BRING_IN_DAYS, parseBringIn } from './bring-in.ts';
import { EXPERIMENTS, REMOVED_EXPERIMENTS, experimentOn, type Experiment } from './experiments.ts';

// One experiment as Settings > General lists it, with its switch.
type ExperimentSetting = {
  id: string;
  name: string;
  // The guide's paragraph (experiments/<id>.md, "What it does").
  does: string;
  on: boolean;
};

export type Settings = {
  defaultCwd: string;
  idleMinutes: number;
  maxLiveCLIs: number;
  followMain: boolean;
  bulletReplies: boolean;
  oneReply: boolean;
  // Review by another lab (runner/lab-review.ts).
  labReview: boolean;
  // Who reviews, in order (lab-reviewers.ts): runner.json's list, or the
  // default when it has none.
  labReviewers: LabReviewer[];
  // Who reviews a big or risky change, all at once, and how many lines make
  // a change big (lab-review.ts, panelChange).
  labPanel: LabReviewer[];
  labPanelLines: number;
  // Keep the Mac awake while threads work (keep-awake.ts). Only on a Mac:
  // left out elsewhere, so Settings shows no switch for it.
  keepAwake?: boolean;
  // How often a fork's runner starts a thread to bring in Mike's releases
  // (bring-in.ts): every so many days, 'important' or 'off'.
  bringIn: BringInSetting;
  // A thread suggesting work when a login's week is about to go unused
  // (spare-week.ts). runner.json `spareWeek`, on unless it's false.
  spareWeek: boolean;
  // Quiet inbox for your own threads (runner/inbox-guess.ts): a strong model
  // archives finished threads you didn't need to see. runner.json `quietInbox`,
  // off unless true.
  quietInbox: boolean;
  // Hold a thread outside content reaches with nobody watching
  // (runner/outside.ts): Auto at most, sends ask first, till Mike writes.
  // runner.json `outsideHold`, on unless false. Only the user's apps change
  // it: a thread's key is refused (rpc-gate.ts).
  outsideHold: boolean;
  // A pull request a thread opens is watched for it from then on, as if its
  // auto-fix wand had been clicked (runner/pr-watch.ts). runner.json
  // `prAutoFix`, on unless false.
  prAutoFix: boolean;
  // Where, beyond the gh login's own repos, and where never: runner.json
  // `prAutoFixAlso` and `prAutoFixNever` (owners, owner/repo, or "*").
  prAutoFixAlso: string[];
  prAutoFixNever: string[];
  // Full sync (docs/convex-backend.md, "Full sync"): tool output goes to Convex too. What
  // runner.json says, which takes effect when the runner next starts.
  fullSync: boolean;
  models: {
    pool: string | null;
    privateFolders: string[];
    providers: Provider[] | null;
  };
  // Every experiment there is, oldest first, and whether it's on here.
  experiments: ExperimentSetting[];
};

export type SettingsUpdate = {
  defaultCwd?: string;
  idleMinutes?: number;
  maxLiveCLIs?: number;
  followMain?: boolean;
  bulletReplies?: boolean;
  oneReply?: boolean;
  labReview?: boolean;
  labReviewers?: LabReviewer[];
  labPanel?: LabReviewer[];
  keepAwake?: boolean;
  bringIn?: BringInSetting;
  spareWeek?: boolean;
  quietInbox?: boolean;
  outsideHold?: boolean;
  prAutoFix?: boolean;
  prAutoFixAlso?: string[];
  prAutoFixNever?: string[];
  fullSync?: boolean;
  models?: { pool?: string | null; privateFolders?: string[]; providers?: Provider[] | null };
  // Experiment id to on or off, saved under runner.json `experiments`.
  experiments?: Record<string, boolean>;
};

export class SettingsService {
  private cfg: Config;
  private publish: (n: Notification) => void;
  // The pools there are, so models.pool can be checked; unchecked without.
  private poolIds?: () => string[];
  private experimentList: readonly Experiment[];

  constructor(opts: { config: Config; publish: (n: Notification) => void; poolIds?: () => string[]; experiments?: readonly Experiment[] }) {
    this.cfg = opts.config;
    this.experimentList = opts.experiments ?? EXPERIMENTS;
    this.poolIds = opts.poolIds;
    this.publish = opts.publish;
  }

  get(): Settings {
    return {
      defaultCwd: this.cfg.defaults.cwd,
      idleMinutes: Math.round((this.cfg.idleMs / 60_000) * 100) / 100,
      maxLiveCLIs: this.cfg.maxLive,
      // What the next start will do, which is what the switch means.
      followMain: peekRunnerJson(this.cfg.home).followMain !== false,
      bulletReplies: this.cfg.bulletReplies,
      oneReply: this.cfg.oneReply,
      labReview: this.cfg.labReview,
      labReviewers: (this.cfg.labReviewers ?? DEFAULT_LAB_REVIEWERS).map((r) => ({ ...r })),
      labPanel: (this.cfg.labPanel ?? []).map((r) => ({ ...r })),
      labPanelLines: this.cfg.labPanelLines,
      ...(process.platform === 'darwin' ? { keepAwake: this.cfg.keepAwake } : {}),
      bringIn: bringInSetting(this.cfg.home),
      spareWeek: spareWeekOn(this.cfg.home),
      quietInbox: quietInboxOn(this.cfg.home),
      outsideHold: outsideHoldOn(this.cfg.home),
      prAutoFix: prAutoFixOn(this.cfg.home),
      prAutoFixAlso: prAutoFixRepos(this.cfg.home).also,
      prAutoFixNever: prAutoFixRepos(this.cfg.home).never,
      fullSync: peekRunnerJson(this.cfg.home).sync?.full === true,
      models: {
        pool: this.cfg.models.pool,
        privateFolders: [...this.cfg.models.privateFolders],
        providers: this.cfg.models.providers ? [...this.cfg.models.providers] : null,
      },
      experiments: this.experimentList.map((x) => ({ id: x.id, name: x.name, does: x.does, on: experimentOn(this.cfg.home, x.id, this.experimentList) })),
    };
  }

  // Checks everything before saving anything, so a bad field changes nothing.
  update(u: SettingsUpdate): Settings {
    let cwd: string | undefined;
    if (u.defaultCwd !== undefined) {
      cwd = u.defaultCwd.trim();
      const full = path.resolve(expandHome(cwd));
      if (!cwd || !isDirectory(full)) throw bad(`Folder not found: ${cwd || '(blank)'}`);
    }
    if (u.idleMinutes !== undefined && !(u.idleMinutes >= 1 && u.idleMinutes <= 24 * 60)) throw bad('idleMinutes must be from 1 to 1440');
    if (u.maxLiveCLIs !== undefined && !(Number.isInteger(u.maxLiveCLIs) && u.maxLiveCLIs >= 1 && u.maxLiveCLIs <= 20)) {
      throw bad('maxLiveCLIs must be a whole number from 1 to 20');
    }
    const folders = u.models?.privateFolders?.map((f) => f.trim()).filter(Boolean);
    const pool = u.models?.pool === undefined ? undefined : u.models.pool === null ? null : u.models.pool.trim();
    if (pool === '') throw bad('pool must be a pool id or null');
    const pools = pool ? this.poolIds?.() : undefined;
    if (pool && pools && !pools.includes(pool)) throw bad(`No pool called ${pool}. Pools: ${pools.join(', ') || 'none'}`);
    let providers: Provider[] | null | undefined;
    if (u.models?.providers !== undefined) {
      if (u.models.providers === null) {
        providers = null;
      } else {
        const problem = u.models.providers.map(smallJobProviderProblem).find(Boolean);
        if (problem) throw bad(problem);
        providers = parseSmallJobProviders(u.models.providers) ?? [];
      }
    }
    const known = this.experimentList.map((x) => x.id);
    // A removed experiment's switch, from an app that still shows it: dropped.
    const experiments = Object.fromEntries(Object.entries(u.experiments ?? {}).filter(([id]) => !REMOVED_EXPERIMENTS.includes(id)));
    for (const id of Object.keys(experiments)) {
      if (!known.includes(id)) throw bad(`No experiment called ${id}. Experiments: ${known.join(', ') || 'none'}`);
    }

    const json = readRunnerJson(this.cfg.home);
    if (cwd !== undefined) {
      json.defaults = { ...json.defaults, cwd };
      this.cfg.defaults.cwd = path.resolve(expandHome(cwd));
    }
    if (u.idleMinutes !== undefined) {
      json.idleMinutes = u.idleMinutes;
      this.cfg.idleMs = u.idleMinutes * 60_000;
    }
    if (u.maxLiveCLIs !== undefined) {
      json.maxLiveCLIs = u.maxLiveCLIs;
      this.cfg.maxLive = u.maxLiveCLIs;
    }
    // Saved only: the updater reads it when the runner starts.
    if (u.followMain !== undefined) json.followMain = u.followMain;
    if (u.bulletReplies !== undefined) json.bulletReplies = this.cfg.bulletReplies = u.bulletReplies;
    if (u.oneReply !== undefined) json.oneReply = this.cfg.oneReply = u.oneReply;
    if (u.labReview !== undefined) json.labReview = this.cfg.labReview = u.labReview;
    if (u.labReviewers !== undefined) {
      this.cfg.labReviewers = u.labReviewers.map((r) => ({ ...r }));
      json.labReviewers = u.labReviewers;
    }
    if (u.labPanel !== undefined) this.cfg.labPanel = u.labPanel.map((r) => ({ ...r }));
    // Saved with the list too, so a runner.json still in the old form (the
    // panel ticked in labReviewers) keeps its panel as the ticks go.
    if (u.labPanel !== undefined || u.labReviewers !== undefined) json.labPanel = this.cfg.labPanel ?? [];
    if (u.keepAwake !== undefined) json.keepAwake = this.cfg.keepAwake = u.keepAwake;
    // Read each time it's needed (bring-in.ts), so this takes effect at once.
    if (u.bringIn !== undefined) json.releases = { ...json.releases, bringIn: u.bringIn };
    // Read at each check (spare-week.ts), so this takes effect at once.
    if (u.spareWeek !== undefined) json.spareWeek = u.spareWeek;
    // Read at each turn end (runner/inbox-guess.ts), so this takes effect at once.
    if (u.quietInbox !== undefined) json.quietInbox = u.quietInbox;
    // Read as outside content reaches a thread (runner/outside.ts), so this
    // takes effect at once; turning it off lifts the holds there are (main.ts).
    if (u.outsideHold !== undefined) json.outsideHold = u.outsideHold;
    // Read as each PR is opened and at each look (runner/pr-watch.ts), so
    // this takes effect at once.
    if (u.prAutoFix !== undefined) json.prAutoFix = u.prAutoFix;
    if (u.prAutoFixAlso !== undefined) json.prAutoFixAlso = u.prAutoFixAlso;
    if (u.prAutoFixNever !== undefined) json.prAutoFixNever = u.prAutoFixNever;
    // Saved only: the mirror reads it when the runner starts. The once-only
    // offer's notes (taken out 16 Nov 2026) go with any answer.
    if (u.fullSync !== undefined) {
      const { fullAsked: _a, fullAskedThread: _t, fullAskedQuestion: _q, ...sync } = json.sync ?? {};
      json.sync = { ...sync, full: u.fullSync };
    }
    if (folders !== undefined || pool !== undefined || providers !== undefined) {
      json.models = { ...json.models };
      if (pool !== undefined) json.models.pool = this.cfg.models.pool = pool;
      if (folders !== undefined) json.models.privateFolders = this.cfg.models.privateFolders = [...new Set(folders)];
      if (providers === null) {
        delete this.cfg.models.providers;
        delete json.models.providers;
      } else if (providers !== undefined) {
        this.cfg.models.providers = [...providers];
        json.models.providers = [...providers];
      }
    }
    // Read at each use (experimentOn), so this takes effect at once.
    if (Object.keys(experiments).length) json.experiments = { ...json.experiments, ...experiments };
    writeRunnerJson(this.cfg.home, json);
    return this.changed();
  }

  private changed(): Settings {
    const settings = this.get();
    this.publish({ method: 'settings.updated', params: { settings } });
    return settings;
  }
}

export function settingsMethods(s: SettingsService): Record<string, (p: Record<string, unknown>) => unknown> {
  return {
    'settings.get': () => ({ settings: s.get() }),
    'settings.update': (p) => {
      const u: SettingsUpdate = {};
      if (p.defaultCwd !== undefined) u.defaultCwd = str(p.defaultCwd, 'defaultCwd');
      if (p.idleMinutes !== undefined) u.idleMinutes = num(p.idleMinutes, 'idleMinutes');
      if (p.maxLiveCLIs !== undefined) u.maxLiveCLIs = num(p.maxLiveCLIs, 'maxLiveCLIs');
      if (p.followMain !== undefined) {
        if (typeof p.followMain !== 'boolean') throw bad('followMain must be a boolean');
        u.followMain = p.followMain;
      }
      if (p.bulletReplies !== undefined) {
        if (typeof p.bulletReplies !== 'boolean') throw bad('bulletReplies must be a boolean');
        u.bulletReplies = p.bulletReplies;
      }
      if (p.oneReply !== undefined) {
        if (typeof p.oneReply !== 'boolean') throw bad('oneReply must be a boolean');
        u.oneReply = p.oneReply;
      }
      if (p.labReview !== undefined) {
        if (typeof p.labReview !== 'boolean') throw bad('labReview must be a boolean');
        u.labReview = p.labReview;
      }
      if (p.labReviewers !== undefined) {
        if (!Array.isArray(p.labReviewers)) throw bad('labReviewers must be a list');
        const problem = p.labReviewers.map(labReviewerProblem).find(Boolean);
        if (problem) throw bad(problem);
        u.labReviewers = parseLabReviewers(p.labReviewers);
        // An app from before the two lists ticks the panel in this one.
        if (p.labPanel === undefined) {
          const board = ticked(p.labReviewers);
          if (board) u.labPanel = board;
        }
      }
      if (p.labPanel !== undefined) {
        if (!Array.isArray(p.labPanel)) throw bad('labPanel must be a list');
        const problem = p.labPanel.map(labReviewerProblem).find(Boolean);
        if (problem) throw bad(problem.replace('labReviewers', 'labPanel'));
        u.labPanel = parseLabReviewers(p.labPanel);
      }
      if (p.keepAwake !== undefined) {
        if (typeof p.keepAwake !== 'boolean') throw bad('keepAwake must be a boolean');
        u.keepAwake = p.keepAwake;
      }
      if (p.spareWeek !== undefined) {
        if (typeof p.spareWeek !== 'boolean') throw bad('spareWeek must be a boolean');
        u.spareWeek = p.spareWeek;
      }
      if (p.quietInbox !== undefined) {
        if (typeof p.quietInbox !== 'boolean') throw bad('quietInbox must be a boolean');
        u.quietInbox = p.quietInbox;
      }
      if (p.outsideHold !== undefined) {
        if (typeof p.outsideHold !== 'boolean') throw bad('outsideHold must be a boolean');
        u.outsideHold = p.outsideHold;
      }
      if (p.prAutoFix !== undefined) {
        if (typeof p.prAutoFix !== 'boolean') throw bad('prAutoFix must be a boolean');
        u.prAutoFix = p.prAutoFix;
      }
      for (const key of ['prAutoFixAlso', 'prAutoFixNever'] as const) {
        if (p[key] === undefined) continue;
        const list = repoList(p[key]);
        if (!list) throw bad(`${key} must be a list of up to 100 owners (acme), repos (acme/api) or *`);
        u[key] = list;
      }
      if (p.fullSync !== undefined) {
        if (typeof p.fullSync !== 'boolean') throw bad('fullSync must be a boolean');
        u.fullSync = p.fullSync;
      }
      if (p.bringIn !== undefined) {
        const b = parseBringIn(p.bringIn);
        if (b === undefined) throw bad("bringIn must be a whole number of days from 1 to 365, 'important' or 'off'");
        u.bringIn = b;
      }
      if (p.models !== undefined) {
        const m = p.models;
        if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('models must be an object');
        const mm = m as Record<string, unknown>;
        u.models = {};
        if (mm.pool !== undefined) {
          if (mm.pool !== null && typeof mm.pool !== 'string') throw bad('models.pool must be a pool id or null');
          u.models.pool = mm.pool;
        }
        if (mm.privateFolders !== undefined) {
          if (!Array.isArray(mm.privateFolders) || mm.privateFolders.some((f) => typeof f !== 'string')) {
            throw bad('models.privateFolders must be an array of strings');
          }
          u.models.privateFolders = mm.privateFolders as string[];
        }
        if (mm.providers !== undefined) {
          if (mm.providers === null) {
            u.models.providers = null;
          } else {
            if (!Array.isArray(mm.providers)) throw bad('models.providers must be a list of providers or null');
            const problem = mm.providers.map(smallJobProviderProblem).find(Boolean);
            if (problem) throw bad(problem);
            u.models.providers = parseSmallJobProviders(mm.providers) ?? [];
          }
        }
      }
      if (p.experiments !== undefined) {
        const x = p.experiments;
        if (!x || typeof x !== 'object' || Array.isArray(x) || Object.values(x).some((v) => typeof v !== 'boolean')) {
          throw bad('experiments must map each experiment id to true or false');
        }
        u.experiments = x as Record<string, boolean>;
      }
      return { settings: s.update(u) };
    },
  };
}

// models.run: one call by hand, for `tb models try`, on the pool like any other.
export function modelMethods(m: Models): Record<string, (p: Record<string, unknown>) => unknown> {
  return {
    'models.run': async (p) => {
      const job = str(p.job, 'job');
      const text = str(p.text, 'text');
      const cwd = p.cwd === undefined ? undefined : str(p.cwd, 'cwd');
      const feature = 'tb';
      switch (job) {
        case 'classify': {
          if (!Array.isArray(p.labels) || p.labels.length < 2 || p.labels.some((l) => typeof l !== 'string')) throw bad('labels must be 2 or more strings');
          return m.classify({ feature, cwd, text, labels: p.labels as string[], instructions: p.system === undefined ? undefined : str(p.system, 'system') });
        }
        case 'extract': {
          const f = p.fields;
          if (!f || typeof f !== 'object' || Array.isArray(f) || !Object.keys(f).length || Object.values(f).some((v) => typeof v !== 'string')) {
            throw bad('fields must map each name to a description');
          }
          return m.extract({ feature, cwd, text, fields: f as Record<string, string> });
        }
        case 'summarize':
          return m.summarize({ feature, cwd, text, maxWords: p.maxWords === undefined ? undefined : num(p.maxWords, 'maxWords') });
        case 'generate':
          return m.generate({ feature, cwd, prompt: text, system: p.system === undefined ? undefined : str(p.system, 'system'), ...maxTokens(p) });
        default:
          throw bad('job must be classify, extract, summarize or generate');
      }
    },
  };
}

function bad(message: string): RpcError {
  return new RpcError(ErrorCode.badParams, message);
}

function str(v: unknown, k: string): string {
  if (typeof v !== 'string') throw bad(`${k} must be a string`);
  return v;
}

function num(v: unknown, k: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw bad(`${k} must be a number`);
  return v;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// models.run's optional output limit, for trying a feature's own call.
function maxTokens(p: Record<string, unknown>): { maxTokens?: number } {
  if (p.maxTokens === undefined || p.maxTokens === null) return {};
  if (typeof p.maxTokens !== 'number' || !Number.isInteger(p.maxTokens) || p.maxTokens < 1 || p.maxTokens > 8000) throw bad('maxTokens must be a whole number from 1 to 8000');
  return { maxTokens: p.maxTokens };
}

// runner.json `releases.bringIn`, or every 5 days.
export function bringInSetting(home: string): BringInSetting {
  return parseBringIn(peekRunnerJson(home).releases?.bringIn) ?? DEFAULT_BRING_IN_DAYS;
}

export function spareWeekOn(home: string): boolean {
  return peekRunnerJson(home).spareWeek !== false;
}

// Whether outside content holds a thread back (runner/outside.ts): on
// unless runner.json says `outsideHold: false`.
export function outsideHoldOn(home: string): boolean {
  return peekRunnerJson(home).outsideHold !== false;
}

export function quietInboxOn(home: string): boolean {
  return peekRunnerJson(home).quietInbox === true;
}

export function prAutoFixOn(home: string): boolean {
  return peekRunnerJson(home).prAutoFix !== false;
}

// An owner (or owner/*), an owner/repo or "*", as GitHub names them
// (github-pr.ts's NAME).
const REPO_ENTRY = /^(?:\*|[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\/(?:\*|[A-Za-z0-9_.][A-Za-z0-9_.-]*))?)$/;

// The entries of a list that are ones, trimmed and each once.
const repoEntries = (raw: unknown[]): string[] => [...new Set(raw.filter((e): e is string => typeof e === 'string').map((e) => e.trim()).filter((e) => REPO_ENTRY.test(e)))];

/** A prAutoFixAlso or prAutoFixNever list as settings.update takes it:
 *  trimmed, without blanks or repeats. Undefined when any entry isn't one,
 *  so a typo is said rather than dropped. */
function repoList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > 100 || raw.some((e) => typeof e !== 'string')) return undefined;
  const typed = (raw as string[]).map((e) => e.trim()).filter(Boolean);
  const list = repoEntries(typed);
  return list.length === new Set(typed).size ? list : undefined;
}

/** Where a PR a thread opens is watched by itself beyond the gh login's own
 *  repos, and where it never is (pr-watch.ts, `autoAllowed`). From a
 *  hand-edited runner.json each entry stands by itself: one that isn't a
 *  repo is left out and the rest are kept, so a typo beside it can't empty
 *  Never. */
export function prAutoFixRepos(home: string): { also: string[]; never: string[] } {
  const json = peekRunnerJson(home);
  const read = (raw: unknown) => (Array.isArray(raw) ? repoEntries(raw) : []);
  return { also: read(json.prAutoFixAlso), never: read(json.prAutoFixNever) };
}
