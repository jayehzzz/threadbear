//! Picking a due date from a calendar: the task drawer's Due date opens quick
//! picks beside a month (`card`), and the New task box's Due menu shows the
//! same month beside its rows. Weeks start on Monday.
use crate::style::{self, px};
use gpui_kit::component::calendar::{Calendar, CalendarEvent, CalendarState, Date};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::time::{Duration, Instant};
use threadbear_core::chrono::Weekday;
use threadbear_core::task_capture::{today, DuePreset, NaiveDate};

/// How long after a click outside closed a picker its own chip's click is
/// taken as that same click, not a new open.
const REOPEN_GRACE: Duration = Duration::from_millis(400);

/// A month to pick from, showing `due` (or this month when there's none).
pub(crate) fn new_state(
    due: Option<NaiveDate>,
    window: &mut Window,
    cx: &mut App,
) -> Entity<CalendarState> {
    cx.new(|cx| {
        let mut state = CalendarState::new(window, cx);
        state.set_date(Date::Single(due), window, cx);
        state
    })
}

/// The month itself, Monday first.
pub(crate) fn month(state: &Entity<CalendarState>) -> Calendar {
    Calendar::new(state).first_day_of_week(Weekday::Mon)
}

/// The day a calendar event picked.
pub(crate) fn picked_day(event: &CalendarEvent) -> Option<NaiveDate> {
    match event {
        CalendarEvent::Selected(date) => date.start(),
    }
}

/// The task drawer's open picker: which task it's for and its month.
pub(crate) struct DuePicker {
    pub(crate) task_id: String,
    pub(crate) state: Entity<CalendarState>,
    pub(crate) _picked: Subscription,
}

/// When a click outside last closed the drawer's picker, and for which task.
#[derive(Default)]
pub(crate) struct ClosedOutside(Option<(String, Instant)>);

impl ClosedOutside {
    pub(crate) fn note(&mut self, task_id: &str) {
        self.0 = Some((task_id.to_owned(), Instant::now()));
    }

    /// The click that closed it was on this task's own chip.
    pub(crate) fn just_closed(&mut self, task_id: &str) -> bool {
        let hit = self
            .0
            .as_ref()
            .is_some_and(|(id, at)| id == task_id && at.elapsed() < REOPEN_GRACE);
        self.0 = None;
        hit
    }
}

/// The drawer's card: a quick pick per `DuePreset` with its date, No date
/// when one is set, and the month. `on_pick` gets the chosen day, or None
/// to clear it.
pub(crate) fn card(
    state: &Entity<CalendarState>,
    current: Option<NaiveDate>,
    on_pick: impl Fn(Option<NaiveDate>, &mut Window, &mut App) + Clone + 'static,
    cx: &App,
) -> AnyElement {
    let now = today();
    let hover = style::hover_fill(cx);
    let faint = style::faint_text(cx);
    let row = |id: SharedString, label: String, hint: Option<String>, on: bool, cx: &App| {
        h_flex()
            .id(id)
            .role(Role::Button)
            .justify_between()
            .gap(px(12.))
            .px(px(8.))
            .py(px(5.))
            .rounded(px(5.))
            .cursor_pointer()
            .text_size(px(style::size::SMALL))
            .when(on, |el| el.bg(style::chip_fill(cx)))
            .hover(move |s| s.bg(hover))
            .child(label)
            .children(hint.map(|h| div().text_color(faint).child(h)))
    };
    let mut picks = v_flex().w(px(170.)).gap(px(1.));
    for preset in DuePreset::ALL {
        let day = preset.date(now);
        let pick = on_pick.clone();
        picks = picks.child(
            crate::highlights::tipped(
                row(
                    format!("due-pick-{}", preset.label()).into(),
                    preset.label().to_owned(),
                    Some(day.format("%a %-d").to_string()),
                    current == Some(day),
                    cx,
                ),
                format!("Due {}", preset.label().to_lowercase()),
            )
            .on_click(move |_: &ClickEvent, window, cx| pick(Some(day), window, cx)),
        );
    }
    if current.is_some() {
        let pick = on_pick;
        picks = picks
            .child(div().my(px(4.)).h(px(1.)).bg(style::card_border(cx)))
            .child(
                crate::highlights::tipped(
                    row("due-pick-none".into(), "No date".into(), None, false, cx)
                        .text_color(faint),
                    "Clear the due date",
                )
                .on_click(move |_: &ClickEvent, window, cx| pick(None, window, cx)),
            );
    }
    crate::chips::card_frame(cx)
        .p(px(8.))
        .child(
            h_flex()
                .items_start()
                .gap(px(8.))
                .child(
                    picks
                        .pr(px(8.))
                        .border_r_1()
                        .border_color(style::card_border(cx)),
                )
                .child(div().w(px(240.)).child(month(state))),
        )
        .into_any_element()
}
