// A system note: a pill sitting on a thin line across the column, with the
// note's icon in its colour, a short headline, a few words and the time.
// Clicked, the line bends down round a box under the pill holding the whole
// sentence, what it names side by side, and buttons for what can be done
// about it, bottom right. It springs open with a little overshoot and the
// icon gives a small rock (a shake for a warning); Reduce Motion snaps it.
//
// Mike picked each part from mockups on 18 Dec 2026 (Threadbear reviews
// 04fa7492, f54be989, 8285e6b6, 4e13e23a and 4f138a94, mockups in
// ~/dev/me/misc/notes-mockups): before, every note was one centred line of
// small grey words, "grey blobs of text dumped here". What a note says is
// read from its sentence by core's `note_view`.
use super::row_wrap;
use super::work::gap_tip;
use crate::composer_chips::{refresh_picker_models, ModelPickerView};
use crate::style::px;
use crate::style::{self, size};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::popover::Popover;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Selectable, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::Cell;
use std::f32::consts::PI;
use std::rc::Rc;
use threadbear_core::reducer::{
    gap_view, is_out_of_note, note_view, schedule_view, NoteKind, NoteTone, NoteView, Row,
    RowContent, TurnGap, UserMessage,
};

/// The pill's height; the line runs through its middle.
const PILL_HEIGHT: f32 = 26.;
/// The opened box's corners.
const BOX_RADIUS: f32 = 14.;
const ICON_SIZE: f32 = 13.;
/// Room above and below each pill, so two in a row don't touch (Mike, 18
/// Dec 2026: "a little bit of padding between these").
const ROW_SPACE: f32 = 8.;
/// Opening and closing: a little bounce, settled in about a third of a second.
const SPRING: SpringConfig = SpringConfig::new(340., 24., 1.);

type Press = Rc<dyn Fn(&mut Window, &mut App)>;
type Probe = Rc<dyn Fn() -> AnyElement>;

/// A button in an opened note.
struct NoteButton {
    label: &'static str,
    tip: &'static str,
    press: Press,
    /// Opens the composer's model picker under it, `press` as it opens.
    picker: Option<PickerOpen>,
}

/// The thread's model picker, as a note's Move to… opens it.
type PickerOpen = Rc<dyn Fn(&mut Window, &mut App) -> Option<Entity<ModelPickerView>>>;

/// The icon a kind of note shows. A warning keeps its own icon (the amber
/// says it's a warning), so "Worktree setup failed" still shows the branch;
/// only a warning with nothing more specific gets the triangle (Mike picked
/// this set on 19 Dec 2026).
fn symbol(view: &NoteView) -> &'static str {
    if view.tone == NoteTone::Warning && view.kind == NoteKind::Other {
        return "exclamationmark.triangle";
    }
    match view.kind {
        NoteKind::Hibernate => "moon.zzz",
        NoteKind::Schedule => "calendar.badge.clock",
        NoteKind::Wake => "sun.max",
        NoteKind::Later => "clock",
        NoteKind::Archive => "archivebox",
        NoteKind::Inbox => "tray",
        NoteKind::Login => "key",
        NoteKind::Folder => "folder",
        NoteKind::Worktree => "arrow.triangle.branch",
        NoteKind::Patch => "wrench.and.screwdriver",
        NoteKind::Review => "checkmark.shield",
        NoteKind::Model => "cpu",
        NoteKind::Session => "arrow.clockwise",
        NoteKind::Compact => "arrow.down.right.and.arrow.up.left",
        NoteKind::Resume => "play",
        NoteKind::Clear => "eraser",
        NoteKind::NewSession => "plus.bubble",
        NoteKind::Stopped => "stop.circle",
        NoteKind::Instructions => "doc.badge.pencil",
        NoteKind::Network => "wifi.slash",
        NoteKind::Outside => "exclamationmark.shield",
        NoteKind::Lifted => "lock.open",
        NoteKind::Saved => "bookmark",
        NoteKind::Message => "envelope",
        NoteKind::Other => "info.circle",
    }
}

/// From `from` towards `to`, keeping `to`'s hue (a grey hairline has none).
fn mix(from: Hsla, to: Hsla, t: f32) -> Hsla {
    let t = t.clamp(0., 1.);
    hsla(
        to.h,
        from.s + (to.s - from.s) * t,
        from.l + (to.l - from.l) * t,
        from.a + (to.a - from.a) * t,
    )
}

/// The note's time on its pill: "9:02 am" today, "Thu 9:02 am" this week,
/// "12 Dec" before that.
pub(super) fn note_time(at: Option<&str>) -> Option<String> {
    pill_time(threadbear_core::inbox::parse_ms(at?)?)
}

/// A time in milliseconds since 1970 as a pill shows it.
fn pill_time(ms: i64) -> Option<String> {
    use threadbear_core::chrono::{Datelike as _, Local, TimeZone as _};
    let when = Local.timestamp_millis_opt(ms).single()?;
    let now = Local::now();
    let clock = if style::uses_24_hour_clock() {
        "%H:%M"
    } else {
        "%-I:%M %P"
    };
    let days = (now.date_naive() - when.date_naive()).num_days();
    Some(if days == 0 {
        when.format(clock).to_string()
    } else if (1..7).contains(&days) {
        format!("{} {}", when.format("%a"), when.format(clock))
    } else if when.year() == now.year() {
        when.format("%-d %b").to_string()
    } else {
        when.format("%-d %b %Y").to_string()
    })
}

/// A folder a note names, as a path on this Mac.
fn local_path(folder: &str) -> std::path::PathBuf {
    match folder.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_default()
            .join(rest),
        None => std::path::PathBuf::from(folder),
    }
}

impl ThreadPane {
    /// What can be done about a note from its box. Only what still applies:
    /// Wake now while the thread is still hibernating, Should've shown me
    /// while it's still archived, a folder only on the Mac it's on.
    fn note_buttons(&self, ix: usize, view: &NoteView) -> Vec<NoteButton> {
        let mut buttons = vec![];
        let id = self.summary.id.clone();
        let app = self.app.clone();
        let on_app = |f: Rc<
            dyn Fn(&mut crate::app::Threadbear, &mut Context<crate::app::Threadbear>),
        >|
         -> Press {
            let app = app.clone();
            Rc::new(move |_, cx: &mut App| {
                let (app, f) = (app.clone(), f.clone());
                cx.defer(move |cx| {
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |t, cx| f(t, cx));
                    }
                });
            })
        };
        let later_hibernate = self.feed.model().rows()[ix + 1..].iter().any(|r| {
            matches!(&r.content, RowContent::Note(t) if t.starts_with("Hibernat") || t.starts_with("Moved to Hibernating") || t.starts_with("Woke") || t.starts_with("Woken"))
        });
        match view.kind {
            NoteKind::Hibernate | NoteKind::Schedule
                if view.tone == NoteTone::Info
                    && !later_hibernate
                    && self.summary.snoozed(crate::now_ms()) =>
            {
                let id = id.clone();
                buttons.push(NoteButton {
                    label: "Wake now",
                    tip: "Bring this thread back to the inbox now",
                    press: on_app(Rc::new(move |t, cx| t.wake_row(&id, cx))),
                    picker: None,
                });
            }
            _ => {}
        }
        if matches!(view.kind, NoteKind::Schedule | NoteKind::Message) {
            buttons.push(NoteButton {
                label: "Show schedules",
                tip: "Open the Scheduled list",
                press: on_app(Rc::new(|t, cx| {
                    t.set_mode(crate::shell::SidebarMode::Scheduled, cx)
                })),
                picker: None,
            });
        }
        if view.kind == NoteKind::Archive
            && view.headline.contains("Quiet inbox")
            && self.summary.is_archived()
        {
            buttons.push(NoteButton {
                label: "Should've shown me",
                tip: "Bring it back, and teach Quiet inbox to show threads like this",
                press: on_app(Rc::new(move |t, cx| t.should_have_shown(&id, cx))),
                picker: None,
            });
        }
        let out_of = is_out_of_note(view);
        if out_of && self.subagent_id.is_none() {
            // A usage limit moved it: the composer's own model picker, to
            // put it on another login, pool or model (Mike, 21 Dec 2026:
            // "it allows you to pick from a model, pick and choose a
            // different one"). A pick moves it as the chip's does.
            let (composer, opened) = (self.composer.downgrade(), self.composer.downgrade());
            let app = app.clone();
            buttons.push(NoteButton {
                label: "Move to…",
                tip: "Pick a login, pool or model to move this thread to",
                press: Rc::new(move |_, cx: &mut App| {
                    if let Some(c) = opened.upgrade() {
                        let runner = c.read(cx).chip_data(cx).runner;
                        refresh_picker_models(&app, runner, cx);
                    }
                }),
                picker: Some(Rc::new(move |window, cx| {
                    composer
                        .upgrade()
                        .map(|c| c.update(cx, |c, cx| c.picker_state(window, cx)))
                })),
            });
        }
        if out_of || (view.kind == NoteKind::Login && view.detail.as_deref() != Some("by an agent"))
        {
            buttons.push(NoteButton {
                label: "Open Usage",
                tip: "See how much room each login has left",
                press: on_app(Rc::new(|t, cx| t.show_usage_panel(cx))),
                picker: None,
            });
        }
        if matches!(view.kind, NoteKind::Patch)
            || (view.kind == NoteKind::Worktree && view.tone == NoteTone::Warning)
        {
            buttons.push(NoteButton {
                label: "Open Patches",
                tip: "See this folder's patches and trust them",
                press: on_app(Rc::new(|t, cx| t.show_pane(crate::shell::PATCHES, cx))),
                picker: None,
            });
        }
        if let Some(folder) = view.folder.as_deref().filter(|_| !self.summary.is_remote()) {
            let path = local_path(folder).to_string_lossy().into_owned();
            buttons.push(NoteButton {
                label: "Show in Finder",
                tip: "Open this folder in Finder",
                press: Rc::new(move |_, cx: &mut App| {
                    crate::open_gate::reveal(&path, crate::open_gate::Origin::ThisMac, cx)
                }),
                picker: None,
            });
        }
        buttons
    }

    /// A system note on its own, between replies: the pill on its line, and
    /// the box it opens into.
    pub(crate) fn note_row(
        &mut self,
        ix: usize,
        row: &Row,
        note: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = note_view(note);
        let buttons = if view.opens() {
            self.note_buttons(ix, &view)
        } else {
            vec![]
        };
        let (time, tip) = (
            note_time(row.at.as_deref()),
            row.content.note_tip().map(SharedString::from),
        );
        self.pill_row(row, view, time, tip, buttons, None, None, cx)
    }

    /// `GapRowCell`, as a pill: how long the agent waited before it picked up
    /// again by itself, and what woke it, at the time it woke. The tip says
    /// when the wait began, and everything that finished.
    pub(crate) fn gap_row(
        &mut self,
        row: &Row,
        gap: &TurnGap,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let time = pill_time((gap.to * 1000.) as i64);
        let tip = Some(SharedString::from(gap_tip(gap)));
        #[cfg(feature = "automation")]
        let probe = Some(self.gap_probe(&row.id));
        #[cfg(not(feature = "automation"))]
        let probe = None;
        self.pill_row(row, gap_view(gap), time, tip, vec![], probe, None, cx)
    }

    /// A schedule's message to the thread: a blue pill on the line that
    /// opens into a note's box, the message in it as a reply's words.
    pub(crate) fn schedule_message_pill(
        &mut self,
        ix: usize,
        row: &Row,
        message: &UserMessage,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let header = message.scheduled_header().unwrap_or_default();
        let view = schedule_view(
            &header.title,
            &header.when_text,
            message.check_found().as_deref(),
        );
        let buttons = self.note_buttons(ix, &view);
        // Only an open box draws the message, so a closed pill doesn't lay
        // out its markdown.
        let body = if self.row_open(row) {
            self.message_text(ix, row, &header.body, cx)
        } else {
            None
        };
        let time = note_time(row.at.as_deref());
        self.pill_row(row, view, time, None, buttons, None, body, cx)
    }

    /// The pill on its line, and the box it opens into.
    #[allow(
        clippy::too_many_arguments,
        reason = "one row's parts, each from its own caller"
    )]
    fn pill_row(
        &mut self,
        row: &Row,
        view: NoteView,
        time: Option<String>,
        tip: Option<SharedString>,
        buttons: Vec<NoteButton>,
        probe: Option<Probe>,
        body: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = Rc::new(view);
        // A follow-up started in a new thread: its pill opens that thread
        // rather than a box.
        let link = row.started_thread.clone().map(|id| {
            let (pane, url) = (cx.entity().downgrade(), format!("thread:{id}"));
            Rc::new(move |window: &mut Window, cx: &mut App| {
                let _ = pane.update(cx, |this, cx| this.link_clicked(&url, "", window, cx));
            }) as Press
        });
        let opens = view.opens() && link.is_none();
        let open = opens && self.row_open(row);
        let paint = Paint::new(&view, cx);
        let buttons = Rc::new(buttons);
        let pill = PillParts {
            row_id: row.id.clone(),
            time,
            tip,
            probe,
            open,
            link,
            toggle: opens.then(|| {
                let (pane, row) = (cx.entity().downgrade(), row.clone());
                Rc::new(move |_: &mut Window, cx: &mut App| {
                    let _ = pane.update(cx, |this, cx| this.toggle_row(&row, cx));
                }) as Press
            }),
        };
        let height: Rc<Cell<f32>> = self
            .rows
            .note_heights
            .entry(row.id.clone())
            .or_default()
            .clone();

        let body = div().relative().w_full().with_spring(
            SharedString::from(format!("note-{}", row.id)),
            SpringAnimation::new(SPRING).to(if open { 1f32 } else { 0f32 }),
            move |el, t: f32| {
                let shown = t.max(0.);
                let settled = shown.min(1.);
                // The box: the line across the column is its top edge, and
                // its sides and bottom come in as it opens.
                let mut frame = div()
                    .w_full()
                    .border_t(px(1.))
                    .border_l(px(settled))
                    .border_r(px(settled))
                    .border_b(px(settled))
                    .border_color(mix(paint.hairline, paint.tint.opacity(0.32), settled))
                    .rounded(px(BOX_RADIUS * settled))
                    .bg(paint.tint.opacity(0.045 * settled));
                if opens && shown > 0.001 {
                    frame = frame.child(
                        div()
                            .w_full()
                            .overflow_hidden()
                            .h(gpui_kit::px(height.get() * shown))
                            .child(note_box(
                                &view,
                                body,
                                &buttons,
                                &paint,
                                shown,
                                height.clone(),
                            )),
                    );
                }
                // Closed, the pill hangs half its height below the line:
                // room for that, then the space before the next row.
                el.pt(px(PILL_HEIGHT / 2.))
                    .pb(px(ROW_SPACE
                        + PILL_HEIGHT / 2. * (1. - settled)
                        + 4. * settled))
                    .child(frame)
                    // The line across the column, drawn on its own as
                    // well: a frame with only a top border (closed, its
                    // sides at zero) drew no line at all on Tinker Desk.
                    // It draws in from each end as the box's corners round,
                    // or a straight stub pokes out past each curve (Mike,
                    // 19 Dec 2026).
                    .child(
                        div()
                            .absolute()
                            .top(px(PILL_HEIGHT / 2.))
                            .left(px(BOX_RADIUS * settled))
                            .right(px(BOX_RADIUS * settled))
                            .h(px(1.))
                            .bg(mix(paint.hairline, paint.tint.opacity(0.32), settled)),
                    )
                    .child(
                        h_flex()
                            .absolute()
                            .top_0()
                            .left_0()
                            .right_0()
                            .h(px(PILL_HEIGHT))
                            .justify_center()
                            .child(
                                // Hugs the pill, so the line stops at its
                                // edges and runs on either side.
                                h_flex()
                                    .max_w(relative(0.9))
                                    .min_w_0()
                                    .rounded_full()
                                    .bg(paint.page)
                                    .child(note_pill(&view, &pill, &paint, settled)),
                            ),
                    )
            },
        );
        row_wrap(row, div().pt(px(ROW_SPACE)).child(body))
    }
}

/// The colours a note is drawn in, read once per frame.
#[derive(Clone, Copy)]
struct Paint {
    tint: Hsla,
    warning: bool,
    hairline: Hsla,
    faint: Hsla,
    quiet: Hsla,
    label: Hsla,
    secondary: Hsla,
    page: Hsla,
    chip: Hsla,
    chip_edge: Hsla,
    hover: Hsla,
    button_fill: Hsla,
    dark: bool,
}

impl Paint {
    fn new(view: &NoteView, cx: &App) -> Self {
        let warning = view.tone == NoteTone::Warning;
        Paint {
            tint: style::note_tint(view.kind, warning, cx),
            warning,
            hairline: style::hairline(cx),
            faint: style::faint_text(cx),
            quiet: style::quiet_text(cx),
            label: style::label_text(cx),
            secondary: style::secondary_label(cx),
            page: cx.theme().background,
            chip: style::chip_fill(cx),
            chip_edge: style::chip_divider(cx),
            hover: style::hover_fill(cx),
            button_fill: style::button_fill(cx),
            dark: cx.theme().is_dark(),
        }
    }
}

/// What the pill needs beyond the note's words.
struct PillParts {
    row_id: String,
    time: Option<String>,
    tip: Option<SharedString>,
    /// Marks where the words were drawn, for the scripted app's checks.
    probe: Option<Probe>,
    open: bool,
    /// Opens what the note names (the thread a follow-up started) in place
    /// of a box.
    link: Option<Press>,
    toggle: Option<Press>,
}

/// The pill on the line: icon, headline, a few words, the time and a
/// chevron. `settled` runs 0 (closed) to 1 (open).
fn note_pill(view: &NoteView, parts: &PillParts, paint: &Paint, settled: f32) -> AnyElement {
    let Paint { tint, warning, .. } = *paint;
    // The icon rocks (a warning shakes) as the box moves, and sits still at
    // either end.
    let turn = if warning {
        Transformation::rotate(radians(0.)).with_translation(point(
            gpui_kit::px((settled * 3. * PI).sin() * 2.),
            gpui_kit::px(0.),
        ))
    } else {
        Transformation::rotate(radians(-0.35 * (settled * PI).sin()))
    };
    let chevron = crate::icons::symbol("chevron.right")
        .with_size(px(11.))
        .text_color(paint.faint)
        .transform(Transformation::rotate(radians(settled * PI / 2.)));
    let opens = parts.toggle.is_some();
    let mut pill = h_flex()
        .id(SharedString::from(format!("note-pill-{}", parts.row_id)))
        .h(px(PILL_HEIGHT))
        .min_w_0()
        .px(px(11.))
        .gap(px(7.))
        .items_center()
        .rounded_full()
        .border_1()
        .border_color(mix(
            if warning {
                tint.opacity(0.35)
            } else {
                paint.chip_edge
            },
            tint.opacity(0.4),
            settled,
        ))
        .bg(if warning {
            tint.opacity(if paint.dark { 0.1 } else { 0.08 })
        } else {
            paint.chip
        })
        .text_size(px(size::DETAIL))
        .child(
            crate::icons::symbol(symbol(view))
                .with_size(px(ICON_SIZE))
                .text_color(tint)
                .transform(turn),
        )
        .child(
            // A detail gives way first. With none the headline shortens
            // itself, or a long one pushed the time and arrow off the pill.
            div()
                .relative()
                .map(|d| match view.detail {
                    Some(_) => d.flex_none(),
                    None => d.min_w_0().truncate(),
                })
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(if warning { tint } else { paint.label })
                .child(view.headline.clone())
                .when_some(parts.probe.clone(), |d, probe| d.child(probe())),
        )
        .when_some(view.detail.clone(), |p, detail| {
            p.child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(paint.quiet)
                    .child(detail),
            )
        })
        .when_some(parts.time.clone(), |p, time| {
            p.child(
                div()
                    .flex_none()
                    .text_color(paint.faint)
                    .child(format!("· {time}")),
            )
        })
        .when(opens, |p| p.child(div().flex_none().child(chevron)))
        .when(parts.link.is_some(), |p| {
            p.child(
                div().flex_none().child(
                    crate::icons::symbol("arrow.up.forward")
                        .with_size(px(11.))
                        .text_color(paint.faint),
                ),
            )
        });
    if let Some(link) = parts.link.clone() {
        let hover = paint.hover;
        // Registered for the scripted app, which finds it to click it.
        return pill
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .tip(
                parts
                    .tip
                    .clone()
                    .unwrap_or("Open the thread it started".into()),
            )
            .test_support()
            .role(Role::Link)
            .aria_label(view.pill_text())
            .on_click(move |_, window, cx| link(window, cx))
            .into_any_element();
    }
    if let Some(toggle) = parts.toggle.clone() {
        let hover = paint.hover;
        pill = pill
            .role(Role::Button)
            .aria_expanded(parts.open)
            .aria_label(view.pill_text())
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .on_click(move |_, window, cx| toggle(window, cx));
    }
    match (parts.tip.clone(), opens) {
        (Some(tip), _) => pill.tip(tip).into_any_element(),
        (None, true) => pill
            .tip(if parts.open {
                "Hide the details"
            } else {
                "Show the details"
            })
            .into_any_element(),
        (None, false) => pill.into_any_element(),
    }
}

/// What the opened box holds, left-aligned: the whole sentence, then what it
/// names side by side with the buttons bottom right. Fades in behind the
/// spring (`shown`), and measures itself into `measured` so the box can grow
/// to fit.
fn note_box(
    view: &NoteView,
    body: Option<AnyElement>,
    buttons: &[NoteButton],
    paint: &Paint,
    shown: f32,
    measured: Rc<Cell<f32>>,
) -> Div {
    let words = (shown - 0.2).clamp(0., 0.8) / 0.8;
    let below = (shown - 0.35).clamp(0., 0.65) / 0.65;
    let facts = view.facts.iter().enumerate().map(|(i, f)| {
        v_flex()
            .id(("note-fact", i))
            .max_w(px(280.))
            .min_w_0()
            .child(
                div()
                    .text_size(px(10.5))
                    .text_color(paint.faint)
                    .child(f.label.clone()),
            )
            .child(
                div()
                    .text_size(px(size::DETAIL))
                    .line_height(px(17.))
                    .text_color(paint.secondary)
                    .child(f.value.clone()),
            )
    });
    let buttons_row = buttons.iter().enumerate().map(|(i, b)| {
        let face = NoteButtonFace {
            index: i,
            label: b.label,
            tip: b.tip,
            text: paint.label,
            fill: if i == 0 {
                paint.tint.opacity(0.22)
            } else {
                paint.button_fill
            },
            press: b.picker.is_none().then(|| b.press.clone()),
        };
        let Some(picker) = b.picker.clone() else {
            return face.into_any_element();
        };
        // The composer's own picker, under the button (Move to…).
        let opened = b.press.clone();
        // Above it, right-aligned: the newest notes sit just over the
        // composer, with no room below.
        Popover::new(("note-picker", i))
            .anchor(Anchor::BottomRight)
            .on_open_change(move |open, window, cx| {
                if *open {
                    opened(window, cx);
                }
            })
            .trigger(face)
            .content(move |_, window, cx| div().m(gpui_kit::px(-12.)).children(picker(window, cx)))
            .into_any_element()
    });
    let has_below = !view.facts.is_empty() || !buttons.is_empty();
    v_flex()
        .relative()
        .w_full()
        .pt(px(PILL_HEIGHT / 2. + 10.))
        .px(px(20.))
        .pb(px(14.))
        .child(match body {
            // A message: its own words, as a reply's.
            Some(body) => div().opacity(words).child(body),
            None if view.full.is_empty() => div(),
            None => div()
                .opacity(words)
                .text_size(px(size::LABEL))
                .line_height(px(19.))
                .text_color(paint.secondary)
                .child(view.full.clone()),
        })
        .when(has_below, |c| {
            c.child(
                h_flex()
                    .opacity(below)
                    .mt(px(10.))
                    .w_full()
                    .items_end()
                    .gap(px(16.))
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .flex_wrap()
                            .gap_x(px(22.))
                            .gap_y(px(8.))
                            .children(facts),
                    )
                    .child(h_flex().flex_none().gap(px(6.)).children(buttons_row)),
            )
        })
        .child(
            canvas(
                move |bounds, _, _| measured.set(f32::from(bounds.size.height)),
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full(),
        )
}

/// A button in a note's box: the first tinted in the note's colour. With
/// no `press` it's a popover's trigger, which opens it.
#[derive(IntoElement)]
struct NoteButtonFace {
    index: usize,
    label: &'static str,
    tip: &'static str,
    text: Hsla,
    fill: Hsla,
    press: Option<Press>,
}

impl Selectable for NoteButtonFace {
    fn selected(self, _selected: bool) -> Self {
        self
    }
    fn is_selected(&self) -> bool {
        false
    }
}

impl RenderOnce for NoteButtonFace {
    fn render(self, _window: &mut Window, _cx: &mut App) -> impl IntoElement {
        let press = self.press;
        div()
            .id(("note-button", self.index))
            .role(Role::Button)
            .aria_label(self.label)
            .flex_none()
            .px(px(10.))
            .py(px(3.))
            .rounded(px(7.))
            .text_size(px(size::DETAIL))
            .text_color(self.text)
            .bg(self.fill)
            .cursor_pointer()
            .hover(move |s| s.opacity(0.85))
            .when_some(press, |d, press| {
                d.on_click(move |_, window, cx| press(window, cx))
            })
            .tip(self.tip)
            .child(self.label)
            // Found by its label, as a person reads it (a spec's click).
            .test_support()
    }
}
