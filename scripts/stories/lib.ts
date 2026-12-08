// Shared helpers for Threadbear's Cross-Platform State Matrix (shared/stories/).
// Pure Node 24 TypeScript (erasableSyntaxOnly), zero external dependencies.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PlatformId = 'desktop' | 'ios' | 'android' | 'web';
export type ThemeId = 'dark' | 'light';

export interface PlatformInfo {
  id: PlatformId;
  label: string;
  engine: string;
  kind: 'desktop' | 'mobile' | 'web';
  defaultSize: string;
}

export interface DesktopStep {
  cmd: string;
  [key: string]: unknown;
}

export interface DesktopRecipe {
  status: 'supported';
  session?: 'mock' | 'empty';
  size?: string;
  steps: DesktopStep[];
  cleanup?: DesktopStep[];
}

export interface IosRecipe {
  status: 'supported';
  unpaired?: boolean;
  args: string[];
  waitSeconds?: number;
}

export interface WebRecipe {
  status: 'supported';
  session?: 'seeded' | 'empty';
  path: string;
  unauthenticated?: boolean;
  typeText?: string;
  waitFor?: string;
  size?: string;
}

export interface AndroidRecipe {
  status: 'supported';
  session?: 'seeded' | 'empty';
  screen: 'inbox' | 'thread' | 'new-thread' | 'slash' | 'pair';
  threadId?: string;
  unpaired?: boolean;
  draftText?: string;
  waitFor?: string;
}

export interface PlannedRecipe {
  status: 'planned';
}

export interface UnsupportedRecipe {
  status: 'unsupported';
  reason: string;
}

export type PlatformRecipe = DesktopRecipe | IosRecipe | WebRecipe | AndroidRecipe | PlannedRecipe | UnsupportedRecipe;

export interface StoryDefinition {
  id: string;
  group: string;
  title: string;
  description: string;
  platforms: {
    desktop: DesktopRecipe | PlannedRecipe | UnsupportedRecipe;
    ios: IosRecipe | PlannedRecipe | UnsupportedRecipe;
    android: AndroidRecipe | PlannedRecipe | UnsupportedRecipe;
    web: WebRecipe | PlannedRecipe | UnsupportedRecipe;
  };
}

export interface StoryCatalog {
  version: 1;
  themes: ThemeId[];
  platforms: PlatformInfo[];
  stories: StoryDefinition[];
}

export type BaselineDiffStatus = 'no-baseline' | 'unchanged' | 'changed' | 'new';

export interface ShotSource {
  /** Full repo HEAD commit SHA at capture time. */
  commit: string;
  /** 9-character short SHA for display. */
  shortCommit: string;
  /** Latest commit SHA touching any watched path for this platform (empty if none). */
  platformCommit: string;
  /** Deterministic SHA-256 fingerprint of watched paths' git trees (plus dirty edits when dirty). */
  treeHash: string;
  /** True when any watched path had uncommitted local edits at capture time. */
  dirty: boolean;
}

export interface PlatformSourceSnapshot extends ShotSource {
  /** Paths watched for this platform. */
  watchPaths: string[];
}

export type FreshnessState = 'fresh' | 'stale' | 'dirty' | 'missing' | 'unknown';

export interface ShotFreshness {
  state: FreshnessState;
  label: string;
  commitsBehind: number;
  dirtyFileCount: number;
  capturedShortCommit?: string;
  reason: string;
}

export interface PlatformFreshness {
  platform: PlatformId;
  state: FreshnessState;
  label: string;
  capturedCommit?: string;
  capturedShortCommit?: string;
  capturedAt?: string;
  capturedDirty?: boolean;
  currentCommit?: string;
  currentShortCommit?: string;
  commitsBehind: number;
  recentCommits: string[];
  changedFiles: string[];
  changedFileCount: number;
  dirtyFiles: string[];
  dirtyFileCount: number;
  freshShots: number;
  staleShots: number;
  totalShots: number;
  expectedShots: number;
  errorCount: number;
  reason: string;
}

export interface StoriesFreshnessReport {
  checkedAt: string;
  repoCommit: string;
  repoShortCommit: string;
  platforms: Record<PlatformId, PlatformFreshness>;
  /** Keyed by `${platform}:${theme}:${storyId}` */
  shots: Record<string, ShotFreshness>;
}

export interface CapturedShot {
  storyId: string;
  platform: PlatformId;
  theme: ThemeId;
  /** Path relative to the .stories directory, e.g. shots/desktop/dark/thread__approval.png */
  file: string;
  width: number | null;
  height: number | null;
  bytes: number;
  sha256: string;
  capturedAt: string;
  source?: ShotSource;
  baselineFile?: string;
  baselineDiff: BaselineDiffStatus;
}

export interface CaptureError {
  storyId: string;
  platform: PlatformId;
  theme: ThemeId;
  error: string;
  at: string;
}

export interface PlatformRunMeta {
  capturedAt: string;
  host: string;
  themes: ThemeId[];
  capturedCount: number;
  errorCount: number;
  source?: PlatformSourceSnapshot;
  partial?: boolean;
}

export interface BaselineManifest {
  savedAt: string;
  shots: Record<string, { file: string; sha256: string; width: number | null; height: number | null; bytes: number }>;
}

export interface StoryManifest {
  version: 1;
  generatedAt: string;
  themes: ThemeId[];
  platforms: PlatformInfo[];
  stories: Array<{
    id: string;
    group: string;
    title: string;
    description: string;
    platformStatus: Record<PlatformId, { status: 'supported' | 'planned' | 'unsupported'; reason?: string }>;
  }>;
  runs: Partial<Record<PlatformId, PlatformRunMeta>>;
  baselineSavedAt?: string;
  /** Keyed by `${platform}:${theme}:${storyId}` */
  shots: Record<string, CapturedShot>;
  errors: CaptureError[];
}

export const KNOWN_PLATFORMS: readonly PlatformId[] = ['desktop', 'ios', 'android', 'web'];
export const KNOWN_THEMES: readonly ThemeId[] = ['dark', 'light'];
/** Repo paths whose edits can change rendered UI screenshots for each platform. */
const SHARED_UI_WATCH_PATHS: readonly string[] = [
  'shared/art',
  'shared/icons',
  'shared/rich',
  'shared/stories/catalog.json',
];
export const PLATFORM_WATCH_PATHS: Record<PlatformId, readonly string[]> = {
  desktop: ['desktop', ...SHARED_UI_WATCH_PATHS, 'mock-runner/fixtures'],
  ios: ['ios', ...SHARED_UI_WATCH_PATHS],
  android: ['android-native', ...SHARED_UI_WATCH_PATHS, 'scripts/stories/seed-convex.ts'],
  web: ['web', ...SHARED_UI_WATCH_PATHS, 'scripts/stories/seed-convex.ts'],
};
const STORY_ID_RE = /^[a-z0-9-]+(?:\/[a-z0-9-]+)?$/;
const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

export function shotKey(platform: PlatformId, theme: ThemeId, storyId: string): string {
  return `${platform}:${theme}:${storyId}`;
}

export function storySlug(storyId: string): string {
  if (!STORY_ID_RE.test(storyId)) {
    throw new Error(`unsafe story id: ${JSON.stringify(storyId)}`);
  }
  return storyId.replace(/\//g, '__');
}

export function shotRelativePath(platform: PlatformId, theme: ThemeId, storyId: string, folder: 'shots' | 'baseline' = 'shots'): string {
  if (!KNOWN_PLATFORMS.includes(platform)) throw new Error(`unknown platform: ${String(platform)}`);
  if (!KNOWN_THEMES.includes(theme)) throw new Error(`unknown theme: ${String(theme)}`);
  return `${folder}/${platform}/${theme}/${storySlug(storyId)}.png`;
}

/** Read PNG width and height from the 24-byte header (zero dependencies). */
export function readPngSize(filePath: string): { width: number; height: number } | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(24);
      const n = fs.readSync(fd, buf, 0, 24, 0);
      if (n < 24) return null;
      // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk
      if (
        buf[0] !== 0x89 ||
        buf[1] !== 0x50 ||
        buf[2] !== 0x4e ||
        buf[3] !== 0x47 ||
        buf.toString('ascii', 12, 16) !== 'IHDR'
      ) {
        return null;
      }
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function sha256File(filePath: string): { sha256: string; bytes: number } {
  const data = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
    bytes: data.length,
  };
}

/** Collect every thread id defined under mock-runner/fixtures/. */
export function mockFixtureIds(repoRoot: string): Set<string> {
  const fixturesDir = path.join(repoRoot, 'mock-runner', 'fixtures');
  const ids = new Set<string>();
  if (!fs.existsSync(fixturesDir)) return ids;
  for (const entry of fs.readdirSync(fixturesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const threadJson = path.join(fixturesDir, entry.name, 'thread.json');
    if (!fs.existsSync(threadJson)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(threadJson, 'utf8')) as { id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id) ids.add(parsed.id);
    } catch {
      // Ignore malformed fixture here; mock-runner tests catch it.
    }
  }
  return ids;
}

export function validateCatalog(raw: unknown, repoRoot?: string): { catalog: StoryCatalog; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { catalog: { version: 1, themes: [], platforms: [], stories: [] }, errors: ['catalog must be a JSON object'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) errors.push(`expected version 1, got ${JSON.stringify(obj.version)}`);

  const themes = Array.isArray(obj.themes) ? obj.themes : [];
  if (themes.length === 0) errors.push('themes must be a non-empty array');
  for (const t of themes) {
    if (typeof t !== 'string' || !KNOWN_THEMES.includes(t as ThemeId)) {
      errors.push(`unknown theme: ${JSON.stringify(t)}`);
    }
  }

  const platforms = Array.isArray(obj.platforms) ? obj.platforms : [];
  const seenPlatforms = new Set<string>();
  for (const p of platforms) {
    if (!p || typeof p !== 'object') {
      errors.push('platform entry must be an object');
      continue;
    }
    const pr = p as Record<string, unknown>;
    if (typeof pr.id !== 'string' || !KNOWN_PLATFORMS.includes(pr.id as PlatformId)) {
      errors.push(`unknown platform id: ${JSON.stringify(pr.id)}`);
    } else if (seenPlatforms.has(pr.id)) {
      errors.push(`duplicate platform id: ${pr.id}`);
    } else {
      seenPlatforms.add(pr.id);
    }
    if (typeof pr.label !== 'string' || !pr.label.trim()) errors.push(`platform ${String(pr.id)} needs a label`);
    if (typeof pr.engine !== 'string' || !pr.engine.trim()) errors.push(`platform ${String(pr.id)} needs an engine`);
  }
  for (const required of KNOWN_PLATFORMS) {
    if (!seenPlatforms.has(required)) errors.push(`missing platform definition: ${required}`);
  }

  const fixtures = repoRoot ? mockFixtureIds(repoRoot) : null;
  const stories = Array.isArray(obj.stories) ? obj.stories : [];
  if (stories.length === 0) errors.push('stories must be a non-empty array');
  const seenStories = new Set<string>();

  for (const s of stories) {
    if (!s || typeof s !== 'object') {
      errors.push('story entry must be an object');
      continue;
    }
    const sr = s as Record<string, unknown>;
    const id = sr.id;
    if (typeof id !== 'string' || !STORY_ID_RE.test(id)) {
      errors.push(`invalid story id: ${JSON.stringify(id)}`);
      continue;
    }
    if (seenStories.has(id)) errors.push(`duplicate story id: ${id}`);
    seenStories.add(id);

    if (typeof sr.group !== 'string' || !sr.group.trim()) errors.push(`${id}: missing group`);
    if (typeof sr.title !== 'string' || !sr.title.trim()) errors.push(`${id}: missing title`);
    if (typeof sr.description !== 'string' || !sr.description.trim()) errors.push(`${id}: missing description`);

    const sp = sr.platforms as Record<string, unknown> | undefined;
    if (!sp || typeof sp !== 'object') {
      errors.push(`${id}: missing platforms map`);
      continue;
    }
    for (const pid of KNOWN_PLATFORMS) {
      const recipe = sp[pid] as Record<string, unknown> | undefined;
      if (!recipe || typeof recipe !== 'object') {
        errors.push(`${id}: missing platform recipe for ${pid}`);
        continue;
      }
      const status = recipe.status;
      if (status === 'planned') continue;
      if (status === 'unsupported') {
        if (typeof recipe.reason !== 'string' || !recipe.reason.trim()) {
          errors.push(`${id}.${pid}: unsupported recipe needs a reason`);
        }
        continue;
      }
      if (status !== 'supported') {
        errors.push(`${id}.${pid}: invalid status ${JSON.stringify(status)}`);
        continue;
      }
      if (pid === 'desktop') {
        if (recipe.session !== undefined && recipe.session !== 'mock' && recipe.session !== 'empty') {
          errors.push(`${id}.desktop: invalid session ${JSON.stringify(recipe.session)}`);
        }
        if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
          errors.push(`${id}.desktop: supported recipe needs non-empty steps`);
        } else {
          for (const step of recipe.steps) {
            if (!step || typeof step !== 'object' || typeof (step as Record<string, unknown>).cmd !== 'string') {
              errors.push(`${id}.desktop: each step needs a cmd string`);
              continue;
            }
            const stepObj = step as Record<string, unknown>;
            if (fixtures && stepObj.cmd === 'open' && typeof stepObj.id === 'string') {
              if (!fixtures.has(stepObj.id)) {
                errors.push(`${id}.desktop: fixture thread ${JSON.stringify(stepObj.id)} not found in mock-runner/fixtures`);
              }
            }
          }
        }
      } else if (pid === 'ios') {
        if (!Array.isArray(recipe.args) || !recipe.args.every((a) => typeof a === 'string')) {
          errors.push(`${id}.ios: supported recipe needs string[] args`);
        }
      } else if (pid === 'web') {
        if (recipe.session !== undefined && recipe.session !== 'seeded' && recipe.session !== 'empty') {
          errors.push(`${id}.web: invalid session ${JSON.stringify(recipe.session)}`);
        }
        if (typeof recipe.path !== 'string' || !recipe.path.startsWith('/')) {
          errors.push(`${id}.web: supported recipe needs a path starting with /`);
        }
      } else if (pid === 'android') {
        if (recipe.session !== undefined && recipe.session !== 'seeded' && recipe.session !== 'empty') {
          errors.push(`${id}.android: invalid session ${JSON.stringify(recipe.session)}`);
        }
        const validScreens = ['inbox', 'thread', 'new-thread', 'slash', 'pair'];
        if (typeof recipe.screen !== 'string' || !validScreens.includes(recipe.screen)) {
          errors.push(`${id}.android: invalid screen ${JSON.stringify(recipe.screen)}`);
        }
        if ((recipe.screen === 'thread' || recipe.screen === 'slash') && (typeof recipe.threadId !== 'string' || !recipe.threadId)) {
          errors.push(`${id}.android: ${String(recipe.screen)} screen needs threadId`);
        }
      }
    }
  }

  return { catalog: raw as StoryCatalog, errors };
}

export function loadCatalog(repoRoot: string): StoryCatalog {
  const catalogPath = path.join(repoRoot, 'shared', 'stories', 'catalog.json');
  const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as unknown;
  const { catalog, errors } = validateCatalog(raw, repoRoot);
  if (errors.length > 0) {
    throw new Error(`Invalid story catalog (${catalogPath}):\n- ${errors.join('\n- ')}`);
  }
  return catalog;
}

export function filterStories(catalog: StoryCatalog, filter?: string): StoryDefinition[] {
  if (!filter || !filter.trim()) return catalog.stories;
  const needle = filter.trim().toLowerCase();
  return catalog.stories.filter(
    (s) =>
      s.id.toLowerCase() === needle ||
      s.id.toLowerCase().startsWith(needle) ||
      s.group.toLowerCase() === needle ||
      s.title.toLowerCase().includes(needle),
  );
}

export function parseThemes(raw?: string): ThemeId[] {
  if (!raw || !raw.trim()) return ['dark', 'light'];
  const out: ThemeId[] = [];
  for (const part of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!KNOWN_THEMES.includes(part as ThemeId)) {
      throw new Error(`Unknown theme ${JSON.stringify(part)} (expected dark, light)`);
    }
    if (!out.includes(part as ThemeId)) out.push(part as ThemeId);
  }
  return out.length ? out : ['dark', 'light'];
}

export function loadBaseline(outDir: string): BaselineManifest | null {
  const file = path.join(outDir, 'baseline', 'baseline.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as BaselineManifest;
  } catch {
    return null;
  }
}

export function loadManifest(outDir: string): StoryManifest | null {
  const file = path.join(outDir, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as StoryManifest;
  } catch {
    return null;
  }
}

export function compareShotToBaseline(
  outDir: string,
  baseline: BaselineManifest | null,
  key: string,
  sha256: string,
): { baselineDiff: BaselineDiffStatus; baselineFile?: string } {
  if (!baseline) return { baselineDiff: 'no-baseline' };
  const prev = baseline.shots[key];
  if (!prev) return { baselineDiff: 'new' };
  const exists = fs.existsSync(path.join(outDir, prev.file));
  if (!exists) return { baselineDiff: 'new' };
  return {
    baselineDiff: prev.sha256 === sha256 ? 'unchanged' : 'changed',
    baselineFile: prev.file,
  };
}

export function toShotSource(snap?: PlatformSourceSnapshot | ShotSource): ShotSource | undefined {
  if (!snap) return undefined;
  return {
    commit: snap.commit,
    shortCommit: snap.shortCommit,
    platformCommit: snap.platformCommit,
    treeHash: snap.treeHash,
    dirty: snap.dirty,
  };
}

export function buildCapturedShot(
  outDir: string,
  platform: PlatformId,
  theme: ThemeId,
  storyId: string,
  baseline: BaselineManifest | null,
  capturedAt: string = new Date().toISOString(),
  source?: PlatformSourceSnapshot | ShotSource,
): CapturedShot {
  const rel = shotRelativePath(platform, theme, storyId, 'shots');
  const full = path.join(outDir, rel);
  const { sha256, bytes } = sha256File(full);
  const dims = readPngSize(full);
  const key = shotKey(platform, theme, storyId);
  const { baselineDiff, baselineFile } = compareShotToBaseline(outDir, baseline, key, sha256);
  const shotSource = toShotSource(source);
  return {
    storyId,
    platform,
    theme,
    file: rel,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    bytes,
    sha256,
    capturedAt,
    ...(shotSource ? { source: shotSource } : {}),
    ...(baselineFile ? { baselineFile } : {}),
    baselineDiff,
  };
}

export function mergePlatformCaptures(
  outDir: string,
  catalog: StoryCatalog,
  platform: PlatformId,
  update: {
    host: string;
    themes: ThemeId[];
    shots: CapturedShot[];
    errors: CaptureError[];
    attemptedStoryIds?: string[];
    capturedAt?: string;
    source?: PlatformSourceSnapshot;
    partial?: boolean;
  },
): StoryManifest {
  fs.mkdirSync(outDir, { recursive: true });
  const existing = loadManifest(outDir);
  const baseline = loadBaseline(outDir);
  const now = update.capturedAt ?? new Date().toISOString();

  const validThemes = new Set<ThemeId>(catalog.themes);
  const supportedByStory = new Map<string, Set<PlatformId>>();
  for (const s of catalog.stories) {
    const plats = new Set<PlatformId>();
    for (const pid of KNOWN_PLATFORMS) {
      if (s.platforms[pid].status === 'supported') plats.add(pid);
    }
    supportedByStory.set(s.id, plats);
  }
  const isCurrentTarget = (p: PlatformId, theme: ThemeId, storyId: string) =>
    validThemes.has(theme) && Boolean(supportedByStory.get(storyId)?.has(p));

  const failedKeys = new Set(update.errors.map((e) => shotKey(e.platform, e.theme, e.storyId)));
  const mergedShots: Record<string, CapturedShot> = {};
  if (existing?.shots) {
    for (const [k, s] of Object.entries(existing.shots)) {
      if (failedKeys.has(k)) continue;
      if (!isCurrentTarget(s.platform, s.theme, s.storyId)) continue;
      if (fs.existsSync(path.join(outDir, s.file))) {
        const diff = compareShotToBaseline(outDir, baseline, k, s.sha256);
        const { baselineFile: _staleBaseline, ...rest } = s;
        const inheritedSource = rest.source ?? toShotSource(existing.runs?.[s.platform]?.source);
        mergedShots[k] = {
          ...rest,
          ...(inheritedSource ? { source: inheritedSource } : {}),
          baselineDiff: diff.baselineDiff,
          ...(diff.baselineFile ? { baselineFile: diff.baselineFile } : {}),
        };
      }
    }
  }

  for (const shot of update.shots) {
    mergedShots[shotKey(shot.platform, shot.theme, shot.storyId)] = shot;
  }

  // Keep errors from other platforms, other themes, and stories not attempted in this run,
  // while pruning obsolete errors for stories removed or no longer supported in catalog.json.
  const replacedThemes = new Set<ThemeId>(update.themes);
  const attemptedSet = update.attemptedStoryIds ? new Set(update.attemptedStoryIds) : null;
  const keptErrors = (existing?.errors ?? []).filter(
    (e) =>
      isCurrentTarget(e.platform, e.theme, e.storyId) &&
      (e.platform !== platform ||
        !replacedThemes.has(e.theme) ||
        (attemptedSet !== null && !attemptedSet.has(e.storyId))),
  );

  const existingRunSource = existing?.runs?.[platform]?.source;
  const runSource = update.partial ? existingRunSource ?? update.source : update.source;

  const manifest: StoryManifest = {
    version: 1,
    generatedAt: now,
    themes: catalog.themes,
    platforms: catalog.platforms,
    stories: catalog.stories.map((s) => ({
      id: s.id,
      group: s.group,
      title: s.title,
      description: s.description,
      platformStatus: {
        desktop: {
          status: s.platforms.desktop.status,
          ...(s.platforms.desktop.status === 'unsupported' ? { reason: s.platforms.desktop.reason } : {}),
        },
        ios: {
          status: s.platforms.ios.status,
          ...(s.platforms.ios.status === 'unsupported' ? { reason: s.platforms.ios.reason } : {}),
        },
        android: {
          status: s.platforms.android.status,
          ...(s.platforms.android.status === 'unsupported' ? { reason: s.platforms.android.reason } : {}),
        },
        web: {
          status: s.platforms.web.status,
          ...(s.platforms.web.status === 'unsupported' ? { reason: s.platforms.web.reason } : {}),
        },
      },
    })),
    runs: {
      ...(existing?.runs ?? {}),
      [platform]: {
        capturedAt: now,
        host: update.host,
        themes: update.themes,
        capturedCount: update.shots.length,
        errorCount: update.errors.length,
        ...(runSource ? { source: runSource } : {}),
        ...(update.partial ? { partial: true } : {}),
      },
    },
    ...(baseline ? { baselineSavedAt: baseline.savedAt } : {}),
    shots: mergedShots,
    errors: [...keptErrors, ...update.errors],
  };

  writeJsonAtomic(path.join(outDir, 'manifest.json'), manifest);
  return manifest;
}

export function saveBaseline(outDir: string, savedAt: string = new Date().toISOString()): BaselineManifest {
  const manifest = loadManifest(outDir);
  if (!manifest) throw new Error(`No manifest found in ${outDir}; capture screenshots first.`);
  if (manifest.errors.length > 0) {
    throw new Error(
      `Refusing to save baseline while manifest has ${manifest.errors.length} unresolved capture error(s); fix or re-capture them first.`,
    );
  }
  const baselineDir = path.join(outDir, 'baseline');
  fs.mkdirSync(baselineDir, { recursive: true });

  const shots: BaselineManifest['shots'] = {};
  for (const [key, shot] of Object.entries(manifest.shots)) {
    const src = path.join(outDir, shot.file);
    if (!fs.existsSync(src)) continue;
    const rel = shotRelativePath(shot.platform, shot.theme, shot.storyId, 'baseline');
    const dst = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    shots[key] = {
      file: rel,
      sha256: shot.sha256,
      width: shot.width,
      height: shot.height,
      bytes: shot.bytes,
    };
    shot.baselineFile = rel;
    shot.baselineDiff = 'unchanged';
  }

  const baseline: BaselineManifest = { savedAt, shots };
  writeJsonAtomic(path.join(baselineDir, 'baseline.json'), baseline);
  manifest.baselineSavedAt = savedAt;
  writeJsonAtomic(path.join(outDir, 'manifest.json'), manifest);
  return baseline;
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, filePath);
}

/**
 * Resolve the iOS app's bundle identifier from Xcode's project.pbxproj so forks
 * with their own bundle id work without hardcoding Mike's bundle id.
 */
export function resolveIosBundleId(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TB_IOS_BUNDLE_ID && /^[A-Za-z0-9.-]+$/.test(env.TB_IOS_BUNDLE_ID)) {
    return env.TB_IOS_BUNDLE_ID;
  }
  const pbx = path.join(repoRoot, 'ios', 'Threadbear.xcodeproj', 'project.pbxproj');
  if (fs.existsSync(pbx)) {
    const text = fs.readFileSync(pbx, 'utf8');
    // Match the main app target's bundle id (not NotificationService or Tests).
    const matches = [...text.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([A-Za-z0-9.-]+)"?\s*;/g)]
      .map((m) => m[1])
      .filter((id): id is string => Boolean(id) && !id.includes('NotificationService') && !id.includes('Tests'));
    if (matches[0]) return matches[0];
  }
  throw new Error(`Could not determine iOS bundle id from ${pbx}; set TB_IOS_BUNDLE_ID.`);
}

/**
 * Read updateBuildHosts from runner.json (same convention as desktop/scripts/dev-app.ts),
 * returning validated SSH host names or [].
 */
export function configuredBuildHosts(
  runnerJsonPath: string = path.join(os.homedir(), 'Library', 'Application Support', 'Threadbear', 'runner.json'),
): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(runnerJsonPath, 'utf8')) as Record<string, unknown>;
    const val = raw.updateBuildHosts;
    const list = typeof val === 'string' ? [val] : Array.isArray(val) ? val : [];
    return list.filter((h): h is string => typeof h === 'string' && SAFE_HOST_RE.test(h));
  } catch {
    return [];
  }
}

/**
 * Decide which host runs the iOS build + simulator:
 * - `--local` always returns null (local Mac).
 * - Explicit `--host` validates the host and fails if unreachable (never silently falls back to local).
 * - Configured `updateBuildHosts` picks the first reachable Mac+Xcode host, and fails if none answer
 *   rather than silently running heavy Xcode/simulator work on the user's primary Mac.
 * - With no configured hosts (e.g. a fork), returns null so it runs locally.
 */
/**
 * Resolve the Android app's applicationId from android-native/app/build.gradle.kts
 * so forks with their own package name work without hardcoding Mike's app id.
 */
export function resolveAndroidAppId(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TB_ANDROID_APP_ID && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(env.TB_ANDROID_APP_ID)) {
    return env.TB_ANDROID_APP_ID;
  }
  const gradle = path.join(repoRoot, 'android-native', 'app', 'build.gradle.kts');
  if (fs.existsSync(gradle)) {
    const text = fs.readFileSync(gradle, 'utf8');
    const m = text.match(/applicationId\s*=\s*"([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)"/);
    if (m?.[1]) return m[1];
  }
  throw new Error(`Could not determine Android applicationId from ${gradle}; set TB_ANDROID_APP_ID.`);
}

/**
 * Generic remote build-host picker shared by iOS and Android captures:
 * - `--local` always returns null (local machine).
 * - Explicit `--host` validates and probes the host (never silently falls back to local).
 * - Configured `updateBuildHosts` picks the first host passing `probeHost`, or throws rather
 *   than silently running heavy simulator/emulator work on the user's primary Mac.
 * - With no configured hosts (e.g. a fork), returns null so it runs locally.
 */
export function pickRemoteHost(opts: {
  label: string;
  requirement: string;
  host?: string;
  local?: boolean;
  configuredHosts: string[];
  probeHost: (host: string) => boolean;
}): string | null {
  if (opts.local) return null;
  if (opts.host) {
    if (!SAFE_HOST_RE.test(opts.host)) {
      throw new Error(`Invalid SSH host: ${JSON.stringify(opts.host)}`);
    }
    if (!opts.probeHost(opts.host)) {
      throw new Error(`${opts.label} build host ${opts.host} is unreachable or lacks ${opts.requirement}; pass --local to run on this Mac.`);
    }
    return opts.host;
  }
  if (opts.configuredHosts.length > 0) {
    for (const candidate of opts.configuredHosts) {
      if (opts.probeHost(candidate)) return candidate;
    }
    throw new Error(
      `None of the configured updateBuildHosts (${opts.configuredHosts.join(', ')}) answered with ${opts.requirement}; pass --local to run on this Mac.`,
    );
  }
  return null;
}

export function pickIosHost(opts: {
  host?: string;
  local?: boolean;
  configuredHosts: string[];
  probeHost: (host: string) => boolean;
}): string | null {
  return pickRemoteHost({ ...opts, label: 'iOS', requirement: 'Xcode' });
}

/** Safely parse and decode an HTTP request URL pathname, returning null on malformed escapes. */
export function decodeRequestPath(rawUrl: string | undefined): string | null {
  try {
    const url = new URL(rawUrl ?? '/', 'http://127.0.0.1');
    return decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

export interface BundlePayload {
  manifest: StoryManifest;
  freshness?: StoriesFreshnessReport;
  assets: Record<string, string>;
  aliases: Record<string, string>;
}

/**
 * Build a deduplicated bundle payload from a manifest and image encoder.
 * Identical files (such as unchanged baselines) are stored as aliases instead of duplicate base64 blobs.
 */
export function buildBundlePayload(
  dir: string,
  manifest: StoryManifest,
  encodeFile: (relPath: string, data: Buffer) => string | null,
  freshness?: StoriesFreshnessReport,
): BundlePayload {
  const assets: Record<string, string> = {};
  const aliases: Record<string, string> = {};
  const byHash = new Map<string, string>();

  const register = (relPath: string) => {
    if (assets[relPath] || aliases[relPath]) return;
    const full = path.join(dir, relPath);
    let data: Buffer;
    try {
      data = fs.readFileSync(full);
    } catch {
      return;
    }
    // Hash and encode from the same in-memory Buffer so concurrent captures can never
    // substitute different bytes between the hash read and the encode read.
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    const existingPath = byHash.get(hash);
    if (existingPath) {
      aliases[relPath] = existingPath;
      return;
    }
    const encoded = encodeFile(relPath, data);
    if (!encoded) return;
    assets[relPath] = encoded;
    byHash.set(hash, relPath);
  };

  for (const shot of Object.values(manifest.shots)) {
    register(shot.file);
    if (shot.baselineFile) {
      register(shot.baselineFile);
    }
  }

  return {
    manifest,
    ...(freshness ? { freshness } : {}),
    assets,
    aliases,
  };
}

/** Inject a JSON bundle into viewer.html safely (callback avoids $' / $& / $$ replacement hazards). */
export function injectBundleIntoViewer(viewerHtml: string, bundle: BundlePayload): string {
  const payload = JSON.stringify(bundle).replace(/<\/script/gi, '<\\/script');
  return viewerHtml.replace('</head>', () => `<script>window.__STORIES_BUNDLE__ = ${payload};</script>\n</head>`);
}

export function syncViewerHtml(repoRoot: string, outDir: string): string {
  const src = path.join(repoRoot, 'scripts', 'stories', 'viewer.html');
  const dst = path.join(outDir, 'index.html');
  if (fs.existsSync(src)) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return dst;
}

function runGit(repoRoot: string, args: string[]): { ok: boolean; stdout: string } {
  const r = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

function plural(n: number, singular: string, pluralWord: string = `${singular}s`): string {
  return n === 1 ? singular : pluralWord;
}

interface DirtyEntry {
  status: string;
  file: string;
}

function listDirtyWatchFiles(repoRoot: string, watchPaths: readonly string[]): DirtyEntry[] {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-z', '-uall', '--', ...watchPaths]);
  if (!res.ok || !res.stdout) return [];
  const entries: DirtyEntry[] = [];
  const parts = res.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const file = rec.slice(3);
    entries.push({ status, file });
    // Renames/copies emit an extra NUL-terminated original path right after the new path.
    if (status[0] === 'R' || status[0] === 'C') i++;
  }
  entries.sort((a, b) => a.file.localeCompare(b.file));
  return entries;
}

function computeTreeHashes(
  repoRoot: string,
  watchPaths: readonly string[],
  dirtyEntries: readonly DirtyEntry[],
): { cleanTreeHash: string; treeHash: string } {
  const ls = runGit(repoRoot, ['ls-tree', 'HEAD', '--', ...watchPaths]);
  const cleanTreeHash = crypto
    .createHash('sha256')
    .update(ls.ok ? ls.stdout : '')
    .digest('hex');
  if (dirtyEntries.length === 0) {
    return { cleanTreeHash, treeHash: cleanTreeHash };
  }
  const h = crypto.createHash('sha256');
  h.update(`${cleanTreeHash}\nDIRTY\n`);
  for (const entry of dirtyEntries) {
    h.update(`${entry.status}\0${entry.file}\0`);
    const full = path.join(repoRoot, entry.file);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        h.update(`L:${fs.readlinkSync(full)}\0`);
      } else if (st.isFile()) {
        if (st.size <= 10 * 1024 * 1024) {
          const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          h.update(`F:${digest}\0`);
        } else {
          h.update(`B:${st.size}:${Math.trunc(st.mtimeMs)}\0`);
        }
      } else {
        h.update('X\0');
      }
    } catch {
      h.update('D\0');
    }
  }
  return { cleanTreeHash, treeHash: h.digest('hex') };
}

/**
 * Snapshot the git commit, platform folder tree hash, and dirty status for a platform
 * right before capturing screenshots, so later freshness checks know if its UI changed.
 */
export function captureSourceSnapshot(repoRoot: string, platform: PlatformId): PlatformSourceSnapshot | undefined {
  const head = runGit(repoRoot, ['rev-parse', 'HEAD']);
  if (!head.ok) return undefined;
  const commit = head.stdout.trim();
  if (!commit) return undefined;
  const watchPaths = [...PLATFORM_WATCH_PATHS[platform]];
  const platLog = runGit(repoRoot, ['log', '-n', '1', '--format=%H', '--', ...watchPaths]);
  const dirtyEntries = listDirtyWatchFiles(repoRoot, watchPaths);
  const { treeHash } = computeTreeHashes(repoRoot, watchPaths, dirtyEntries);
  return {
    commit,
    shortCommit: commit.slice(0, 9),
    platformCommit: platLog.ok ? platLog.stdout.trim() : '',
    treeHash,
    dirty: dirtyEntries.length > 0,
    watchPaths,
  };
}

interface GitDelta {
  ancestor: boolean;
  commitsBehind: number;
  recentCommits: string[];
  changedFiles: string[];
  changedFileCount: number;
}

function queryGitDelta(
  repoRoot: string,
  capturedCommit: string,
  currentCommit: string,
  watchPaths: readonly string[],
): GitDelta {
  if (!capturedCommit || capturedCommit === currentCommit) {
    return { ancestor: true, commitsBehind: 0, recentCommits: [], changedFiles: [], changedFileCount: 0 };
  }
  const anc = runGit(repoRoot, ['merge-base', '--is-ancestor', capturedCommit, currentCommit]);
  if (anc.ok) {
    const logRes = runGit(repoRoot, ['log', '--oneline', `${capturedCommit}..HEAD`, '--', ...watchPaths]);
    const commits = logRes.ok ? logRes.stdout.split('\n').filter(Boolean) : [];
    const diffRes = runGit(repoRoot, ['diff', '--name-only', `${capturedCommit}..HEAD`, '--', ...watchPaths]);
    const files = diffRes.ok ? diffRes.stdout.split('\n').filter(Boolean) : [];
    return {
      ancestor: true,
      commitsBehind: commits.length,
      recentCommits: commits.slice(0, 10),
      changedFiles: files.slice(0, 15),
      changedFileCount: files.length,
    };
  }
  const diffRes = runGit(repoRoot, ['diff', '--name-only', capturedCommit, 'HEAD', '--', ...watchPaths]);
  const files = diffRes.ok ? diffRes.stdout.split('\n').filter(Boolean) : [];
  return {
    ancestor: false,
    commitsBehind: 0,
    recentCommits: [],
    changedFiles: files.slice(0, 15),
    changedFileCount: files.length,
  };
}

/**
 * Compare captured screenshots in a manifest against the current git checkout so the viewer,
 * CLI, and nightly refresh know which platforms are fresh, stale, or have local edits.
 */
export function computeFreshness(
  repoRoot: string,
  manifest: StoryManifest | null,
  checkedAt: string = new Date().toISOString(),
): StoriesFreshnessReport {
  const headRes = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const repoCommit = headRes.ok ? headRes.stdout.trim() : '';
  const repoShortCommit = repoCommit.slice(0, 9);

  const deltaCache = new Map<string, GitDelta>();
  const getDelta = (platform: PlatformId, capturedCommit: string, watchPaths: readonly string[]): GitDelta => {
    const k = `${platform}:${capturedCommit}`;
    let cached = deltaCache.get(k);
    if (!cached) {
      cached = queryGitDelta(repoRoot, capturedCommit, repoCommit, watchPaths);
      deltaCache.set(k, cached);
    }
    return cached;
  };

  const platforms = {} as Record<PlatformId, PlatformFreshness>;
  const shots: Record<string, ShotFreshness> = {};

  for (const pid of KNOWN_PLATFORMS) {
    const watchPaths = [...PLATFORM_WATCH_PATHS[pid]];
    const dirtyEntries = repoCommit ? listDirtyWatchFiles(repoRoot, watchPaths) : [];
    const dirtyFiles = dirtyEntries.map((e) => e.file);
    const { cleanTreeHash, treeHash: currentTreeHash } = repoCommit
      ? computeTreeHashes(repoRoot, watchPaths, dirtyEntries)
      : { cleanTreeHash: '', treeHash: '' };
    const isDirty = dirtyFiles.length > 0;

    const expectedShots = manifest
      ? manifest.stories.filter((s) => s.platformStatus[pid]?.status === 'supported').length * manifest.themes.length
      : 0;
    const platformShots = manifest ? Object.entries(manifest.shots).filter(([, s]) => s.platform === pid) : [];
    const errorCount = manifest ? manifest.errors.filter((e) => e.platform === pid).length : 0;
    const runMeta = manifest?.runs?.[pid];

    const evalShotSource = (src: ShotSource | undefined): { freshness: ShotFreshness; delta: GitDelta } => {
      const emptyDelta: GitDelta = { ancestor: true, commitsBehind: 0, recentCommits: [], changedFiles: [], changedFileCount: 0 };
      if (!src) {
        return {
          freshness: {
            state: 'unknown',
            label: 'Untracked',
            commitsBehind: 0,
            dirtyFileCount: dirtyFiles.length,
            reason: 'Captured before freshness tracking; re-capture to track commits.',
          },
          delta: emptyDelta,
        };
      }
      if (!repoCommit) {
        return {
          freshness: {
            state: 'unknown',
            label: 'Unknown',
            commitsBehind: 0,
            dirtyFileCount: 0,
            capturedShortCommit: src.shortCommit,
            reason: 'Git repository state unavailable.',
          },
          delta: emptyDelta,
        };
      }
      if (!isDirty && !src.dirty && src.treeHash === currentTreeHash) {
        return {
          freshness: {
            state: 'fresh',
            label: 'Fresh',
            commitsBehind: 0,
            dirtyFileCount: 0,
            capturedShortCommit: src.shortCommit,
            reason: `Up to date with ${repoShortCommit}`,
          },
          delta: emptyDelta,
        };
      }
      if (isDirty && src.dirty && src.treeHash === currentTreeHash) {
        return {
          freshness: {
            state: 'dirty',
            label: 'Local edits',
            commitsBehind: 0,
            dirtyFileCount: dirtyFiles.length,
            capturedShortCommit: src.shortCommit,
            reason: `Matches current uncommitted edits (${dirtyFiles.length} ${plural(dirtyFiles.length, 'file')}).`,
          },
          delta: emptyDelta,
        };
      }
      const delta = getDelta(pid, src.commit, watchPaths);
      if (isDirty) {
        if (!src.dirty && src.treeHash === cleanTreeHash) {
          return {
            freshness: {
              state: 'dirty',
              label: `Dirty · ${dirtyFiles.length} ${plural(dirtyFiles.length, 'file')}`,
              commitsBehind: 0,
              dirtyFileCount: dirtyFiles.length,
              capturedShortCommit: src.shortCommit,
              reason: `${dirtyFiles.length} uncommitted ${plural(dirtyFiles.length, 'file')} since ${src.shortCommit}`,
            },
            delta,
          };
        }
        const label = delta.commitsBehind > 0 ? `Stale · ${delta.commitsBehind}c + dirty` : 'Stale · dirty';
        const reason =
          delta.commitsBehind > 0
            ? `${delta.commitsBehind} ${plural(delta.commitsBehind, 'commit')} since ${src.shortCommit} plus ${dirtyFiles.length} uncommitted ${plural(dirtyFiles.length, 'file')}`
            : `Source changed since capture at ${src.shortCommit} (${dirtyFiles.length} uncommitted ${plural(dirtyFiles.length, 'file')})`;
        return {
          freshness: {
            state: 'stale',
            label,
            commitsBehind: delta.commitsBehind,
            dirtyFileCount: dirtyFiles.length,
            capturedShortCommit: src.shortCommit,
            reason,
          },
          delta,
        };
      }
      if (delta.commitsBehind > 0) {
        return {
          freshness: {
            state: 'stale',
            label: `Stale · ${delta.commitsBehind} ${plural(delta.commitsBehind, 'commit')}`,
            commitsBehind: delta.commitsBehind,
            dirtyFileCount: 0,
            capturedShortCommit: src.shortCommit,
            reason: `${delta.commitsBehind} ${plural(delta.commitsBehind, 'commit')} landed since ${src.shortCommit}`,
          },
          delta,
        };
      }
      if (src.dirty) {
        return {
          freshness: {
            state: 'stale',
            label: 'Stale · was dirty',
            commitsBehind: 0,
            dirtyFileCount: 0,
            capturedShortCommit: src.shortCommit,
            reason: `Captured from uncommitted local edits at ${src.shortCommit}`,
          },
          delta,
        };
      }
      if (delta.changedFileCount > 0) {
        return {
          freshness: {
            state: 'stale',
            label: `Stale · ${delta.changedFileCount} ${plural(delta.changedFileCount, 'file')}`,
            commitsBehind: 0,
            dirtyFileCount: 0,
            capturedShortCommit: src.shortCommit,
            reason: `${delta.changedFileCount} changed ${plural(delta.changedFileCount, 'file')} vs ${src.shortCommit}`,
          },
          delta,
        };
      }
      return {
        freshness: {
          state: 'stale',
          label: 'Stale',
          commitsBehind: 0,
          dirtyFileCount: 0,
          capturedShortCommit: src.shortCommit,
          reason: `Captured at ${src.shortCommit}, differs from ${repoShortCommit}`,
        },
        delta,
      };
    };

    let freshShots = 0;
    let staleShots = 0;
    let dirtyShots = 0;
    let unknownShots = 0;
    let worstStale: { freshness: ShotFreshness; delta: GitDelta; src?: ShotSource; capturedAt: string } | null = null;
    let worstDirty: { freshness: ShotFreshness; delta: GitDelta; src?: ShotSource; capturedAt: string } | null = null;
    let repShot: { freshness: ShotFreshness; delta: GitDelta; src?: ShotSource; capturedAt: string } | null = null;

    for (const [key, shot] of platformShots) {
      const src = shot.source ?? (runMeta?.source ? toShotSource(runMeta.source) : undefined);
      const evaluated = evalShotSource(src);
      shots[key] = evaluated.freshness;
      if (evaluated.freshness.state === 'fresh') freshShots++;
      else if (evaluated.freshness.state === 'stale') {
        staleShots++;
        if (
          !worstStale ||
          evaluated.freshness.commitsBehind > worstStale.freshness.commitsBehind ||
          (evaluated.freshness.commitsBehind === worstStale.freshness.commitsBehind && shot.capturedAt < worstStale.capturedAt)
        ) {
          worstStale = { ...evaluated, src, capturedAt: shot.capturedAt };
        }
      } else if (evaluated.freshness.state === 'dirty') {
        dirtyShots++;
        if (!worstDirty || shot.capturedAt < worstDirty.capturedAt) {
          worstDirty = { ...evaluated, src, capturedAt: shot.capturedAt };
        }
      } else {
        unknownShots++;
      }
      if (!repShot || shot.capturedAt > repShot.capturedAt) {
        repShot = { ...evaluated, src, capturedAt: shot.capturedAt };
      }
    }

    const totalShots = platformShots.length;
    const chosen = worstStale ?? worstDirty ?? repShot;
    let state: FreshnessState;
    let label: string;
    let reason: string;

    if (totalShots === 0) {
      state = 'missing';
      label = 'Not captured';
      reason = expectedShots > 0 ? `0 of ${expectedShots} shots captured.` : 'No supported stories.';
    } else if (errorCount > 0) {
      state = 'stale';
      label = `Failed · ${errorCount}`;
      reason = `${errorCount} capture ${plural(errorCount, 'error')} recorded.`;
    } else if (staleShots > 0 && worstStale) {
      state = 'stale';
      label = worstStale.freshness.label;
      reason =
        staleShots < totalShots
          ? `${staleShots} of ${totalShots} shots stale (${worstStale.freshness.reason})`
          : worstStale.freshness.reason;
    } else if (expectedShots > 0 && totalShots < expectedShots) {
      state = 'stale';
      label = `Incomplete · ${totalShots}/${expectedShots}`;
      reason = `Only ${totalShots} of ${expectedShots} supported shots captured.`;
    } else if (dirtyShots > 0 && worstDirty) {
      state = 'dirty';
      label = worstDirty.freshness.label;
      reason = worstDirty.freshness.reason;
    } else if (unknownShots > 0) {
      state = 'unknown';
      label = 'Untracked';
      reason = 'Captured before freshness tracking; re-capture to track commits.';
    } else {
      state = 'fresh';
      label = 'Fresh';
      reason = repoShortCommit ? `Up to date with ${repoShortCommit}` : 'Up to date';
    }

    const srcForMeta = chosen?.src ?? runMeta?.source;
    platforms[pid] = {
      platform: pid,
      state,
      label,
      ...(srcForMeta?.commit ? { capturedCommit: srcForMeta.commit } : {}),
      ...(srcForMeta?.shortCommit ? { capturedShortCommit: srcForMeta.shortCommit } : {}),
      ...(runMeta?.capturedAt ?? chosen?.capturedAt ? { capturedAt: runMeta?.capturedAt ?? chosen?.capturedAt } : {}),
      ...(srcForMeta ? { capturedDirty: srcForMeta.dirty } : {}),
      ...(repoCommit ? { currentCommit: repoCommit, currentShortCommit: repoShortCommit } : {}),
      commitsBehind: chosen?.delta.commitsBehind ?? 0,
      recentCommits: chosen?.delta.recentCommits ?? [],
      changedFiles: chosen?.delta.changedFiles ?? [],
      changedFileCount: chosen?.delta.changedFileCount ?? 0,
      dirtyFiles: dirtyFiles.slice(0, 15),
      dirtyFileCount: dirtyFiles.length,
      freshShots,
      staleShots,
      totalShots,
      expectedShots,
      errorCount,
      reason,
    };
  }

  return {
    checkedAt,
    repoCommit,
    repoShortCommit,
    platforms,
    shots,
  };
}

/** Find the main git worktree root for a repo or linked worktree, or null if unavailable. */
export function findMainWorktree(repoRoot: string): string | null {
  const res = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return null;
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      const wt = line.slice('worktree '.length).trim();
      if (wt) return wt;
    }
  }
  return null;
}

/**
 * Resolve the .stories directory for reading (viewer, --status, agents in worktrees):
 * uses explicitDir when given, else local .stories/ if it has a manifest, else falls
 * back to the main checkout's .stories/ when running inside a linked git worktree.
 */
export function resolveStoriesDir(
  repoRoot: string,
  explicitDir?: string,
): { dir: string; fromMainWorktree: boolean } {
  if (explicitDir) return { dir: path.resolve(explicitDir), fromMainWorktree: false };
  const localDir = path.join(repoRoot, '.stories');
  if (fs.existsSync(path.join(localDir, 'manifest.json'))) {
    return { dir: localDir, fromMainWorktree: false };
  }
  const mainWt = findMainWorktree(repoRoot);
  if (mainWt) {
    try {
      const mainReal = fs.realpathSync(mainWt);
      const repoReal = fs.realpathSync(repoRoot);
      if (mainReal !== repoReal) {
        const mainDir = path.join(mainReal, '.stories');
        if (fs.existsSync(path.join(mainDir, 'manifest.json'))) {
          return { dir: mainDir, fromMainWorktree: true };
        }
      }
    } catch {
      // Ignore if worktree path no longer exists.
    }
  }
  return { dir: localDir, fromMainWorktree: false };
}

/** Format a compact relative age like "4m", "3h", "2d" for CLI tables. */
export function formatRelativeAge(iso?: string, nowMs: number = Date.now()): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '-';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}
