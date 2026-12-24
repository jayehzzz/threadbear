// The # menu shares arrow navigation and selection between tasks, pull requests
// and threads.
// Return or Tab puts the highlighted one in; Esc then Return sends a plain #27.
use crate::composer::Composer;
use crate::style::{self, size};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// Shadows gpui's px, so sizes here follow the app's zoom (style.rs).
use crate::style::px;
#[cfg(feature = "automation")]
use serde_json::{json, Value};
use threadbear_core::inbox::folder_name;
use threadbear_core::inline_chips::draft_pieces;
use threadbear_core::project_tasks::Status;
use threadbear_core::pull_requests::PrState;
use threadbear_core::slash::PaletteKey;
use threadbear_core::thread_mentions::{self as mentions, Typed};

#[derive(Clone)]
struct Choice {
    id: String,
    title: String,
    place: String,
    link: String,
    kind: ChoiceKind,
}

#[derive(Clone, Copy)]
enum ChoiceKind {
    Thread,
    Task(Status),
    /// Its state once the runner has said.
    Pr(Option<PrState>),
}

fn pr_choice(known: &mentions::KnownPr) -> Choice {
    let (pr, url) = (&known.pr, known.pr.url());
    let title = known.title.as_deref().unwrap_or_default();
    let repo = format!("{}/{}", pr.owner, pr.repo);
    Choice {
        title: format!("#{}  {title}", pr.number).trim_end().to_owned(),
        place: match known.state {
            Some(state) => format!("{repo} · {}", state.words()),
            None => repo,
        },
        link: threadbear_core::inline_chips::pr_reference(&url, title) + " ",
        kind: ChoiceKind::Pr(known.state),
        id: known.id(),
    }
}

impl mentions::PickerItem for Choice {
    fn picker_id(&self) -> &str {
        &self.id
    }
}

impl Composer {
    /// The "#word" before the cursor and the references it matches, while the
    /// picker is open: not with a selection, not once Esc closed it at this
    /// text, and not with nothing to list.
    fn thread_picker_open(&self, cx: &App) -> Option<(Typed, Vec<Choice>)> {
        let state = self.input.read(cx);
        if !state.selected_range().is_empty() {
            return None;
        }
        let text = state.value();
        if self.thread_picker.closed_at.as_deref() == Some(text.as_ref()) {
            return None;
        }
        let typed = mentions::typed(&text, state.cursor())?;
        let app = self.app.upgrade()?;
        let app = app.read(cx);
        let current = self.thread_id.as_deref();
        let prs = |query: &str| {
            let known = app.known_prs(current, &self.linked_prs, cx);
            mentions::pr_matches(known, query, self.thread_picker.pick())
                .iter()
                .map(pr_choice)
                .collect::<Vec<_>>()
        };
        match mentions::wanted(&text, &typed) {
            mentions::Wanted::Anything => {}
            mentions::Wanted::Nothing => return None,
            mentions::Wanted::PullRequests => {
                let found = prs(&typed.query);
                return (!found.is_empty()).then_some((typed, found));
            }
        }
        // A bare # is for threads.
        let prs = if typed.query.is_empty() {
            Vec::new()
        } else {
            prs(&typed.query)
        };
        // Where the pull requests go: after a task with that very number, or
        // for words after the first tasks and thread.
        let mut prs_at = usize::from(!mentions::is_number(&typed.query));
        let all = app.threads.values().cloned().collect::<Vec<_>>();
        let mut found = mentions::matches(&all, &typed.query, current)
            .iter()
            .map(|thread| {
                let folder = folder_name(&thread.cwd);
                Choice {
                    id: thread.id.clone(),
                    title: mentions::shown_title(thread),
                    place: if thread.archived_at.is_some() {
                        format!("{folder}, archived")
                    } else {
                        folder
                    },
                    link: mentions::reference(thread),
                    kind: ChoiceKind::Thread,
                }
            })
            .collect::<Vec<_>>();
        if app.task_workspace_on() {
            let query = typed.query.to_lowercase();
            let projects = current
                .and_then(|id| app.threads.get(id))
                .and_then(|t| t.projects.as_deref())
                .unwrap_or_default();
            let mut tasks = app
                .tasks
                .by_project
                .values()
                .flatten()
                .filter_map(|task| {
                    let linked = current.is_some_and(|id| task.thread_ids.iter().any(|t| t == id));
                    let local = projects.iter().any(|p| task.memberships().contains(&p.id));
                    let rank =
                        mentions::task_rank(&query, task.number, &task.title, linked, local)?;
                    let closed = task.state.closed();
                    if query.is_empty() && closed {
                        return None;
                    }
                    Some((
                        (rank, closed, std::cmp::Reverse(&task.updated_at), &task.id),
                        task,
                    ))
                })
                .collect::<Vec<_>>();
            tasks.sort_unstable_by_key(|(rank, _)| *rank);
            // Keep recent threads first for a bare #. Otherwise show two
            // matching tasks, then a thread. Never split exact number matches.
            let exact = tasks
                .iter()
                .take_while(|(_, t)| t.number.to_string() == query)
                .count();
            let count = if query.is_empty() { 0 } else { 2.max(exact) };
            prs_at += if mentions::is_number(&query) {
                exact
            } else {
                count.min(tasks.len())
            };
            for (i, (_, task)) in tasks.into_iter().take(mentions::MAX_ROWS).enumerate() {
                let status = app.task_standing(task).status;
                let index = if i < count { i } else { i + (i - count) + 1 };
                found.insert(
                    index.min(found.len()),
                    Choice {
                        id: task.id.clone(),
                        title: format!("#{}  {}", task.number, task.title),
                        place: format!("{} · {}", app.task_projects_label(task), status.heading()),
                        link: format!(
                            "{} ",
                            threadbear_core::inline_chips::task_reference(
                                &task.id,
                                task.number.into(),
                                &task.title
                            )
                        ),
                        kind: ChoiceKind::Task(status),
                    },
                );
            }
        }
        let at = prs_at.min(found.len());
        found.splice(at..at, prs);
        found.truncate(mentions::MAX_ROWS);
        (!found.is_empty()).then_some((typed, found))
    }

    /// Esc closed the picker at that text only: any change reopens it. And
    /// the arrows' pick goes once the picker closes.
    pub(crate) fn thread_picker_text_changed(&mut self, cx: &mut Context<Self>) {
        let text = self.input.read(cx).value();
        if self
            .thread_picker
            .closed_at
            .as_deref()
            .is_some_and(|c| c != text.as_ref())
        {
            self.thread_picker.closed_at = None;
        }
        // Another letter starts from the best match again.
        self.thread_picker.shown = None;
        if self.thread_picker_open(cx).is_none() {
            self.thread_picker.selected = None;
        }
        self.ask_pr_titles(cx);
    }

    fn typing_reference(&self, cx: &App) -> bool {
        let input = self.input.read(cx);
        mentions::typed(&input.value(), input.cursor()).is_some()
    }

    /// The thread's PR links say only "owner/repo#12", so a new # asks for
    /// their titles and states as Highlights does, and draws again as they
    /// come. Once for each # and as the thread links more, not each letter: a
    /// PR GitHub won't give would be asked for again every time.
    fn ask_pr_titles(&mut self, cx: &mut Context<Self>) {
        let typing = self.typing_reference(cx);
        let Some(app) = self.app.upgrade().filter(|_| typing) else {
            self.pr_titles_sub = None;
            return;
        };
        let side = app.read(cx).side.clone();
        let started = self.pr_titles_sub.is_none();
        if started {
            self.pr_titles_sub = Some(cx.observe(&side, |this, _, cx| {
                // A send empties the box without a change to hear of.
                if this.typing_reference(cx) {
                    cx.notify();
                } else {
                    this.pr_titles_sub = None;
                }
            }));
        }
        // From the messages on show too: another machine's thread has no
        // Highlights, and this one's come a second after a reply.
        let pane = self.pane.upgrade();
        let at = pane.as_ref().map(|p| {
            let feed = &p.read(cx).feed;
            (feed.accepted_seq(), feed.model().rows().len())
        });
        if !started && at == self.linked_prs_at {
            return;
        }
        self.linked_prs_at = at;
        let linked = pane.map(|p| p.read(cx).linked_prs()).unwrap_or_default();
        if !started && linked == self.linked_prs {
            return;
        }
        self.linked_prs = linked;
        let (thread, linked) = (self.thread_id.clone(), self.linked_prs.clone());
        // Later: a draft put in the box from inside the pane's own update
        // would find it already borrowed.
        cx.defer(move |cx| {
            side.update(cx, |side, cx| {
                side.ask_thread_prs(thread.as_deref(), &linked, cx)
            })
        });
    }

    /// Arrows, Tab, Return and Esc while the picker is open. False lets the
    /// box have the key as usual.
    pub(crate) fn thread_picker_key(
        &mut self,
        key: PaletteKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((_, found)) = self.thread_picker_open(cx) else {
            return false;
        };
        let text = self.input.read(cx).value().to_string();
        if let Some(thread) = mentions::handle_key(key, &found, &mut self.thread_picker, &text) {
            self.pick_reference(&thread, window, cx);
        }
        // Keep the pick in sight as the arrows move it.
        if matches!(key, PaletteKey::Up | PaletteKey::Down) {
            if let Some(index) = found
                .iter()
                .position(|t| self.thread_picker.selected.as_deref() == Some(t.id.as_str()))
            {
                self.thread_scroll.scroll_to_item(index);
            }
        }
        cx.notify();
        true
    }

    /// Puts the chosen chip where the #word was, with a space after it to
    /// carry on typing.
    fn pick_reference(&mut self, thread: &Choice, window: &mut Window, cx: &mut Context<Self>) {
        let Some((typed, _)) = self.thread_picker_open(cx) else {
            return;
        };
        self.thread_picker = Default::default();
        let cursor = self.input.read(cx).cursor();
        self.input
            .update(cx, |s, cx| s.set_selected_range(typed.start..cursor, cx));
        self.insert_pieces(draft_pieces(&thread.link, 0), &[], window, cx);
    }

    /// The picker's layer over the box, or None while it's closed.
    pub(crate) fn render_thread_picker(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let (_, found) = self.thread_picker_open(cx)?;
        let picked = mentions::picked(&found, &self.thread_picker).map(|t| t.id.clone());
        self.thread_picker.shown.clone_from(&picked);
        // In points, as the slash palette works them out (slash_palette.rs).
        let zoom = style::zoom_scale();
        let window_height = f64::from(window.viewport_size().height / zoom);
        let height = mentions::height(found.len(), window_height);
        // No taller than the room over the box (the new-thread page): the
        // text sits lower, so that's never more than it has.
        let room = f64::from(self.box_top.get() / zoom) - 16.;
        let height = height.min(room.max(0.));
        let mut rows = v_flex().w_full();
        for thread in &found {
            let on = picked.as_deref() == Some(thread.id.as_str());
            rows = rows.child(self.render_thread_picker_row(thread, on, cx));
        }
        let panel = div()
            .id("thread-picker")
            .size_full()
            .rounded(px(crate::slash_resize::RADIUS))
            .overflow_hidden()
            .bg(cx.theme().background)
            .border_1()
            .border_color(style::hairline(cx))
            .shadow_lg()
            // Keep clicks out of the transcript under it.
            .occlude()
            .child(
                div()
                    .id("thread-picker-list")
                    .size_full()
                    .py(px(6.))
                    .overflow_y_scroll()
                    .track_scroll(&self.thread_scroll)
                    .child(rows),
            );
        // On the text's top edge, out to the box's sides, and as far over
        // the text as it was over the box, so with nothing over the text it
        // sits where it did, 8 over the box, and with a card or chips there
        // it covers them, next to the # (Mike, 24 Nov).
        let inset = style::COMPOSER_PADDING;
        Some(
            deferred(
                div()
                    .absolute()
                    .left(px(-inset))
                    .right(px(-inset))
                    .bottom_full()
                    .mb(px(inset + 8.))
                    .h(px(height as f32))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(panel),
            )
            .with_priority(2)
            .into_any_element(),
        )
    }

    fn render_thread_picker_row(
        &mut self,
        thread: &Choice,
        on: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let title = thread.title.clone();
        let place = thread.place.clone();
        let (fg, accent, hover) = (
            cx.theme().foreground,
            style::accent(cx).opacity(0.75),
            style::primary_opacity(cx, 0.05),
        );
        let text = if on { style::on_accent_text(cx) } else { fg };
        let tip: SharedString = match thread.kind {
            ChoiceKind::Task(_) => format!("Insert task {title} (Return)"),
            ChoiceKind::Pr(_) => format!("Insert pull request {title} (Return)"),
            ChoiceKind::Thread => format!("Put a link to \"{title}\" in the message (Return)"),
        }
        .into();
        let picked = thread.clone();
        h_flex()
            .id(SharedString::from(format!(
                "thread-picker-row-{}",
                thread.id
            )))
            .test_support()
            .role(Role::ListItem)
            .aria_label(tip.clone())
            .w_full()
            .h(px(mentions::ROW_HEIGHT as f32))
            .gap(px(10.))
            .px(px(14.))
            .cursor_pointer()
            .text_color(text)
            .when(on, |s| s.bg(accent))
            .when(!on, |s| s.hover(move |s| s.bg(hover)))
            .tip(tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.pick_reference(&picked, window, cx);
            }))
            .child(match thread.kind {
                ChoiceKind::Task(status) => crate::project_tasks::status_icon(status, cx),
                ChoiceKind::Pr(state) => crate::icons::symbol("arrow.triangle.pull")
                    .flex_none()
                    .size(px(14.))
                    .text_color(match state {
                        Some(state) if !on => crate::pr_view::state_colour(state, cx),
                        _ => text,
                    })
                    .into_any_element(),
                ChoiceKind::Thread => div()
                    .flex_none()
                    .opacity(0.6)
                    .child(
                        crate::icons::symbol("bubble.left")
                            .size(px(14.))
                            .text_color(text),
                    )
                    .into_any_element(),
            })
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(2.))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(size::LABEL + 1.))
                            .child(title),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(px(size::LABEL - 1.))
                            .opacity(0.7)
                            .child(place),
                    ),
            )
    }

    /// `dump`'s # picker, while it's open.
    #[cfg(feature = "automation")]
    pub(crate) fn thread_picker_dump(&self, cx: &App) -> Value {
        let Some((typed, found)) = self.thread_picker_open(cx) else {
            return Value::Null;
        };
        let picked = mentions::picked(&found, &self.thread_picker).map(|t| t.id.clone());
        json!({
            "query": typed.query,
            "threads": found.iter().map(|t| json!({
                "id": t.id,
                "title": t.title,
                "folder": t.place,
            })).collect::<Vec<_>>(),
            "picked": picked,
        })
    }
}
