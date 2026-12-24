// GitHub's own sign-in on the owner's cloud runner, for a repo it can't fetch
// without one (docs/protocol/cloud-start.md, "GitHub"). `gh auth login` in its
// browser form prints a code; the person enters it on github.com, and gh
// keeps the token it gets on this machine's disk. Nothing here reads it.
import { spawn } from 'node:child_process';
import type { Logger } from './log.ts';

export type GitHubState = { state: 'signedIn' | 'waiting' | 'idle' | 'failed'; code?: string; url?: string; login?: string; message?: string };

const PAGE = 'https://github.com/login/device';
// GitHub's codes last 15 minutes.
const CODE_MS = 15 * 60_000;
// (Short, as everything else asked of this runner waits behind it.)
const FIRST_LINE_MS = 15_000;

type Going = { code?: string; stop: () => void };

export class GitHubSignIn {
  private going?: Going;
  private failed?: string;
  private log: Logger;
  private gh: string;
  constructor(log: Logger, gh = 'gh') {
    this.log = log;
    this.gh = gh;
  }

  /** A code is out: the runner stays up for it. */
  waiting(): boolean {
    return Boolean(this.going);
  }

  /** The GitHub login gh has here, asked of GitHub. */
  async login(): Promise<string | undefined> {
    const r = await this.run(['api', '--hostname', 'github.com', 'user', '--jq', '.login']);
    return r.ok && /^[A-Za-z0-9-]{1,39}$/.test(r.out.trim()) ? r.out.trim() : undefined;
  }

  async signIn(action: 'start' | 'check' | 'cancel'): Promise<GitHubState> {
    if (action === 'cancel') {
      this.going?.stop();
      this.going = undefined;
      return { state: 'idle' };
    }
    if (this.going?.code) return { state: 'waiting', code: this.going.code, url: PAGE };
    const login = await this.login();
    if (login) return { state: 'signedIn', login };
    if (action === 'check') return this.failed ? { state: 'failed', message: this.failed } : { state: 'idle' };
    return this.start();
  }

  private async start(): Promise<GitHubState> {
    this.going?.stop();
    this.failed = undefined;
    const child = spawn(this.gh, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: CODE_MS });
    const going: Going = { stop: () => child.kill('SIGTERM') };
    this.going = going;
    const mine = () => this.going === going;
    let said = '';
    const code = await new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), FIRST_LINE_MS);
      const read = (b: Buffer) => {
        if (said.length < 8000) said += b.toString('utf8');
        const m = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(said);
        if (m) resolve(m[1]);
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('error', () => resolve(undefined));
      child.once('close', (exit) => {
        clearTimeout(timer);
        resolve(undefined);
        if (mine()) void this.finished(exit === 0, mine);
      });
    });
    if (!code || !mine()) {
      if (mine()) {
        going.stop();
        this.going = undefined;
        this.failed = "GitHub didn't give a code to sign in with. Try again.";
      }
      return { state: 'failed', message: this.failed ?? "GitHub's sign-in was stopped." };
    }
    going.code = code;
    return { state: 'waiting', code, url: PAGE };
  }

  private async finished(ok: boolean, mine: () => boolean): Promise<void> {
    // git asks gh for the token from here on.
    const set = ok && (await this.run(['auth', 'setup-git', '--hostname', 'github.com'])).ok;
    // Stopped meanwhile, and maybe another begun.
    if (!mine()) return;
    this.going = undefined;
    if (!set) this.failed = "GitHub's sign-in didn't finish. Ask for a new code.";
    this.log.info('GitHub sign-in ended', { ok: set });
  }

  private run(args: string[]): Promise<{ ok: boolean; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.gh, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
      let out = '';
      child.stdout.on('data', (b: Buffer) => {
        if (out.length < 4000) out += b.toString('utf8');
      });
      child.once('error', () => resolve({ ok: false, out: '' }));
      child.once('close', (exit) => resolve({ ok: exit === 0, out }));
    });
  }
}
