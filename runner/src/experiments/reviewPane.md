---
id: reviewPane
name: Reviews beside the thread
title: Reviews beside the thread: an agent's design options open in the pane on the right, one at a time, and the message box knows which one you're looking at
added: 2026-12-04
on: false
reminder: 7d22c1b3
---

## What it does

When an agent shows you design options, the card's button and its small pictures open them in the pane beside the thread, not in the comparison window. The pane goes wide enough for a page, shrinking the threads list on the left as well as the thread when space is tight, and closes itself when you send a review reply or your next message, putting the panes back to their previous widths (closing the tab by hand does the same). You see one option at a time: its pictures, pages, clips and sounds one under the other, to scroll through, with the agent's notes under each. A page is live, so its buttons and tabs work; a clip plays where it is with the usual controls, and a sound has a play bar. Once you've clicked in the pane, Space plays or pauses the clip or sound you're on. A note that points at part of a picture has a small ring in a colour, and the same colour circles that part of the picture. The pen on the pane's bar hides those marks, and then one shows only while you point at its note. Along the bottom, in line with the message box, is a small picture of every option, with a star and Recommended on the one the agent would pick: click one to see it, and tick the ones you want. Ticks show as chips over the message box and sending it sends them as your answer, with what you typed as the reply; ticks alone can be sent, and the ✕ on a chip takes one back. Another chip there names the option (and the picture, and how far into a clip) you're looking at: your next message tells the agent, so "make this bigger" means the one on show. Its ✕ sends the message without that. The bar's other button opens the comparison window, for seeing them side by side or circling a part. On a Mac, for threads on this Mac; elsewhere the card opens the window as before.

## Lives in

Nothing in the runner but this file: the app uses the review calls that were there (`reviews.save` for a tick, `reviews.respond` for the answer). `desktop/gpui/src/review_window/pane.rs` is the pane, its strip, its bar and the message box's chips; `open_review_where` in `review_window.rs` chooses it over the window. Its page is `web/src/review-pane-host.tsx` and `review-pane.css`, built by `npm run pane:build` (`web/vite.pane.config.ts`, `web/pane-host.html`) into `desktop/gpui/assets/review-pane.html`, and shown by the board's web view: `Document::Pane`, `open_pane`, `sync_pane`, `pane_key` and `CanvasEvent::At` in `review_window/html_canvas.rs`, and `plainScroll` with `tb_canvas_set_plain_scroll` in `desktop/gpui/native/canvas_webkit.m`. Its hooks: `sweep_review_panes` in `web_panels.rs`, the `review_panel_*` lines in `shell.rs` and `thread_panels.rs`, `review_pane_event`, `set_review_pane_on` and the dump's `reviewPane` in `app.rs`, and `send_review_pane_answer`, `review_pane_at` and `render_review_pane_chips` in `composer.rs`. The mock runner's `TB_MOCK_REVIEW_PANE` and `features/review-pane.feature` try it.

## Taking it out

Delete this file, `pane.rs` and its lines in `review_window.rs` (`open_review_where` goes back to `open_review_window`), the hooks listed above, the page's source, its two build files, `pane:build` in package.json and `review-pane.html`, the `Pane` document with `plainScroll` in the web view, the mock's `TB_MOCK_REVIEW_PANE`, and `features/review-pane.feature` with its steps and its row in `docs/gpui-port/features.md`. `web/single-file.ts` stays: the board's build uses it too.
