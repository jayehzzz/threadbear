---
id: plugins
name: Plugins
title: Plugins that add buttons and side panels, with a page of their own
added: 2026-12-22
on: false
reminder: d0c01449
---

## What it does

Plugins can add buttons above the message box, panels beside a thread and checks that run after an agent's turn, not only skills and tools for your agents. **Plugins** in the left bar has a page for them: the ones you've added and the ones a repo suggests, what each is for, how you use it and a picture of it in a thread. Turning one on asks once, listing everything it will be able to do. Opening a repo never runs one: nothing shows or runs until you turn it on, for the projects you pick. A plugin that only adds those is held to its list (the commands, git questions, thread details and sites it named), so a newer version goes in by itself and only one that wants more waits for you, with the version you had still running, and stops asking if you stay on that one. You can go back to an earlier version. One with skills or an MCP server can do anything you can, and still waits for you each time it changes. A check runs by itself only in a thread with Full access, and waits as a button in any other. Ask an agent for a button or a panel and it writes a plugin, which you then turn on. Patches carry on working beside them for now. Not on another computer's threads, the phone or the website yet, a panel that runs a command doesn't work on Windows yet, and panels filled by a script need the runner on Node 25 or newer.

## Lives in

`runner/src/plugin-*.ts` and `plugin-engine-child.mjs` (what a plugin adds, the engine its scripts run in, what they're given, a thread's buttons and panels, `tb plugin`), with what's installed and allowed in `runner/src/agent-plugins.ts` (`uiOn`), its panels joined to a thread's in `runner/src/runner/patches.ts`, and `pluginsLine` in `threadbear-mcp.ts`; the app's page in `desktop/core/src/plugins_page.rs` and `desktop/gpui/src/plugins_page.rs` (with its folder). The contract is `docs/protocol/plugins.md`, how to write one is `docs/writing-plugins.md`, and the plan is `docs/plugins-plan.md`. Uses `quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync`.

## Taking it out

Delete the `plugin-*.ts` files, `plugin-engine-child.mjs` and their tests, `pluginPanels` in `runner.ts`, `runner/patches.ts` and `main.ts`, everything under `uiOn` in `agent-plugins.ts` with the `plugins.addSuggested`, `plugins.setProjects`, `plugins.later` and `plugins.goBack` requests, `pluginsLine`, `tb plugin` in `cli.ts`, the page in `desktop/`, the three docs, and the two QuickJS packages. `ui` entries left in `agent-plugins.json` do nothing.
