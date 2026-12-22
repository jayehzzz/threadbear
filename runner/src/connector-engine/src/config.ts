// Loads and checks upstreams.json, agents.json and policy.json. Each comes
// from the install's own config folder if it has one, otherwise from the
// example that ships with the app (config/<name>.example.json). These files
// hold no secrets: tokens and OAuth data live in secrets/.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { type Logger, silentLogger } from "./log.ts";
import { SEPARATORS } from "./naming.ts";
import { isLoopbackHost } from "./settings.ts";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PREFIX_PATTERN = /^[a-z0-9]{1,10}$/;
// Built-in tools use this prefix, so no upstream may.
export const BUILTIN_PREFIX = "connectors";

const idSchema = z
  .string()
  .regex(ID_PATTERN, "use 1 to 32 lowercase letters, digits or dashes");

// Env values for stdio servers: plain strings for non-secret settings, or a
// file under secrets/ for anything secret. Never inline a secret here.
const envValueSchema = z.union([
  z.string(),
  z.strictObject({ secretFile: z.string().min(1) }),
]);

const upstreamCommon = {
  id: idSchema,
  title: z.string().min(1).max(80),
  prefix: z
    .string()
    .regex(PREFIX_PATTERN, "use 1 to 10 lowercase letters or digits"),
  enabled: z.boolean().default(true),
  tags: z.array(z.string().regex(/^[a-z0-9-]{1,32}$/)).default([]),
  timeoutMs: z.number().int().min(1000).max(15 * 60_000).optional(),
};

const httpAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("none") }),
  z.strictObject({ type: z.literal("bearer") }),
  z.strictObject({
    type: z.literal("oauth"),
    // "static" reads secrets/clients/<id>.json instead of registering.
    client: z.enum(["static", "dynamic"]).optional(),
  }),
]);

const httpUpstreamSchema = z.strictObject({
  ...upstreamCommon,
  type: z.literal("http"),
  url: z.url(),
  auth: httpAuthSchema,
  scopes: z.array(z.string().min(1)).optional(),
  // A server on this computer (http://127.0.0.1:<port>/...). Without it a
  // loopback URL is refused like any private address. Only ever true.
  local: z.literal(true).optional(),
});

const stdioUpstreamSchema = z.strictObject({
  ...upstreamCommon,
  type: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), envValueSchema).default({}),
  cwd: z.string().optional(),
});

// Gmail or Google Calendar through the built-in stdio server
// (src/google/server.ts), signed in with the user's own Google OAuth client.
// Upstreams with the same account share one sign-in: the client is in
// secrets/clients/<account>.json and the tokens in secrets/oauth/<account>.json.
const googleUpstreamSchema = z.strictObject({
  ...upstreamCommon,
  type: z.literal("google"),
  service: z.enum(["gmail", "calendar"]),
  account: idSchema.default("google"),
});

const upstreamSchema = z.discriminatedUnion("type", [
  httpUpstreamSchema,
  stdioUpstreamSchema,
  googleUpstreamSchema,
]);

export type UpstreamConfig = z.infer<typeof upstreamSchema>;
export type HttpUpstreamConfig = z.infer<typeof httpUpstreamSchema>;
export type StdioUpstreamConfig = z.infer<typeof stdioUpstreamSchema>;
export type GoogleUpstreamConfig = z.infer<typeof googleUpstreamSchema>;

// The MCP clients scripts/install-clients.sh knows how to wire.
const CLIENT_TYPES = ["claude", "codex", "grok", "muse"] as const;

const agentSchema = z.strictObject({
  id: idSchema,
  title: z.string().min(1).max(80),
  // Upstream ids or globs, "tag:<tag>", and "!..." to exclude.
  upstreams: z.array(z.string().min(1)).default([]),
  // "__" gives <prefix>__<tool>. "_" gives <prefix>_<tool> for clients
  // that refuse a second "__" in a tool name (Grok).
  toolSeparator: z.enum(SEPARATORS).default("__"),
  // Which client on the agents' Mac uses this agent's token, for
  // install-clients.sh. The gateway itself ignores it. configDir is the
  // client's config folder (CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME or
  // Muse's settings folder) when it isn't the default; "~/" is the home
  // folder of whoever runs install-clients.sh.
  client: z
    .strictObject({
      type: z.enum(CLIENT_TYPES),
      configDir: z.string().min(1).optional(),
    })
    .optional(),
});

// Only the runner can supply a per-session visibility choice. It does
// not alter the policy for a direct call.
export type AgentConfig = z.infer<typeof agentSchema> & { omitFromList?: string };

// "ask" used to hold a call for the owner's approval. Approvals are gone, so
// a policy.json that still says "ask" loads, and reads it as "deny": an old
// file never gets wider access than it had.
const actionSchema = z.enum(["allow", "ask", "deny"]);
export type PolicyAction = "allow" | "deny";

const policyRuleSchema = z.strictObject({
  tool: z.string().min(1),
  action: actionSchema,
  agents: z.array(z.string().min(1)).optional(),
  upstreams: z.array(z.string().min(1)).optional(),
  ifArgs: z.array(z.string().min(1)).optional(),
});

export type PolicyRule = Omit<z.infer<typeof policyRuleSchema>, "action"> & { action: PolicyAction };

const policySchema = z.strictObject({
  default: actionSchema.default("allow"),
  rules: z.array(policyRuleSchema).default([]),
});

export type Policy = { default: PolicyAction; rules: PolicyRule[] };

export type Config = {
  upstreams: UpstreamConfig[];
  agents: AgentConfig[];
  policy: Policy;
};

export type ConfigOptions = {
  // Lets tests use http://127.0.0.1 upstreams. Never set in production.
  allowLoopbackHttp?: boolean;
  // Hears a policy.json that still says "ask".
  log?: Logger;
};

function fail(file: string, error: z.ZodError | string): never {
  const detail =
    typeof error === "string" ? error : z.prettifyError(error);
  throw new Error(`${file} is not valid:\n${detail}`);
}

function parseUpstreams(
  raw: unknown,
  options: ConfigOptions = {},
  file = "upstreams.json",
): UpstreamConfig[] {
  const result = z.array(upstreamSchema).safeParse(raw);
  if (!result.success) fail(file, result.error);
  const upstreams = result.data;
  const ids = new Set<string>();
  const prefixes = new Set<string>();
  for (const upstream of upstreams) {
    if (ids.has(upstream.id)) fail(file, `Two upstreams use the id "${upstream.id}".`);
    ids.add(upstream.id);
    if (upstream.prefix === BUILTIN_PREFIX) {
      fail(file, `The prefix "${BUILTIN_PREFIX}" is kept for built-in tools.`);
    }
    if (prefixes.has(upstream.prefix)) {
      fail(file, `Two upstreams use the prefix "${upstream.prefix}".`);
    }
    prefixes.add(upstream.prefix);
    if (upstream.type === "http") {
      const url = new URL(upstream.url);
      if (upstream.local) {
        // Marked by the owner as a server on this computer: that address
        // and nothing else, and no sign-in flow, which fetches other URLs.
        // Numbers only: "localhost" is whatever the resolver says it is.
        if (url.hostname === "localhost" || !isLoopbackHost(url.hostname) || (url.protocol !== "http:" && url.protocol !== "https:")) {
          fail(file, `${upstream.id}: a local upstream's URL must be on this computer (http://127.0.0.1:<port>/...).`);
        }
        if (upstream.auth.type === "oauth") {
          fail(file, `${upstream.id}: a local upstream takes a token or no sign-in, not oauth.`);
        }
      }
      const loopbackOk =
        (options.allowLoopbackHttp || upstream.local === true) &&
        url.protocol === "http:" &&
        isLoopbackHost(url.hostname);
      if (url.protocol !== "https:" && !loopbackOk) {
        fail(file, `${upstream.id}: upstream URLs must use https.`);
      }
      if (url.username || url.password) {
        fail(file, `${upstream.id}: put credentials in secrets/, not in the URL.`);
      }
    }
  }
  // A Google account's files are secrets/oauth/<account>.json and
  // secrets/clients/<account>.json, so it can't share an id with an
  // upstream that keeps its own files there.
  for (const upstream of upstreams) {
    if (upstream.type !== "google") continue;
    const clash = upstreams.find((other) => other.type !== "google" && other.id === upstream.account);
    if (clash) fail(file, `${upstream.id}: the Google account "${upstream.account}" has the same id as another upstream.`);
  }
  return upstreams;
}

function parseAgents(raw: unknown, file = "agents.json"): AgentConfig[] {
  const result = z.array(agentSchema).safeParse(raw);
  if (!result.success) fail(file, result.error);
  const ids = new Set<string>();
  for (const agent of result.data) {
    if (ids.has(agent.id)) fail(file, `Two agents use the id "${agent.id}".`);
    ids.add(agent.id);
  }
  return result.data;
}

function parsePolicy(raw: unknown, file = "policy.json", log: Logger = silentLogger): Policy {
  const result = policySchema.safeParse(raw);
  if (!result.success) fail(file, result.error);
  const { data } = result;
  if (data.default === "ask" || data.rules.some((rule) => rule.action === "ask")) {
    log.warn(`${file} still uses "ask", which Connectors no longer has, so those calls are denied. Change each "ask" to "allow" or "deny".`);
  }
  const action = (value: z.infer<typeof actionSchema>): PolicyAction => (value === "ask" ? "deny" : value);
  return { default: action(data.default), rules: data.rules.map((rule) => ({ ...rule, action: action(rule.action) })) };
}

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Can't read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} isn't valid JSON: ${(error as Error).message}`);
  }
}

// search.json: what connectors__search needs to know about this install's
// own data (search.ts). Optional, and nothing ships with it.
const searchSchema = z.strictObject({
  // Notion data sources searched for themselves, under their own heading:
  // a workspace search buries their pages under everything else.
  notionDataSources: z
    .array(
      z.strictObject({
        // The Notion service's id in the service list.
        service: idSchema,
        // The data source's collection:// address.
        url: z.string().min(1).max(200),
        // The heading its results go under ("Recorded calls").
        label: z.string().min(1).max(60),
      }),
    )
    .max(20)
    .default([]),
});

// `error` says why the file was left out, in words for the agent to pass on.
export type SearchConfig = z.infer<typeof searchSchema> & { error?: string };

/**
 * Reads config/search.json. A missing file is no settings. A bad one is
 * left out and reported in every search, so a typo there costs the extra
 * sources and never the host.
 */
export function loadSearchConfig(dirs: Pick<ConfigDirs, "configDir">): SearchConfig {
  const file = join(dirs.configDir, "search.json");
  if (!existsSync(file)) return { notionDataSources: [] };
  let why: string;
  try {
    const result = searchSchema.safeParse(readJson(file));
    if (result.success) return result.data;
    why = z.prettifyError(result.error);
  } catch (error) {
    why = (error as Error).message;
  }
  return {
    notionDataSources: [],
    error: `config/search.json isn't valid, so its Notion data sources were left out: ${why.replace(/\s+/g, " ").slice(0, 300)}`,
  };
}

export type ConfigDirs = { configDir: string; examplesDir: string };
type ConfigName = "upstreams" | "agents" | "policy";

/** The install's own <name>.json if it exists, else the shipped example. */
function configFile(dirs: ConfigDirs, name: ConfigName): string {
  const own = join(dirs.configDir, `${name}.json`);
  return existsSync(own) ? own : join(dirs.examplesDir, `${name}.example.json`);
}

export function loadConfig(
  dirs: ConfigDirs,
  options: ConfigOptions = {},
): Config {
  const upstreamsFile = configFile(dirs, "upstreams");
  const agentsFile = configFile(dirs, "agents");
  const policyFile = configFile(dirs, "policy");
  return {
    upstreams: parseUpstreams(readJson(upstreamsFile), options, upstreamsFile),
    agents: parseAgents(readJson(agentsFile), agentsFile),
    policy: parsePolicy(readJson(policyFile), policyFile, options.log),
  };
}
