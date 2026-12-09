// Runner screens (experiment runnerScreens): the owner lists a web address
// for a runner's screen in this runner's runner.json, such as a Voxl stream
// on that machine, and runners.list passes it on as that runner's
// `screenUrl`, so the app's Runners panel can offer to open it in the
// browser. Nothing here starts, reaches or checks the screen itself, and
// nothing goes to the backend: the addresses stay in this Mac's runner.json.
// A hand-written address wins over the screen Threadbear sets up on a
// runner (screen.ts), which runners.list carries as `screen`.
//
//   "screens": { "studio": "https://studio.example.ts.net:6901/" }
//
// Keyed by a runner's name (any case) or id. Only https addresses, or http
// on this Mac's own loopback, are passed on, and without their query or
// fragment (a sign-in like Voxl's `?token=`): screen.open (screen.ts) gives
// the app the whole address, and no thread may call it.
import { peekRunnerJson } from './config.ts';
import { experimentOn } from './experiments.ts';

const SCREENS_EXPERIMENT = 'runnerScreens';

// Whether runners.list carries screens at all: the hand-written addresses
// here, and the screens Threadbear sets up (screen.ts).
export function screensOn(home: string): boolean {
  return experimentOn(home, SCREENS_EXPERIMENT);
}

// A web address the app may open, or undefined.
export function screenUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2000) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.href;
  return undefined;
}

// The addresses runner.json gives, by name (lower case) or id, whole.
function written(home: string): Map<string, string> {
  const byKey = new Map<string, string>();
  const screens = peekRunnerJson(home).screens;
  if (!screens || typeof screens !== 'object' || Array.isArray(screens)) return byKey;
  for (const [key, value] of Object.entries(screens)) {
    const url = screenUrl(value);
    if (url) byKey.set(key.trim().toLowerCase(), url);
  }
  return byKey;
}

/** The hand-written address for a runner, whole (its sign-in too): only screen.open hands it out. */
export function handWrittenScreen(home: string, runner: { id: string; name: string }): string | undefined {
  if (!screensOn(home)) return undefined;
  const byKey = written(home);
  return byKey.get(runner.id.toLowerCase()) ?? (runner.name.trim() ? byKey.get(runner.name.trim().toLowerCase()) : undefined);
}

// An address without its query or fragment: a sign-in (`?token=`) stays
// out of runners.list, which any thread may read.
function withoutSignIn(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

// Each runner with the screen address runner.json gives it (without its
// sign-in), while the experiment is on; the list as it was otherwise.
export function withScreens<T extends { id: string; name: string }>(home: string, runners: T[]): (T & { screenUrl?: string })[] {
  if (!screensOn(home)) return runners;
  const byKey = written(home);
  if (!byKey.size) return runners;
  return runners.map((r) => {
    const url = byKey.get(r.id.toLowerCase()) ?? byKey.get(r.name.trim().toLowerCase());
    return url ? { ...r, screenUrl: withoutSignIn(url) } : r;
  });
}
