// One row in the transcript. Both the conversation and Scheduled use the same
// runner-owned revision. A delayed action cannot edit the next watch.
use crate::app::Threadbear;
use crate::style::{self, px};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use crate::{icons, spinner::TurningArc};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::inbox::{parse_ms, EventSource, EventWatch, ThreadSummary};
use threadbear_core::reducer::RowContent;

pub(crate) fn has_pending_edit(app: &Threadbear, id: &str) -> bool {
    app.editing_watches.contains(id)
}

pub(crate) fn edit_watch(
    app: &mut Threadbear,
    thread_id: &str,
    id: &str,
    action: &str,
    indices: Vec<usize>,
    cx: &mut Context<Threadbear>,
) {
    if !app.editing_watches.insert(id.to_owned()) {
        return;
    }
    let send = crate::call_action(
        app.client.clone(),
        "threads.editWatch",
        json!({"threadId":thread_id,"id":id,"action":action,"indices":indices}),
    );
    let thread_id = thread_id.to_owned();
    let id = id.to_owned();
    cx.notify();
    cx.spawn(async move |this, cx| {
        let result = send.await;
        this.update(cx, |app, cx| {
            app.editing_watches.remove(&id);
            match result {
                Ok(reply) => {
                    // A push can beat the reply, including a wake which
                    // cleared the watch while this request was in flight.
                    if app
                        .threads
                        .get(&thread_id)
                        .and_then(|t| t.event_watch.as_ref())
                        .is_some_and(|w| w.id == id)
                    {
                        if let Some(t) = threadbear_core::wire::read::<ThreadSummary>(
                            reply.get("thread").cloned().unwrap_or(reply),
                        ) {
                            if t.id == thread_id {
                                app.store_reply_summary(t);
                            }
                        }
                    }
                }
                Err(e) => app.show_error(e.message, cx),
            }
            app.notify_panes_summary(&thread_id, cx);
            cx.notify();
        })
        .ok();
    })
    .detach();
}

#[derive(Default)]
pub(crate) struct WatchDisplay {
    expanded: bool,
    popup: Option<WatchPopup>,
}

impl WatchDisplay {
    pub(crate) fn dismiss_popup(&mut self) -> bool {
        self.popup.take().is_some()
    }
}

#[derive(Clone, Copy)]
enum Target {
    Person,
    Source(usize),
}

#[derive(Clone, Copy)]
struct WatchPopup {
    target: Target,
    menu: bool,
    at: Point<Pixels>,
}

impl Target {
    fn indices(self, watch: &EventWatch) -> Vec<usize> {
        match self {
            Target::Person => watch.reply_indices(),
            Target::Source(i) => vec![i],
        }
    }
    fn name(self, watch: &EventWatch) -> String {
        match self {
            Target::Person => watch.person.clone().unwrap_or_default(),
            Target::Source(i) => {
                let s = &watch.sources[i];
                if matches!(s.kind.as_str(), "github" | "thread" | "chat")
                    || watch
                        .sources
                        .iter()
                        .filter(|other| other.kind == s.kind)
                        .count()
                        > 1
                {
                    s.label.clone()
                } else {
                    s.name().to_owned()
                }
            }
        }
    }
}

fn format_when(iso: &str) -> String {
    parse_ms(iso)
        .map(|t| {
            let now = threadbear_core::chrono::Local::now();
            if t.abs_diff(now.timestamp_millis()) < 6 * 86_400_000 {
                threadbear_core::sidebar::until_words(t, &now)
            } else {
                threadbear_core::schedules::full_time(t, &threadbear_core::chrono::Local)
            }
        })
        .unwrap_or_else(|| iso.to_owned())
}

fn detail(source: &EventSource) -> String {
    let mut words = vec![source.label.clone()];
    if let Some(condition) = &source.condition {
        words.push(condition.clone());
    }
    if let Some(status) = &source.status {
        words.push(status.clone());
    }
    if let Some(t) = &source.checked_at {
        words.push(format!("Checked {}", format_when(t)));
    }
    words.join(" · ")
}

// Never hand GPUI an arbitrary path or remote URL from a summary.
fn is_cached_photo(path: &str) -> bool {
    use std::path::{Path, PathBuf};
    static CACHE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    let dir = CACHE.get_or_init(|| {
        threadbear_client::config::RunnerConfig::from_env()
            .home
            .join("watch-photos")
    });
    let path = Path::new(path);
    path.parent() == Some(dir.as_path())
        && path.file_stem().and_then(|s| s.to_str()).is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        && matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("jpg" | "jpeg" | "png")
        )
        && !dir.is_symlink()
        && !path.is_symlink()
}

fn portrait(w: &EventWatch, side: f32, cx: &App) -> AnyElement {
    let initials: String = w
        .person
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(|s| s.chars().next())
        .take(2)
        .collect::<String>()
        .to_uppercase();
    let circle = h_flex()
        .size(px(side))
        .flex_none()
        .rounded_full()
        .justify_center()
        .bg(style::accent(cx).opacity(0.24))
        .text_size(px(side * 0.48))
        .overflow_hidden()
        .relative()
        .child(initials);
    circle
        .when_some(
            w.photo.as_deref().filter(|path| is_cached_photo(path)),
            |s, path| {
                s.child(
                    img(crate::fit_picture::icon_source(path, Some(side)))
                        .absolute()
                        .inset_0()
                        .size(px(side))
                        .rounded_full()
                        .object_fit(ObjectFit::Cover),
                )
            },
        )
        .into_any_element()
}

pub(crate) fn source_mark(source: &EventSource, side: f32, cx: &App) -> AnyElement {
    if source.kind == "slack" {
        // Slack's four pairs of strokes in a 20-point square.
        let unit = side / 20.;
        let stroke = |x: f32, y: f32, width: f32, height: f32, color| {
            div()
                .absolute()
                .left(px(unit * x))
                .top(px(unit * y))
                .w(px(unit * width))
                .h(px(unit * height))
                .rounded_full()
                .bg(rgb(color))
        };
        return div()
            .relative()
            .flex_none()
            .size(px(side))
            .child(stroke(0.5, 5.5, 9., 4., 0x36c5f0))
            .child(stroke(5.5, 0.5, 4., 4., 0x36c5f0))
            .child(stroke(10.5, 0.5, 4., 9., 0x2eb67d))
            .child(stroke(15.5, 5.5, 4., 4., 0x2eb67d))
            .child(stroke(10.5, 10.5, 9., 4., 0xecb22e))
            .child(stroke(10.5, 15.5, 4., 4., 0xecb22e))
            .child(stroke(5.5, 10.5, 4., 9., 0xe01e5a))
            .child(stroke(0.5, 10.5, 4., 4., 0xe01e5a))
            .into_any_element();
    }
    let color = match source.kind.as_str() {
        "email" | "chat" => style::accent(cx),
        "thread" => style::added_text(cx),
        _ => style::label_text(cx),
    };
    icons::symbol(source.symbol())
        .with_size(px(side))
        .text_color(color)
        .into_any_element()
}

fn action_button(
    key: impl Into<SharedString>,
    label: String,
    cx: &mut Context<ThreadPane>,
    f: impl Fn(&mut ThreadPane, &mut Window, &mut Context<ThreadPane>) + 'static,
) -> AnyElement {
    let hover = style::hover_fill(cx);
    h_flex()
        .id(ElementId::Name(key.into()))
        .px(px(7.))
        .py(px(5.))
        .rounded(px(5.))
        .cursor_pointer()
        .text_size(px(13.))
        .hover(move |s| s.bg(hover))
        .tip(label.clone())
        .child(div().min_w_0().truncate().child(label.clone()))
        .on_click(cx.listener(move |pane, _, window, cx| {
            cx.stop_propagation();
            pane.rows.watch.popup = None;
            f(pane, window, cx);
            cx.notify();
        }))
        .test_support()
        .role(Role::Button)
        .aria_label(label)
        .into_any_element()
}

fn edit_button(
    w: &EventWatch,
    text: String,
    action: &'static str,
    indices: Vec<usize>,
    cx: &mut Context<ThreadPane>,
) -> AnyElement {
    let id = w.id.clone();
    action_button(format!("watch-{action}"), text, cx, move |pane, _, cx| {
        if let Some(app) = pane.app.upgrade() {
            app.update(cx, |app, cx| {
                edit_watch(app, &pane.summary.id, &id, action, indices.clone(), cx)
            });
        }
    })
}

fn scheduled_button(cx: &mut Context<ThreadPane>) -> AnyElement {
    action_button(
        "watch-scheduled",
        "View watch in Scheduled".into(),
        cx,
        |pane, _, cx| {
            // Changing mode can read the current pane again.
            let app = pane.app.clone();
            let thread = pane.summary.id.clone();
            cx.defer(move |cx| {
                app.update(cx, |app, cx| app.show_scheduled_watch(&thread, cx))
                    .ok();
            });
        },
    )
}

fn watch_chip(w: &EventWatch, target: Target, cx: &mut Context<ThreadPane>) -> AnyElement {
    let name = target.name(w);
    let (mark, key, tip) = match target {
        Target::Person => (
            portrait(w, 18., cx),
            "watch-person".to_owned(),
            format!("Show conversations with {name}"),
        ),
        Target::Source(i) => (
            source_mark(&w.sources[i], 15., cx),
            format!("watch-source-{i}"),
            detail(&w.sources[i]),
        ),
    };
    let hover = style::chip_hover_fill(cx);
    h_flex()
        .id(ElementId::Name(key.into()))
        .gap(px(3.))
        .px(px(4.))
        .h(px(24.))
        .max_w(px(190.))
        .border_1()
        .border_color(style::card_border(cx))
        .rounded(px(7.))
        .font_weight(FontWeight::SEMIBOLD)
        .bg(style::chip_fill(cx))
        .hover(move |s| s.bg(hover))
        .text_size(px(12.))
        .text_color(style::label_text(cx))
        .cursor_pointer()
        .child(mark)
        .child(div().min_w_0().truncate().child(name.clone()))
        .tip(tip)
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |pane, e: &MouseDownEvent, _, cx| {
                cx.stop_propagation();
                pane.rows.watch.popup = Some(WatchPopup {
                    target,
                    menu: true,
                    at: e.position,
                });
                cx.notify();
            }),
        )
        .on_click(cx.listener(move |pane, e: &ClickEvent, _, cx| {
            cx.stop_propagation();
            pane.rows.watch.popup = Some(WatchPopup {
                target,
                menu: false,
                at: e.position(),
            });
            cx.notify();
        }))
        .test_support()
        .role(Role::Button)
        .aria_label(name)
        .into_any_element()
}

fn render_sentence(w: &EventWatch, cx: &mut Context<ThreadPane>) -> Div {
    let replies = w.reply_indices();
    // Slack and email are alternatives within a single reply. Each other
    // event is a separate clause in the list.
    let others = w.sources.len() - replies.len();
    let clauses = others + usize::from(!replies.is_empty());
    let mut line = h_flex()
        .flex_wrap()
        .flex_1()
        .min_w_0()
        .gap(px(3.))
        .text_size(px(12.))
        .text_color(style::secondary_label(cx))
        .child("Waiting for");
    if !replies.is_empty() {
        if w.person.is_some() {
            line = line.child(
                h_flex()
                    .child(watch_chip(w, Target::Person, cx))
                    .child("’s"),
            );
        } else {
            line = line.child("a");
        }
        line = line.child(w.message_noun());
        for (n, &i) in replies.iter().enumerate() {
            if n != 0 {
                line = line.child("or");
            }
            let prep = if w.sources[i].kind == "email" {
                "by"
            } else {
                "on"
            };
            let source =
                h_flex()
                    .gap(px(3.))
                    .child(prep)
                    .child(watch_chip(w, Target::Source(i), cx));
            let suffix = match (n + 1 == replies.len(), clauses) {
                (true, 1) => ".",
                (true, 3..) => ",",
                _ => "",
            };
            line = line.child(h_flex().child(source).child(suffix));
        }
    }
    for (n, (i, source)) in w
        .sources
        .iter()
        .enumerate()
        .filter(|(i, _)| !replies.contains(i))
        .enumerate()
    {
        let last = n + 1 == others;
        if last && clauses > 1 {
            line = line.child("or");
        }
        let verb = match source.kind.as_str() {
            "github" => "to finish",
            "thread" => "to report back",
            _ => "to match",
        };
        let suffix = if last {
            "."
        } else if clauses > 2 {
            ","
        } else {
            ""
        };
        line = line
            .child(watch_chip(w, Target::Source(i), cx))
            .child(format!("{verb}{suffix}"));
    }
    line
}

fn popup_button(
    popup: WatchPopup,
    menu: bool,
    label: String,
    cx: &mut Context<ThreadPane>,
) -> AnyElement {
    action_button("watch-switch", label, cx, move |pane, _, _| {
        pane.rows.watch.popup = Some(WatchPopup { menu, ..popup });
    })
}

fn source_info(source: &EventSource, cx: &App) -> Div {
    h_flex()
        .p(px(6.))
        .gap(px(8.))
        .child(source_mark(source, 16., cx))
        .child(
            v_flex().min_w_0().flex_1().child(source.name()).child(
                div()
                    .text_size(px(12.))
                    .text_color(style::secondary_label(cx))
                    .child(detail(source)),
            ),
        )
}

fn watch_popup(
    w: &EventWatch,
    popup: WatchPopup,
    cx: &mut Context<ThreadPane>,
) -> Option<AnyElement> {
    let target = popup.target;
    let indices = target.indices(w);
    if indices.is_empty() || indices.iter().any(|&i| i >= w.sources.len()) {
        return None;
    }
    let name = target.name(w);
    let divider = || div().my(px(3.)).h(px(1.));
    let border = style::card_border(cx);
    let hover = style::hover_fill(cx);
    let mut panel = v_flex()
        .id("watch-popup")
        .occlude()
        .w(px(278.))
        .max_h(px(340.))
        .overflow_y_scroll()
        .p(px(6.))
        .border_1()
        .border_color(border)
        .bg(cx.theme().popover)
        .text_size(px(13.))
        .text_color(style::label_text(cx))
        .rounded(px(10.))
        .shadow_lg()
        .on_mouse_down_out(cx.listener(|pane, _: &MouseDownEvent, _, cx| {
            pane.rows.watch.popup = None;
            cx.notify();
        }));
    if popup.menu {
        panel = panel
            .child(popup_button(
                popup,
                false,
                format!("Show {name} details"),
                cx,
            ))
            .child(scheduled_button(cx))
            .child(divider().bg(border));
        if indices.len() < w.sources.len() {
            panel = panel
                .child(edit_button(
                    w,
                    if matches!(target, Target::Person) {
                        format!("Only wait for {name}’s {}", w.message_noun())
                    } else {
                        format!("Only watch {name}")
                    },
                    "only",
                    indices.clone(),
                    cx,
                ))
                .child(div().text_color(style::removed_text(cx)).child(edit_button(
                    w,
                    if matches!(target, Target::Person) {
                        format!("Stop waiting for {name}’s {}", w.message_noun())
                    } else {
                        format!("Stop watching {name}")
                    },
                    "remove",
                    indices,
                    cx,
                )));
        } else {
            panel = panel.child(div().text_color(style::removed_text(cx)).child(edit_button(
                w,
                "Stop watching".into(),
                "stop",
                vec![],
                cx,
            )));
        }
    } else {
        let mut header = h_flex()
            .gap(px(8.))
            .p(px(6.))
            .when(matches!(target, Target::Person), |row| {
                row.child(portrait(w, 36., cx))
            });
        let subtitle = if matches!(target, Target::Person) {
            match indices.len() {
                1 => "Watching one conversation".into(),
                2 => "Watching two conversations".into(),
                n => format!("Watching {n} conversations"),
            }
        } else {
            format!("Until {}", format_when(&w.until))
        };
        header = header
            .child(
                v_flex()
                    .min_w_0()
                    .flex_1()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(name))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(style::secondary_label(cx))
                            .child(subtitle),
                    ),
            )
            .child(
                div()
                    .id("watch-close")
                    .p(px(4.))
                    .cursor_pointer()
                    .rounded(px(4.))
                    .hover(move |s| s.bg(hover))
                    .child(icons::symbol("xmark").with_size(px(13.)))
                    .tip("Close details")
                    .on_click(cx.listener(|pane, _, _, cx| {
                        pane.rows.watch.popup = None;
                        cx.notify();
                    }))
                    .test_support()
                    .role(Role::Button)
                    .aria_label("Close details"),
            );
        panel = panel.child(header).child(divider().bg(border));
        for i in indices {
            let source = &w.sources[i];
            let row = source_info(source, cx);
            if matches!(target, Target::Person) {
                let label = format!("Show {} details", source.label);
                panel = panel.child(
                    row.id(("watch-detail", i))
                        .cursor_pointer()
                        .rounded(px(5.))
                        .hover(move |s| s.bg(hover))
                        .child(icons::symbol("chevron.right").with_size(px(12.)))
                        .tip(label.clone())
                        .on_click(cx.listener(move |pane, _, _, cx| {
                            pane.rows.watch.popup = Some(WatchPopup {
                                target: Target::Source(i),
                                ..popup
                            });
                            cx.notify();
                        }))
                        .test_support()
                        .role(Role::Button)
                        .aria_label(label),
                );
            } else {
                panel = panel.child(row);
                if let Some(id) = source.thread_id.clone() {
                    panel = panel.child(action_button(
                        "watch-open",
                        "Open thread".into(),
                        cx,
                        move |pane, window, cx| pane.open_thread_link(&id, window, cx),
                    ));
                } else if let Some(url) = source.url.clone().filter(|s| s.starts_with("https://")) {
                    panel = panel.child(action_button(
                        "watch-open",
                        format!("Open in {}", source.name()),
                        cx,
                        move |_, _, cx| crate::open_gate::open_web_page(&url, cx),
                    ));
                }
            }
        }
        panel = panel.child(divider().bg(border)).child(popup_button(
            popup,
            true,
            "Watch actions…".into(),
            cx,
        ));
    }
    let (corner, y) = if popup.at.y < px(350.) {
        (Anchor::TopLeft, popup.at.y + px(18.))
    } else {
        (Anchor::BottomLeft, popup.at.y - px(18.))
    };
    Some(
        deferred(
            anchored()
                .anchor(corner)
                .position(point(popup.at.x - px(24.), y))
                .snap_to_window_with_margin(px(8.))
                .child(panel),
        )
        .with_priority(2)
        .into_any_element(),
    )
}

impl ThreadPane {
    /// An undo can leave several arm and stop notes at the end of the
    /// same turn. Only the latest one carries the live controls. The note
    /// can be folded into work, in which case use the empty Done row.
    pub(crate) fn find_watch_row(&self) -> Option<usize> {
        if self.subagent_id.is_some() {
            return None;
        }
        let watch = self.summary.find_local_watch()?;
        let mut done = None;
        for (ix, row) in self.feed.model().rows().iter().enumerate().rev() {
            match &row.content {
                RowContent::User(_) | RowContent::Assistant(_) => break,
                RowContent::Note(text) if watch.covers_note(text) => return Some(ix),
                RowContent::Asks(card)
                    if card.is_open
                        && crate::composer_card::done_card_empty_for(&self.summary, card) =>
                {
                    done = Some(ix)
                }
                _ => {}
            }
        }
        done
    }

    /// Keep a watch controllable while history is loading or unavailable.
    pub(crate) fn render_watch_fallback(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.find_watch_row().is_some() {
            return None;
        }
        self.render_event_watch(cx).map(|row| {
            div()
                .px(px(style::SIDE_INSET))
                .child(row)
                .into_any_element()
        })
    }

    // The menu floats outside the transcript's scrolling clip.
    pub(crate) fn render_watch_popup(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let popup = self.rows.watch.popup?;
        watch_popup(self.summary.find_local_watch()?, popup, cx)
    }

    pub(crate) fn render_event_watch(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.subagent_id.is_some() {
            return None;
        }
        let w = self.summary.find_local_watch()?;
        let mut outer = v_flex()
            .flex_none()
            .py(px(8.))
            .gap(px(6.))
            .text_size(px(13.))
            .text_color(style::secondary_label(cx));
        let accent = style::accent(cx);
        if has_pending_edit(self.app.upgrade()?.read(cx), &w.id) {
            return Some(
                outer
                    .child(
                        h_flex()
                            .gap(px(6.))
                            .child(TurningArc::new(14., accent))
                            .child("Updating watch…"),
                    )
                    .into_any_element(),
            );
        }
        let expanded = self.rows.watch.expanded;
        let mut row = h_flex().gap(px(6.)).child(
            icons::symbol(if w.stopped { "eye.slash" } else { "eye" })
                .with_size(px(15.))
                .text_color(accent),
        );
        if w.stopped {
            row = row.child("Watch stopped");
        } else {
            row = row.child(render_sentence(w, cx));
            let hover = style::hover_fill(cx);
            let label = if expanded {
                "Hide watch details"
            } else {
                "Show watch details"
            };
            row = row.child(
                div()
                    .id("watch-toggle")
                    .cursor_pointer()
                    .p(px(5.))
                    .rounded(px(5.))
                    .hover(move |s| s.bg(hover))
                    .child(
                        icons::symbol(if expanded {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(13.)),
                    )
                    .tip(label)
                    .on_click(cx.listener(|pane, _, _, cx| {
                        pane.rows.watch.expanded = !pane.rows.watch.expanded;
                        if let Some(ix) = pane.find_watch_row() {
                            pane.scroller
                                .update(cx, |list, cx| list.remeasure_items(ix..ix + 1, cx));
                        }
                        cx.notify();
                    }))
                    .test_support()
                    .role(Role::Button)
                    .aria_expanded(expanded)
                    .aria_label(label),
            );
        }
        if w.undo {
            row = row.child(div().text_color(accent).child(edit_button(
                w,
                "Undo".into(),
                "undo",
                vec![],
                cx,
            )));
        }
        outer = outer.child(row);
        if expanded && !w.stopped {
            outer = outer.child(
                v_flex()
                    .id("watch-expanded")
                    .max_h(px(170.))
                    .overflow_y_scroll()
                    .pl(px(21.))
                    .child(
                        div()
                            .text_color(style::label_text(cx))
                            .child(w.title.clone()),
                    )
                    .child(format!("First match or {}", format_when(&w.until)))
                    .children(
                        w.sources
                            .iter()
                            .map(|source| source_info(source, cx))
                            .collect::<Vec<_>>(),
                    )
                    .child(h_flex().flex_wrap().child(scheduled_button(cx)).child(
                        div().text_color(style::removed_text(cx)).child(edit_button(
                            w,
                            "Stop watching".into(),
                            "stop",
                            vec![],
                            cx,
                        )),
                    )),
            );
        }
        Some(outer.into_any_element())
    }
}
