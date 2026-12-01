---
id: agentPlugins
name: Agent plugins
title: Load portable agent-plugins.org v1.0.0 folders (skills and MCP servers) in Settings > Plugins
added: 2026-12-01
on: false
reminder: c4166ccc
---

## What it does

Adds a Plugins section to Settings (`⌘,`) where you can load local plugin folders that follow the open [agent-plugins.org](https://agent-plugins.org/) v1.0.0 standard (`plugin.json`, `skills/<name>/SKILL.md` and `mcp.json`). Threadbear validates each manifest and MCP server against the v1.0.0 schema, expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` safely, and bridges enabled plugins across Claude Code, Codex and OpenCode threads: skills are symlinked into each harness's shared skills folder (recorded in `agent-plugins-links.json` so your own skills are never overwritten or removed) and MCP servers are passed into new sessions. Plugins that declare MCP servers stay off until you explicitly trust them in Settings, and editing `mcp.json` or a bundled script invalidates trust until you approve it again. Read-only project coordinators never receive plugin MCP servers, and agent threads cannot add, trust, enable or remove plugins over RPC. Turn it off to unlink every plugin-managed skill and stop injecting plugin MCP servers.

## Lives in

`runner/src/agent-plugins.ts` (v1.0.0 validator, trust digest, managed skill symlinks, MCP bridge and `plugins.*` RPC methods), `runner/src/agent-plugin-stdio.mjs` (cross-platform stdio working-directory launcher for harnesses without a native `cwd` field), `runner/test/unit/agent-plugins.test.ts`, `plugins.list` in `runner/src/rpc-gate.ts`, `plugins.updated` in `runner/src/runner.ts`, adapter MCP wiring in `runner/src/adapters/{claude,codex,acp}/adapter.ts` and `runner/src/main.ts`, `desktop/core/src/agent_plugins.rs` (model and decoder), `desktop/gpui/src/settings_window/plugins.rs` (Settings > Plugins tab, shown only while the experiment is on), `docs/protocol/tools.md` ("Agent plugins") and `runner/src/experiments/agentPlugins.md`.

## Taking it out

Delete `runner/src/agent-plugins.ts`, `runner/src/agent-plugin-stdio.mjs`, `runner/test/unit/agent-plugins.test.ts`, `desktop/core/src/agent_plugins.rs`, `desktop/gpui/src/settings_window/plugins.rs` and this file, remove `agentPlugins` wiring from `runner/src/main.ts`, `runner/src/runner.ts`, `runner/src/rpc-gate.ts` and the adapter `mcpServers` signatures, remove `Tab::Plugins` and `agent_plugins` from `desktop/gpui/src/` and `desktop/core/src/lib.rs`, remove the protocol and docs paragraphs in `docs/protocol/tools.md`, `docs/guide.md` and `docs/on-your-mac.md`, and run `npm run experiment-docs`. Any managed skill symlinks listed in `agent-plugins-links.json` can be deleted safely; plugin folders on disk are left alone.
