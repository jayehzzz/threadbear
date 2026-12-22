// The same watch lives in its thread and under Scheduled. Keep only the
// selected thread id, so edits, wakes and a replacement watch all come
// straight from the current summary.
use super::*;
use crate::event_watch::{edit_watch, has_pending_edit, source_mark};
use crate::shell::SidebarMode;
use gpui_kit::component::StyledExt as _;
use threadbear_core::inbox::{parse_ms, EventSource, EventWatch};

fn watch_event(source: &EventSource, person: Option<&str>) -> String {
    match source.kind.as_str() {
        "chat" => person.map_or_else(
            || "A message arrives".to_owned(),
            |name| format!("{name} sends a message"),
        ),
        "slack" if source.direct_message => person.map_or_else(
            || "A message arrives".to_owned(),
            |name| format!("{name} sends a message"),
        ),
        "slack" | "email" => person.map_or_else(
            || "A reply arrives".to_owned(),
            |name| format!("{name} replies"),
        ),
        "github" => "The run finishes".to_owned(),
        "thread" => source
            .condition
            .clone()
            .unwrap_or_else(|| "The other thread reports back".to_owned()),
        _ => "An event arrives".to_owned(),
    }
}

/// Compact source line shared by Scheduled and Hibernating. A service
/// occurs just once here even when several conversations are watched.
pub(crate) fn render_watch_sources(watch: &EventWatch, p: &Palette, cx: &App) -> AnyElement {
    let mut seen = HashSet::new();
    let sources: Vec<_> = watch
        .sources
        .iter()
        .filter(|s| seen.insert(s.service()))
        .collect();
    let label = if sources.len() > 2 {
        format!("{} sources", sources.len())
    } else {
        String::new()
    };
    h_flex()
        .min_w_0()
        .overflow_hidden()
        .gap(px(5.))
        .items_center()
        .text_size(px(style::size::SIDEBAR_META + 1.))
        .line_height(px(15.))
        .text_color(p.secondary)
        .children(sources.iter().map(|source| {
            h_flex()
                .gap(px(3.))
                .items_center()
                .child(source_mark(source, 12., cx))
                .when(label.is_empty(), |row| {
                    row.child(source.service().to_owned())
                })
        }))
        .when(!label.is_empty(), |row| {
            row.child(div().min_w_0().truncate().child(label))
        })
        .into_any_element()
}

impl Threadbear {
    pub(crate) fn show_scheduled_watch(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        self.unfold_threads(cx);
        self.set_mode(SidebarMode::Scheduled, cx);
        self.scheduled.watch_thread = Some(thread_id.to_owned());
        if self.scheduled.folded.remove("watching") {
            self.schedule_settings_changed(cx);
        }
        cx.notify();
    }

    pub(super) fn render_event_watch_list(
        &mut self,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let watches = rules::list_event_watches(self.threads.values().map(AsRef::as_ref));
        let count = watches.len();
        if count == 0 {
            return None;
        }
        let folded = self.scheduled.folded.contains("watching");
        let mut list = v_flex();
        if !folded {
            for (thread, watch) in watches {
                let id = thread.id.clone();
                let selected = self.home_page() == Some(SidebarMode::Scheduled)
                    && self.scheduled.watch_thread.as_ref() == Some(&id);
                let (hover, selected_bg) = (p.hover, p.selected);
                let row = tipped!(
                    v_flex()
                        .gap(px(4.))
                        .px(px(LEADING))
                        .py(px(8.))
                        .rounded(px(CORNER))
                        .when(selected, |s| s.bg(selected_bg))
                        .when(!selected, |s| s.hover(move |s| s.bg(hover))),
                    ElementId::Name(format!("watch-{id}").into()),
                    format!("Show watch for {}", watch.title)
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.show_scheduled_watch(&id, cx);
                }))
                .child(
                    div()
                        .truncate()
                        .font_semibold()
                        .text_size(px(style::size::SIDEBAR_TITLE))
                        .text_color(p.fg)
                        .child(watch.title.clone()),
                )
                .child(render_watch_sources(watch, p, cx));
                list = list.child(row);
            }
        }
        let heading = self.section_heading(
            "schedule-watching",
            "Watching",
            "eye",
            count,
            folded,
            true,
            None,
            p,
            |this, cx| {
                if !this.scheduled.folded.remove("watching") {
                    this.scheduled.folded.insert("watching");
                }
                this.schedule_settings_changed(cx);
            },
            cx,
        );
        Some(v_flex().child(heading).child(list).into_any_element())
    }

    pub(super) fn render_event_watch_detail(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let thread = self.threads.get(self.scheduled.watch_thread.as_ref()?)?;
        if thread.is_remote() || thread.is_archived() {
            return None;
        }
        let watch = thread.event_watch.as_ref()?;
        let p = palette(cx);
        let opens = thread.id.clone();
        let thread_button =
            tipped!(
                h_flex()
                    .gap(px(6.))
                    .py(px(4.))
                    .text_size(px(13.))
                    .text_color(style::link_text(cx))
                    .hover(|s| s.underline()),
                "watch-thread",
                format!("Open thread {}", thread.title)
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open(opens.clone(), window, cx)
            }))
            .child(icon(
                "bubble.left.and.bubble.right",
                14.,
                style::link_text(cx),
            ))
            .child(div().min_w_0().truncate().child(thread.title.clone()))
            .child(icon("chevron.right", 11., style::link_text(cx)));

        let mut content = v_flex()
            .w_full()
            .max_w(px(700.))
            .p(px(22.))
            .gap(px(8.))
            .text_color(style::label_text(cx))
            .child(
                div()
                    .font_semibold()
                    .text_size(px(20.))
                    .child(watch.title.clone()),
            )
            .child(thread_button)
            .child(
                div()
                    .mt(px(10.))
                    .text_color(p.secondary)
                    .text_size(px(13.))
                    .child(if watch.stopped {
                        "Watch stopped."
                    } else if watch.sources.len() > 1 {
                        "Wake on the first of these events"
                    } else {
                        "Wake when this happens"
                    }),
            );
        if !watch.stopped {
            content = content.children(watch.sources.iter().map(|source| {
                let event = watch_event(source, watch.person.as_deref());
                h_flex()
                    .w_full()
                    .items_start()
                    .py(px(9.))
                    .gap(px(10.))
                    .border_b_1()
                    .border_color(p.hairline)
                    .child(
                        h_flex()
                            .flex_none()
                            .w(px(100.))
                            .gap(px(6.))
                            .text_size(px(13.))
                            .text_color(p.secondary)
                            .child(source_mark(source, 15., cx))
                            .child(source.name()),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(4.))
                            .child(div().font_semibold().text_size(px(14.)).child(event))
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .text_color(p.secondary)
                                    .child(source.label.clone()),
                            )
                            .when_some(source.status.clone(), |s, status| {
                                s.child(
                                    div()
                                        .text_size(px(12.))
                                        .text_color(p.secondary)
                                        .child(status),
                                )
                            }),
                    )
            }));
            let deadline = parse_ms(&watch.until)
                .map_or_else(|| watch.until.clone(), |ms| rules::full_time(ms, &Local));
            content = content.child(
                h_flex()
                    .gap(px(7.))
                    .text_color(p.secondary)
                    .text_size(px(13.))
                    .child(icon("clock", 14., p.secondary))
                    .child(format!("Otherwise, wake {deadline}.")),
            );
        }
        let since = watch
            .since
            .as_deref()
            .and_then(parse_ms)
            .filter(|_| !watch.stopped);
        let mut controls = h_flex().mt(px(10.)).gap(px(10.)).child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(p.secondary)
                .text_size(px(12.))
                .when_some(since, |line, ms| {
                    let since = threadbear_core::sidebar::until_words(ms, &Local::now());
                    line.child(format!("Watching since {since}"))
                }),
        );
        if has_pending_edit(self, &watch.id) {
            controls = controls.child(
                Spinner::new()
                    .icon(gpui_kit::assets::IconName::LoaderCircle)
                    .color(p.secondary)
                    .with_size(px(14.)),
            );
        } else {
            for (action, label, tip, show) in [
                ("undo", "Undo", "Undo the change to", watch.undo),
                ("stop", "Stop watching", "Stop watching for", !watch.stopped),
            ] {
                if !show {
                    continue;
                }
                let thread_id = thread.id.clone();
                let revision = watch.id.clone();
                let hover = p.hover;
                controls = controls.child(
                    tipped!(
                        div()
                            .px(px(11.))
                            .py(px(6.))
                            .rounded(px(7.))
                            .text_size(px(13.))
                            .bg(style::button_fill(cx))
                            .hover(move |s| s.bg(hover)),
                        ElementId::Name(format!("watch-{action}").into()),
                        format!("{tip} {}", watch.title)
                    )
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        edit_watch(this, &thread_id, &revision, action, Vec::new(), cx);
                    }))
                    .child(label),
                );
            }
        }
        Some(
            v_flex()
                .size_full()
                .child(
                    h_flex()
                        .h(px(44.))
                        .flex_none()
                        .gap(px(8.))
                        .px(px(22.))
                        .border_b_1()
                        .border_color(p.hairline)
                        .text_size(px(15.))
                        .font_semibold()
                        .text_color(p.fg)
                        .child(icon("eye", 16., p.secondary))
                        .child(if watch.stopped { "Stopped" } else { "Watching" }),
                )
                .child(
                    div()
                        .id("watch-detail")
                        .min_h_0()
                        .flex_1()
                        .overflow_y_scroll()
                        .child(content.child(controls)),
                )
                .into_any_element(),
        )
    }
}
