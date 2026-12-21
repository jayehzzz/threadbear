// Per-agent bearer tokens: cn_<agentId>_<64 hex>. Only a SHA-256 of each
// token is stored, in secrets/agents.json (0600). The CLI prints a new
// token once; nothing else ever prints or logs one.

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";

import { type Logger, consoleLogger, errorMessage } from "./log.ts";

const TOKEN_PATTERN = /^cn_([a-z0-9][a-z0-9-]{0,31})_([0-9a-f]{64})$/;

type AgentSecret = {
  sha256: string;
  createdAt: string;
  rotatedAt?: string;
};

export type AgentSecrets = {
  version: 1;
  agents: Record<string, AgentSecret>;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parseToken(token: string): { agentId: string } | null {
  const match = TOKEN_PATTERN.exec(token);
  return match ? { agentId: match[1]! } : null;
}

function readAgentSecrets(path: string): AgentSecrets {
  if (!existsSync(path)) return { version: 1, agents: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  const agents = isPlainObject(parsed) ? parsed.agents : undefined;
  // Read as no agents, a file of the wrong shape would sign every agent out
  // (and the CLI would write that back), so it's refused like bad JSON.
  if (!isPlainObject(agents)) throw new Error("it isn't an object with an agents object");
  return { version: 1, agents: agents as AgentSecrets["agents"] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verifyToken(secrets: AgentSecrets, token: string): string | null {
  const parsed = parseToken(token);
  if (!parsed) return null;
  const stored = secrets.agents[parsed.agentId];
  if (!stored || !/^[0-9a-f]{64}$/.test(stored.sha256)) return null;
  const expected = Buffer.from(stored.sha256, "hex");
  const actual = Buffer.from(hashToken(token), "hex");
  return timingSafeEqual(expected, actual) ? parsed.agentId : null;
}

/**
 * Reads secrets/agents.json again whenever it changes on disk, so
 * `connectors agent add` takes effect without a restart. A file it can't
 * read (cut short by a power cut, say) keeps the tokens from before.
 */
export class TokenStore {
  private secrets: AgentSecrets = { version: 1, agents: {} };
  private stamp = "";
  private reported = "";
  private readonly path: string;
  private readonly log: Logger;

  constructor(path: string, log: Logger = consoleLogger) {
    this.path = path;
    this.log = log;
  }

  current(): AgentSecrets {
    let stamp = "missing";
    try {
      const stat = statSync(this.path);
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch (error) {
      // No file yet means no agents. Any other failure (no permission, out
      // of file handles) says nothing about the tokens, so they stay.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return this.secrets;
    }
    if (stamp !== this.stamp) {
      // Stamped first, so a bad file is read once, not on every request.
      const previous = this.stamp;
      this.stamp = stamp;
      try {
        this.secrets = readAgentSecrets(this.path);
      } catch (error) {
        // A read that failed (no permission, out of file handles) says
        // nothing about the file, so the next request tries it again.
        if ((error as NodeJS.ErrnoException).code !== undefined) this.stamp = previous;
        // Said once per version of the file. Not the parse error's text: it
        // quotes the file.
        if (stamp !== this.reported) {
          this.reported = stamp;
          const why = error instanceof SyntaxError ? "it isn't valid JSON" : errorMessage(error);
          this.log.error(`Couldn't read ${this.path} (${why}), so agents keep the tokens from before.`);
        }
      }
    }
    return this.secrets;
  }

  verify(token: string): string | null {
    return verifyToken(this.current(), token);
  }

  has(agentId: string): boolean {
    return Boolean(this.current().agents[agentId]);
  }
}
