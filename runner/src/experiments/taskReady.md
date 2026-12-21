---
id: taskReady
name: Ready tasks
title: Suggest a saved task when a message confirms its condition
added: 2026-12-15
on: false
reminder: cddfc51f
---

## What it does

With Tasks on, save a task like “Check the watcher after the server moves”. When a new message from you or a report from a thread confirms the move, look for a blue dot on Tasks. Open Tasks to see why the task is ready. Your own message also shows the suggestion in that conversation. You can open the linked thread, prepare a draft, mark the task done or dismiss the suggestion. This desktop experiment uses words in Threadbear. It cannot sense your location.

## Lives in

The librarian checks conditional titles using task-ready.ts. The local project task store keeps the suggestions. The desktop shows them in task_ready.rs. The runner log notes each check (`task ready check`) and each answer (`task ready verdict`) by task id and count only, so the check-in can count them.

## Taking it out

Turn the switch off, remove the librarian check and the desktop hints, then regenerate the experiment docs. The tasks keep their usual lists and history.
