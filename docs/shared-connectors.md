# Shared connections

Open **Settings > Connectors**. Click **Add** beside a service, then **Connect**
if it asks you to sign in, then **Refresh**. DeepWiki works without a login.
A new thread can now use that service on this runner. If you change providers
in a thread, Threadbear automatically shares the services the host allows
for the new provider, if it accepts HTTP MCP servers. A running session may
keep its old tool list until it restarts.
**Remove** stops serving that connection. To sign out as well, use **Manage**
before removing it.

Your accounts appear first. Choose **Show** to see services you can add
on this device. An account available through a host already works here.
Adding the same service locally sets up a separate connection.

The setup list and the Updates panel offer this once. **Skip** dismisses both.
An existing PlugBear gateway keeps its connections and policy. Threadbear
doesn't move its accounts or edit any provider settings. Avoid adding a service
twice while migrating. Switch one at a time and check its tools in a fresh
thread before retiring your previous connection.

## Where the settings live

The paths below start at `secrets/shared-connectors/` inside the runner's
data folder. Treat that whole folder as private. The runner reads each file
from `config/` if present and otherwise uses the [bundled examples](../runner/src/connector-engine/config).
Only services added in Settings run. File changes take effect at the next
host start, except for the runner allowlist, which is checked on every request.

- For Gmail or Calendar, enable the corresponding API in your Google Cloud
  project. Create a Web application OAuth client with the redirect URI
  `http://127.0.0.1:8796/oauth/callback` or your shared HTTPS origin followed
  by `/oauth/callback`. Save its downloaded JSON privately as
  `secrets/clients/google.json` here. Both services use that Google login.
- Slack lets agents in only through an app your workspace makes for itself,
  so its row says **Needs your own Slack app** and offers **Set up with an
  agent** instead of Add. That starts a thread that opens Slack's Create an
  app page already filled in (public channels only, and this host's
  `/oauth/callback` as its sign-in address), asks you for the new app's
  Client ID and Client Secret with secret cards, saves them privately as
  `secrets/clients/slack.json` here and adds Slack; then you click
  **Connect** beside it and Allow. The thread never sees the secret, and it can't swap the app once you've signed
  in. To use a different app later, click **Manage** beside Slack, then
  **Disconnect**, and set it up again. Agents can read and search public channels and save
  drafts; sending or scheduling a message asks you first. A workspace that
  only lets admins add apps needs an admin's OK first.
- A built-in service with `"client":"static"` in its `auth` takes a client
  you made yourself from `secrets/clients/<id>.json`: `{"client_id":"…",
  "client_secret":"…"}`, with the redirect URI as above.
- To add your own HTTPS MCP server, copy the
  [service list](../runner/src/connector-engine/config/upstreams.example.json)
  to `config/upstreams.json` and add an entry like the one below. For a bearer
  service the matching file is `secrets/upstream-tokens/example`. Keep secrets
  out of the URL and the service list. Use Settings > Plugins for local commands.

```json
{"id":"example","title":"Example","prefix":"example","type":"http","url":"https://example.org/mcp","auth":{"type":"bearer"}}
```

The host refuses every private address, its own computer's included. For an
MCP server that runs on the host's own computer, add `"local": true` and
give its `http://127.0.0.1:<port>/…` address, in numbers, not `localhost`.
A local service takes a token or no sign-in. The host talks to that one
address and port only, and refuses a redirect anywhere else.

For remote MCP servers, the host counts bytes after decompression. It stops
reading at 12 MiB per HTTP response, including a streamed response. A tool
result still has to fit in 10 MiB. If it doesn't fit, ask for a smaller page.

The tool list has a separate 4 MiB allowance across all its pages. A service
can list up to 1,024 tools. Names and titles can have up to 1,024 characters
each and descriptions up to 65,536. The host rejects the whole list if the
metadata exceeds 100,000 values or goes more than 64 levels deep.

## Limit accounts by provider

By default, providers share the same services. To limit them, create
`config/provider-access.json` on the host. Give each provider either
`"*"` for all enabled services or a list of exact service IDs. For example,

```json
{"claude":["gmail"],"codex":"*","grok":["gcal"]}
```

In this example Claude gets only Gmail, Codex gets all enabled services and
Grok gets only Calendar. Providers missing from the file get no services.
Use a separate ID for each account. Adding another account leaves explicit
lists unchanged. An invalid file stops the host from starting.

The host applies these limits automatically when a session starts. A remote
runner can only use services that its own entry in `runners.json` also allows.
Upgrade the host first, then add `"sendProvider":true` alongside `origin` in
each updated client’s `config/remote.json`. Restart each client runner before
turning on limits and restarting the host. Older hosts reject this field
in signed requests. Clients that omit the provider get
no services on a restricted host.

These limits cover Threadbear's shared tools. Other plugins, a provider's own
connections and messages already in the thread are separate. A new provider
in the same thread gets only the services it may use. Existing remote
sessions keep their own signed grants until expiry or runner revocation.

## What agents may call

Each rule in the policy either allows a tool or denies it. Rules are checked
in order and the first one that matches decides, then the default. A denied
tool is left out of the agent's tool list when the policy refuses it
whatever the arguments, and calling it by name is refused and written to
the call history.

The [default policy](../runner/src/connector-engine/config/policy.example.json)
allows everything except sending, replying, forwarding, posting and
scheduling messages, deleting and trashing, sharing, changing permissions,
inviting, and calendar events with attendees (which invite people). Drafts
and label changes are allowed: Slack's `slack_send_message_draft` and Gmail's
drafts wait for you to send them. A `config/policy.json` of your own doesn't
pick up later changes to the default, so copy those rules across if you want
them. Check the names your server uses. To keep agents off a new service
entirely, put `{"tool":"example__*","action":"deny"}` first in the rules in
your copy at `config/policy.json`.

Older versions had a third action, `ask`, which held a call until you
approved it. That's gone. A policy that still says `ask` still loads, reads
it as `deny` so nothing gets wider access, and the host logs a warning
naming the file. Change each `ask` to `allow` or `deny`.

## One search across your services

Agents get two more tools from the host: `connectors__search` looks in every
service the session can use at once, and `connectors__open` reads one result.
A search answers with a few short results from each service (title, who,
when and a snippet), each ending in a ref such as `[gmail:18c2f]`. The agent
passes that ref to open, which returns the item as plain text, a piece at a
time, or just the places that match some words.

These services take part: the built-in Gmail and Google Calendar, Notion,
Slack (public channels), a messages service that lists `search_messages` and
`read_chat` tools, and any service that follows the contract below. The host
picks by what a connected service is and which tools it lists, so a second
account of the same kind joins by itself. Other services are left out and
keep their own tools.

A search never reaches further than the session could. Each call it makes is
checked against your policy and written to the call history, like any call
from that agent. A call your policy denies is skipped, and the answer says
that service wasn't searched. A service
that takes more than 12 seconds or fails is named in one line and the rest
still answer. The whole search counts as one of the agent's calls. `since`
and `until` are read in the host's time zone, and times in results are
shown in it.

Each service is asked in the way it answers best. Mail and calendars match
words, not meaning, so the question is turned into a few keywords and tried
in several combinations. A calendar is asked from 90 days back to 60 days
ahead unless dates are given. The same invite in two accounts shows once.

A thing worded differently from the keywords is missed by a service that
matches words, so the answer ends by telling the agent to search again
with other words if what it wanted isn't there.

### Notion data sources of your own

A Notion workspace search can bury one kind of page (recorded calls, say)
under everything else. To have a data source searched for itself, under its
own heading, create `config/search.json`:

```json
{"notionDataSources":[{"service":"notion","url":"collection://PASTE_ID_HERE","label":"Recorded calls"}]}
```

`service` is the Notion service's ID, `url` is the data source's
`collection://` address (Notion's fetch tool shows it for a database) and
`label` is the heading. The file is optional and nothing ships in it. If it
can't be read, the host starts without it and every search says so until it
is fixed.

### Let a service of your own join

A service joins the search with no change to the host when it lists these
two tools:

- `context_search` takes `{query, keywords, since?, until?, limit?}`: the
  question, a list of keywords, dates as `YYYY-MM-DD` and how many results
  are wanted. It answers with JSON text, best first, where `who` and `when`
  (ISO 8601) are optional:
  `{"results":[{"id":"…","title":"…","who":"…","when":"2026-03-31T09:00:00Z","snippet":"…"}]}`
- `context_open` takes `{id, find?, offset?, maxChars?}` with an `id` from a
  result and answers with plain text. The host cuts it to `maxChars`.

The host keeps the service's own order, so a service that matches on
meaning isn't re-ranked by keywords.

## Share from an always-on runner

Use a machine you trust to host your sign-ins. The local setup above works
without any additional software. For access from another machine, this
version supports an existing private Tailscale network. Keep the host online.

1. On the host, point Tailscale Serve at `http://127.0.0.1:8796`. Use an
   unused HTTPS port and keep the service private. In `config/settings.json`
   set `mode` to `tailscale`, `port` to `8796`, `publicUrl` to the HTTPS
   origin of that service and `adminLogins` to an array containing your
   Tailscale login. Set this up before connecting the services.
2. On each client runner put `{"origin":"https://host.example.ts.net:8443"}`
   in `config/remote.json` with your host's actual origin, without a trailing
   slash. This selects the host instead of starting a local one. After the
   runner starts, copy the public value from `config/runner.pub`.
3. On the host put a list in `config/runners.json` with one entry per
   approved runner, as below. List the exact service IDs it may use.
   Removing that entry revokes access on the next request.

```json
[{"name":"Laptop","publicKey":"PASTE_PUBLIC_VALUE_HERE","services":["gmail","gcal"]}]
```

For the admin and sign-in pages the host checks which process forwarded
the request. On a Mac it expects the Tailscale network extension or the
system tailscaled daemon. Linux hosts need systemd's `tailscaled.service`
with cgroup v2 and an `ss` version that shows the service name. Windows hosts need the Tailscale service.
If the host can't identify Serve, those pages return 403. The runner can
still make signed service calls.

Open a new thread on the client and ask which connectors are available.
The host checks each session grant for up to 12 hours. Start a new session
to renew it. Settings lists the services this runner can use. **Connect**
opens a sign-in page on the host. With older hosts you may see only the address.

An `"approvals"` field left in a `runners.json` entry from an older version
does nothing and can be removed.

Local duplicate detection currently covers Gmail's List labels on Codex.
Different accounts, uncertain matches, other providers and remotely
shared tools stay as they are.

## Upgrade an existing PlugBear host

This optional setup keeps the same private address, service folder, clients
and call history. The host must have its own settings, upstreams, agents and
policy JSON files in `config/`, use HTTP or built-in Google services, and
have the same action rules for all clients. A rule scoped to particular
agent IDs needs a separate review before switching. Threadbear sessions
have their own IDs. Keep the old service available for rollback.

1. Set Threadbear's provider limits as above. Check those limits against
   each existing client's access. Keep the old host's settings and port.
2. Stop the standalone service and its automatic startup. In Threadbear's
   private `choices.json`, set `existingHost` to the absolute path of the
   existing data folder and `services` to every enabled service ID. For example,
   `{"existingHost":"/path/to/host","services":["mail","calendar"]}`.
   The runner uses the folder in place. It never searches for a profile.
   Manage that list in the host configuration to keep independent clients
   working. Update both lists together.
3. From an owner terminal, run `tb rpc connectors.configure '{"action":"reload"}'`
   to apply the files without restarting the runner. Check the service list
   and a read-only call from each client. If needed, restore the previous
   Threadbear files, reload, then start the old service again. Never run two
   services on the same profile.
4. For other runners, follow the enrollment steps above. On machines with
   the old `connectors` registration for this host, set `"replaceGateway":true`
   in Threadbear's private `choices.json` and reload. Start a fresh thread.
   This hides the old tools in Claude and disables the matching Codex server
   just for the session. Grok keeps its configured server while that
   registration exists. Standalone clients keep
   their settings. Check background jobs before retiring any registration.
