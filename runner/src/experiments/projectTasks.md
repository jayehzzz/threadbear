---
id: projectTasks
name: Project tasks
title: Tasks and open questions for every project, kept by threads and the librarian
added: 2026-12-01
on: false
reminder: fa4c8d3a
---

## What it does

Every project gets its own list of tasks and open questions, like a small Linear: short titles, nested tasks, To do, Doing, Waiting, Done, an owner (you, an agent or someone by name) and the threads working on each. Highlights shows a project's open ones under its state, one line each, and the project page has the full list. Any thread can read and change them (list_tasks and update_tasks), and the librarian adds the open questions that come up while you work out where a project goes next, then ticks each off once you've settled it. They're kept in Convex, so your phone and the web see the same list; with sync off they stay on this Mac in tasks.json.

## Lives in

`runner/src/project-tasks-store.ts` (the store, its RPCs and following Convex), `tasksSource` in `runner/src/sync.ts`, the `list_tasks` and `update_tasks` tools in `runner/src/threadbear-mcp.ts`, the librarian's `questions` and `solved` in `runner/src/librarian.ts`, `runner/src/project-task-limits.ts`, `projectTasks` and `putProjectTasks` in `convex/sync.ts`, and the Tasks section in Highlights and on the project page in `desktop/`. The contract is docs/protocol/projects.md, "Tasks".

## Taking it out

Remove the store, its wiring in `main.ts`, the two tools, the librarian's questions, the desktop views and this file. Keep the Convex table and functions until no runner calls them, then drop them in a later backend version. tasks.json in the data dir can be deleted.

Each project coordinator's Tasks board is copied into its project's tasks once (`runner/src/coordinator-board-move.ts`), and coordinators keep the shared list with `list_tasks` and `update_tasks`; the board's own task actions point there. Turning the experiment off brings the board back as it was when moved.
