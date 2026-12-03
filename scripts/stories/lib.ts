// Shared helpers for Threadbear's Cross-Platform State Matrix (shared/stories/).
// Pure Node 24 TypeScript (erasableSyntaxOnly), zero external dependencies.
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

export interface PlannedRecipe {
  status: 'planned';
}

export interface UnsupportedRecipe {
  status: 'unsupported';
  reason: string;
}

export type PlatformRecipe = DesktopRecipe | IosRecipe | PlannedRecipe | UnsupportedRecipe;

export interface StoryDefinition {
  id: string;
  group: string;
  title: string;
  description: string;
  platforms: {
    desktop: DesktopRecipe | PlannedRecipe | UnsupportedRecipe;
    ios: IosRecipe | PlannedRecipe | UnsupportedRecipe;
    android: PlannedRecipe | UnsupportedRecipe;
    web: PlannedRecipe | UnsupportedRecipe;
  };
}

export interface StoryCatalog {
  version: 1;
  themes: ThemeId[];
  platforms: PlatformInfo[];
  stories: StoryDefinition[];
}

export type BaselineDiffStatus = 'no-baseline' | 'unchanged' | 'changed' | 'new';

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

export function buildCapturedShot(
  outDir: string,
  platform: PlatformId,
  theme: ThemeId,
  storyId: string,
  baseline: BaselineManifest | null,
  capturedAt: string = new Date().toISOString(),
): CapturedShot {
  const rel = shotRelativePath(platform, theme, storyId, 'shots');
  const full = path.join(outDir, rel);
  const { sha256, bytes } = sha256File(full);
  const dims = readPngSize(full);
  const key = shotKey(platform, theme, storyId);
  const { baselineDiff, baselineFile } = compareShotToBaseline(outDir, baseline, key, sha256);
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
        mergedShots[k] = {
          ...rest,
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
export function pickIosHost(opts: {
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
      throw new Error(`iOS build host ${opts.host} is unreachable or lacks Xcode; pass --local to run on this Mac.`);
    }
    return opts.host;
  }
  if (opts.configuredHosts.length > 0) {
    for (const candidate of opts.configuredHosts) {
      if (opts.probeHost(candidate)) return candidate;
    }
    throw new Error(
      `None of the configured updateBuildHosts (${opts.configuredHosts.join(', ')}) answered with Xcode; pass --local to run on this Mac.`,
    );
  }
  return null;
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

  return { manifest, assets, aliases };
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
