// One selected schedule. History is fetched only for this row, never part of
// the list broadcast to every client. A late reply can't replace a newer log.
use crate::app::Threadbear;
use crate::schedule_editor::ScheduleEditor;
use crate::shell::SidebarMode;
use crate::sidebar::{palette, tipped, Palette};
use crate::style::px;
use crate::{call, icons};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::component::{h_flex, v_flex, Disableable as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::chrono::{DateTime, Local};
use threadbear_core::highlights::{LastRun, Schedule};
use threadbear_core::schedules as rules;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Filter {
    All,
    Sent,
    Skipped,
    Failed,
}

impl Filter {
    fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Sent => "Sent",
            Self::Skipped => "Skipped",
            Self::Failed => "Failed",
        }
    }
    fn matches(self, run: &LastRun) -> bool {
        self == Self::All || run.outcome.eq_ignore_ascii_case(self.label())
    }
}

enum History {
    Loading,
    Loaded(Vec<LastRun>),
    Unavailable,
}

enum Tab {
    // Keep unsaved settings while inspecting the log for this schedule.
    Log(Option<Entity<ScheduleEditor>>),
    Settings(Entity<ScheduleEditor>),
}

pub(crate) struct ScheduleDetail {
    pub(crate) id: String,
    created_at: Option<String>,
    latest: Option<LastRun>,
    history: History,
    filter: Filter,
    expanded: Option<LastRun>,
    tab: Tab,
    scroll: ScrollHandle,
}

impl ScheduleDetail {
    fn rows(&self) -> impl Iterator<Item = &LastRun> {
        let rows = match &self.history {
            History::Loaded(runs) => runs.as_slice(),
            _ => self.latest.as_slice(),
        };
        rows.iter().filter(|r| self.filter.matches(r))
    }
    fn switch_tab(&mut self, tab: Tab) {
        self.tab = tab;
        self.scroll = ScrollHandle::new();
    }
}

impl Threadbear {
    pub(crate) fn show_schedule_log(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(sc) = self.schedule(id) else { return };
        let detail = ScheduleDetail {
            id: id.to_owned(),
            created_at: sc.created_at.clone(),
            latest: sc.last_run.clone(),
            history: History::Loading,
            filter: Filter::All,
            expanded: None,
            tab: Tab::Log(None),
            scroll: ScrollHandle::new(),
        };
        self.set_mode(SidebarMode::Scheduled, cx);
        self.scheduled.detail = Some(detail);
        self.load_schedule_history(id.to_owned(), cx);
        cx.notify();
    }

    pub(crate) fn refresh_schedule_detail(&mut self, cx: &mut Context<Self>) {
        let Some(d) = &self.scheduled.detail else {
            return;
        };
        let Some(sc) = self
            .schedule(&d.id)
            .filter(|s| s.created_at == d.created_at)
        else {
            self.scheduled.detail = None;
            return;
        };
        if d.latest != sc.last_run || matches!(d.history, History::Unavailable) {
            let latest = sc.last_run.clone();
            if let Some(d) = &mut self.scheduled.detail {
                d.latest = latest;
                let id = d.id.clone();
                self.load_schedule_history(id, cx);
            }
        }
    }

    fn load_schedule_history(&mut self, id: String, cx: &mut Context<Self>) {
        self.scheduled.history_request += 1;
        let request = self.scheduled.history_request;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, "schedules.history", json!({"scheduleId":id})).await;
            let runs = result
                .ok()
                .and_then(|mut r| serde_json::from_value::<Vec<LastRun>>(r["runs"].take()).ok());
            this.update(cx, |this, cx| {
                if request != this.scheduled.history_request {
                    return;
                }
                if let Some(d) = &mut this.scheduled.detail {
                    d.history = runs.map_or(History::Unavailable, History::Loaded);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn finish_inline_edit(&mut self, editor: EntityId) {
        let Some(d) = &mut self.scheduled.detail else {
            return;
        };
        if matches!(&d.tab, Tab::Settings(e) | Tab::Log(Some(e)) if e.entity_id() == editor) {
            d.switch_tab(Tab::Log(None));
        }
    }

    pub(crate) fn render_schedule_detail(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let d = self.scheduled.detail.as_ref()?;
        let sc = self.schedule(&d.id)?;
        let p = palette(cx);
        let status = if sc.run_requested_at.is_some() {
            "Run requested".to_string()
        } else if let Some(state) = rules::row_state(sc) {
            state.to_owned()
        } else {
            format!("Next {}", rules::when(sc, &Local::now()))
        };
        let color = if sc.is_active() {
            crate::activity_panels::system_green(cx)
        } else {
            p.faint
        };
        let log = matches!(d.tab, Tab::Log(_));
        let tabs = h_flex()
            .gap(px(24.))
            .border_b_1()
            .border_color(p.hairline)
            .child(self.schedule_tab(true, log, &p, cx))
            .child(self.schedule_tab(false, !log, &p, cx));
        let body = match &d.tab {
            Tab::Log(_) => self.render_run_log(d, &p, cx),
            Tab::Settings(editor) => div()
                .max_w(px(650.))
                .pt(px(18.))
                .child(editor.clone())
                .into_any_element(),
        };
        let content = v_flex()
            .w_full()
            .max_w(px(900.))
            .px(px(30.))
            .py(px(28.))
            .child(
                div()
                    .text_size(px(24.))
                    .line_height(px(30.))
                    .font_semibold()
                    .child(rules::title(sc).to_owned()),
            )
            .child(
                h_flex()
                    .mt(px(7.))
                    .gap(px(8.))
                    .text_color(p.secondary)
                    .text_size(px(14.))
                    .child(dot(color))
                    .child(format!("{status} · {}", sc.when_text)),
            )
            .child(self.schedule_detail_actions(sc, cx))
            .child(tabs)
            .child(body);
        Some(
            div()
                .id("schedule-detail")
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&d.scroll)
                .child(content)
                .into_any_element(),
        )
    }

    fn schedule_detail_actions(&self, sc: &Schedule, cx: &mut Context<Self>) -> AnyElement {
        let id = sc.id.clone();
        let pause_id = id.clone();
        let pause = !sc.paused;
        let running = self.scheduled.busy.contains(&format!("run:{id}"));
        let pausing = self.scheduled.busy.contains(&format!("pause:{id}"));
        let requested = sc.run_requested_at.is_some();
        let action = if pause { "Pause" } else { "Resume" };
        h_flex()
            .my(px(16.))
            .gap(px(8.))
            .child(
                Button::new("schedule-run-now")
                    .small()
                    .outline()
                    .icon(icons::symbol("play"))
                    .label("Run now")
                    .tooltip("Send the message now and skip the check")
                    .loading(running)
                    .disabled(running || requested)
                    .on_click(cx.listener(move |this, _, _, cx| this.run_schedule(id.clone(), cx))),
            )
            .when(!sc.is_finished(), |s| {
                s.child(
                    Button::new("schedule-pause")
                        .small()
                        .outline()
                        .label(action)
                        .tooltip(format!("{action} this schedule"))
                        .disabled(pausing)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.set_schedule_paused(pause_id.clone(), pause, cx)
                        })),
                )
            })
            .into_any_element()
    }

    fn schedule_tab(
        &self,
        log: bool,
        selected: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = if log { "Run log" } else { "Settings" };
        let tip = if log {
            "Show the run log"
        } else {
            "Edit schedule settings"
        };
        let hover = p.hover;
        tipped!(div(), label, tip)
            .cursor_pointer()
            .py(px(9.))
            .px(px(3.))
            .text_size(px(14.))
            .font_medium()
            .text_color(if selected { p.fg } else { p.secondary })
            .border_b_2()
            .border_color(if selected { p.accent } else { p.hairline })
            .hover(move |s| s.bg(hover))
            .child(label)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                if selected {
                    return;
                }
                let Some(d) = &this.scheduled.detail else {
                    return;
                };
                let tab = match &d.tab {
                    Tab::Settings(editor) => Tab::Log(Some(editor.clone())),
                    Tab::Log(Some(editor)) => Tab::Settings(editor.clone()),
                    Tab::Log(None) => {
                        let Some(editor) = this.inline_schedule_editor(&d.id, window, cx) else {
                            return;
                        };
                        Tab::Settings(editor)
                    }
                };
                if let Some(d) = &mut this.scheduled.detail {
                    d.switch_tab(tab);
                }
                cx.notify();
            }))
            .into_any_element()
    }

    fn render_run_log(
        &self,
        d: &ScheduleDetail,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let note = match d.history {
            History::Loading => "Loading recent runs…",
            History::Unavailable => "History unavailable. Showing the last known result.",
            History::Loaded(_) => "Up to 100 recent runs · Local time",
        };
        let mut list = v_flex().child(
            h_flex()
                .justify_between()
                .my(px(14.))
                .text_size(px(13.))
                .text_color(p.secondary)
                .gap(px(12.))
                .child(v_flex().flex_1().min_w_0().gap(px(4.)).child(note).when(
                    matches!(d.history, History::Loaded(_)),
                    |s| {
                        s.child("Runs on other machines may be missing if this runner was offline.")
                    },
                ))
                .child(self.schedule_filter(d.filter, cx)),
        );
        if d.rows().next().is_none() && matches!(d.history, History::Loaded(_)) {
            list = list.child(div().py(px(20.)).text_color(p.secondary).child(
                if d.filter == Filter::All {
                    "No runs yet."
                } else {
                    "No recent runs match this filter."
                },
            ));
        }
        for (i, run) in d.rows().enumerate() {
            list = list.child(self.render_attempt(i, run, d.expanded.as_ref() == Some(run), p, cx));
        }
        list.into_any_element()
    }

    fn schedule_filter(&self, filter: Filter, cx: &mut Context<Self>) -> AnyElement {
        let app = cx.entity().downgrade();
        let button = Button::new("schedule-filter")
            .label(filter.label())
            .small()
            .outline()
            .dropdown_caret(true)
            .tooltip("Filter runs by outcome");
        crate::popup_host::dropdown_button(
            "schedule-run-filter",
            button,
            px(140.),
            move |mut menu, _, _, _| {
                for choice in [Filter::All, Filter::Sent, Filter::Skipped, Filter::Failed] {
                    let app = app.clone();
                    menu = menu.item(
                        PopupMenuItem::new(choice.label())
                            .checked(choice == filter)
                            .on_click(move |_, _, cx| {
                                app.update(cx, |this, cx| {
                                    if let Some(d) = &mut this.scheduled.detail {
                                        d.filter = choice;
                                        d.expanded = None;
                                        d.scroll = ScrollHandle::new();
                                        cx.notify();
                                    }
                                })
                                .ok();
                            }),
                    );
                }
                menu
            },
        )
    }

    fn render_attempt(
        &self,
        i: usize,
        run: &LastRun,
        expanded: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (label, color) = match run.outcome.as_str() {
            "sent" => ("Sent", p.progress),
            "failed" => ("Failed", p.failed),
            "skipped" => ("Skipped", p.faint),
            _ => ("Unknown", p.faint),
        };
        let at = run
            .at
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Local));
        let time = at.map_or_else(
            || "Unknown".to_owned(),
            |d| d.format("%e %b  %H:%M").to_string(),
        );
        let full = at.map_or_else(String::new, |d| {
            d.format("%e %b %Y at %H:%M:%S %Z").to_string()
        });
        let thread = run
            .thread_id
            .as_ref()
            .and_then(|id| self.threads.get(id).map(|t| (id.clone(), t.title.clone())));
        let reason = run
            .note
            .clone()
            .or_else(|| thread.as_ref().map(|(_, title)| title.clone()))
            .unwrap_or_else(|| {
                if run.outcome == "sent" {
                    "Message sent".into()
                } else {
                    "No further details".into()
                }
            });
        let link = if let Some((id, _)) = thread.filter(|_| run.outcome == "sent") {
            Button::new(("open-scheduled-thread", i))
                .small()
                .ghost()
                .label("Open thread ›")
                .tooltip("Open the thread this run sent to")
                .on_click(cx.listener(move |this, _, window, cx| this.open(id.clone(), window, cx)))
        } else {
            let attempt = run.clone();
            Button::new(("schedule-run-details", i))
                .small()
                .ghost()
                .label(if expanded { "Hide" } else { "Details" })
                .tooltip("Show or hide run details")
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(d) = &mut this.scheduled.detail {
                        d.expanded = (!expanded).then(|| attempt.clone());
                        cx.notify();
                    }
                }))
        };
        v_flex()
            .border_b_1()
            .border_color(p.hairline)
            .py(px(7.))
            .text_size(px(13.))
            .child(
                h_flex()
                    .gap(px(8.))
                    .child(
                        div()
                            .w(px(108.))
                            .flex_none()
                            .text_color(p.secondary)
                            .child(time),
                    )
                    .child(dot(color))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_color(if label == "Failed" { p.failed } else { p.fg })
                            .child(format!("{label} · {reason}")),
                    )
                    .child(link),
            )
            .when(expanded, |s| {
                s.child(
                    v_flex()
                        .pl(px(8.))
                        .py(px(8.))
                        .gap(px(4.))
                        .text_color(p.secondary)
                        .child(full)
                        .child(reason),
                )
            })
            .into_any_element()
    }

    #[cfg(feature = "automation")]
    pub(crate) fn schedule_detail_dump(&self) -> Option<serde_json::Value> {
        let d = self.scheduled.detail.as_ref()?;
        let sc = self.schedule(&d.id)?;
        Some(json!({
            "title": rules::title(sc),
            "tab": if matches!(d.tab, Tab::Log(_)) { "Run log" } else { "Settings" },
            "outcomes": d.rows().map(|r| &r.outcome).collect::<Vec<_>>()
        }))
    }
}

fn dot(color: Hsla) -> Div {
    div().size(px(8.)).flex_none().rounded_full().bg(color)
}

#[cfg(test)]
mod tests {
    use super::{Filter, LastRun};

    #[test]
    fn all_keeps_future_outcomes_and_filters_match_only_their_own() {
        let results = ["skipped", "sent", "failed", "skipped", "future"].map(|outcome| LastRun {
            outcome: outcome.into(),
            ..LastRun::default()
        });
        let count = |filter: Filter| results.iter().filter(|r| filter.matches(r)).count();
        assert_eq!(count(Filter::All), 5);
        assert_eq!(count(Filter::Sent), 1);
        assert_eq!(count(Filter::Skipped), 2);
        assert_eq!(count(Filter::Failed), 1);
    }
}
