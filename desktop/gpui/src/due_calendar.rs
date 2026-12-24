//! Picking a due date from a calendar: the task drawer's Due date opens quick
//! picks beside a month (`card`), and the New task box's Due menu shows the
//! same month beside its rows. A saved view's Due chip picks its day from
//! the same card (`day_card`), or two from the month alone (`range_card`).
//! Weeks start on Monday.
use crate::style::{self, px};
use gpui_kit::base::{Calendar as BaseCalendar, CalendarItemKind as Kind, TestSupportExt as _};
use gpui_kit::component::calendar::{Calendar, CalendarEvent, CalendarState, Date};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::time::{Duration, Instant};
use threadbear_core::chrono::Weekday;
use threadbear_core::task_capture::{today, DuePreset, NaiveDate};
use threadbear_core::task_views::day_label;

/// How long after a click outside closed a picker its own chip's click is
/// taken as that same click, not a new open.
const REOPEN_GRACE: Duration = Duration::from_millis(400);

/// A month to pick from, showing `due` (or this month when there's none).
pub(crate) fn new_state(
    due: Option<NaiveDate>,
    window: &mut Window,
    cx: &mut App,
) -> Entity<CalendarState> {
    state_on(Date::Single(due), window, cx)
}

/// A month to pick two days from, showing the ones there are: both, only the
/// first, or neither.
pub(crate) fn new_range_state(
    first: Option<NaiveDate>,
    last: Option<NaiveDate>,
    window: &mut Window,
    cx: &mut App,
) -> Entity<CalendarState> {
    state_on(Date::Range(first, last), window, cx)
}

fn state_on(date: Date, window: &mut Window, cx: &mut App) -> Entity<CalendarState> {
    cx.new(|cx| {
        let mut state = CalendarState::new(window, cx);
        state.set_date(date, window, cx);
        state
    })
}

/// The month itself, Monday first.
pub(crate) fn month(state: &Entity<CalendarState>) -> Calendar {
    Calendar::new(state).first_day_of_week(Weekday::Mon)
}

/// The month with the days between its two in a tint of their colour. The
/// kit's own fills them with the theme's hover grey, which on a card can
/// hardly be seen, and lets nothing restyle a day; the rest here is as it
/// draws them.
fn range_month(state: &Entity<CalendarState>) -> BaseCalendar {
    BaseCalendar::new(("range-calendar", state.entity_id()), state)
        .first_day_of_week(Weekday::Mon)
        .label(|kind, value| match kind {
            Kind::Previous => "‹".into(),
            Kind::Next => "›".into(),
            Kind::Month | Kind::MonthToggle => MONTHS[(value - 1).rem_euclid(12) as usize].into(),
            Kind::Weekday => {
                ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"][value.rem_euclid(7) as usize].into()
            }
            _ => value.to_string().into(),
        })
        .item(|item, day, _, cx| {
            let theme = cx.theme();
            let kind = day.kind();
            let item = match kind {
                Kind::Previous => item
                    .clear_children()
                    .child(crate::icons::symbol("chevron.left").with_size(px(12.))),
                Kind::Next => item
                    .clear_children()
                    .child(crate::icons::symbol("chevron.right").with_size(px(12.))),
                _ => item,
            };
            let between = day.is_in_range() && !day.is_active();
            let item = item
                .flex()
                .items_center()
                .justify_center()
                .h(px(32.))
                .map(|el| match kind {
                    Kind::Month | Kind::Year => el.w_full(),
                    Kind::MonthToggle | Kind::YearToggle => {
                        el.px(px(8.)).font_weight(FontWeight::MEDIUM)
                    }
                    _ => el.w(px(32.)),
                })
                .map(|el| match kind {
                    Kind::Weekday | Kind::Month => el.text_xs(),
                    _ => el.text_sm(),
                })
                .when(!between, |el| el.rounded(theme.radius))
                .when(day.is_muted(), |el| el.text_color(theme.muted_foreground))
                .when(day.is_today(), |el| {
                    el.font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::link_text(cx))
                })
                .when(between, |el| el.bg(theme.primary.opacity(0.25)));
            if day.is_active() {
                item.bg(theme.primary).text_color(theme.primary_foreground)
            } else if kind == Kind::Weekday {
                item
            } else {
                let hover = style::hover_fill(cx);
                item.cursor_pointer()
                    .when(!between, |el| el.hover(move |s| s.bg(hover)))
            }
            .into_any_element()
        })
        .w(px(248.))
        .p(px(12.))
        .gap(px(2.))
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// The day a calendar event picked.
pub(crate) fn picked_day(event: &CalendarEvent) -> Option<NaiveDate> {
    match event {
        CalendarEvent::Selected(date) => date.start(),
    }
}

/// What a click on a range's month came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RangeClick {
    First(NaiveDate),
    /// Both days, in either order.
    Both(NaiveDate, NaiveDate),
}

/// Reads a range's month after it changed, `first` being the day clicked
/// before, if one was. The month says nothing on a first click, and starts
/// again when the second is the earlier day: here that's the range's other
/// end. None when no day was clicked (another month shown).
pub(crate) fn read_range_click(first: Option<NaiveDate>, now: Date) -> Option<RangeClick> {
    match (first, now) {
        (None, Date::Range(Some(a), None)) => Some(RangeClick::First(a)),
        (Some(first), Date::Range(Some(a), None)) if a != first => Some(RangeClick::Both(first, a)),
        (Some(_), Date::Range(Some(a), Some(b))) => Some(RangeClick::Both(a, b)),
        _ => None,
    }
}

/// The task drawer's open picker: which task it's for and its month.
pub(crate) struct DuePicker {
    pub(crate) task_id: String,
    pub(crate) state: Entity<CalendarState>,
    pub(crate) _picked: Subscription,
}

/// When a click outside last closed a picker, and which one: its task's id
/// in the drawer, its chip on a saved view.
#[derive(Default)]
pub(crate) struct ClosedOutside(Option<(String, Instant)>);

impl ClosedOutside {
    pub(crate) fn note(&mut self, id: &str) {
        self.0 = Some((id.to_owned(), Instant::now()));
    }

    /// The click that closed it was on its own chip.
    pub(crate) fn just_closed(&mut self, id: &str) -> bool {
        let hit = self
            .0
            .as_ref()
            .is_some_and(|(on, at)| on == id && at.elapsed() < REOPEN_GRACE);
        self.0 = None;
        hit
    }
}

/// A row of a card: its words, and dimmer ones at its end.
fn row(id: SharedString, label: String, hint: Option<String>, on: bool, cx: &App) -> Stateful<Div> {
    let hover = style::hover_fill(cx);
    let faint = style::faint_text(cx);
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
}

/// A quick pick per `DuePreset`, each with its date as `say` puts it, the
/// current one filled in.
fn quick_picks(
    current: Option<NaiveDate>,
    say: impl Fn(NaiveDate) -> String,
    tip: impl Fn(&str) -> String,
    on_pick: impl Fn(NaiveDate, &mut Window, &mut App) + Clone + 'static,
    cx: &App,
) -> Div {
    let now = today();
    let mut picks = v_flex().gap(px(1.));
    for preset in DuePreset::ALL {
        let day = preset.date(now);
        let pick = on_pick.clone();
        picks = picks.child(
            crate::highlights::tipped(
                row(
                    format!("due-pick-{}", preset.label()).into(),
                    preset.label().to_owned(),
                    Some(say(day)),
                    current == Some(day),
                    cx,
                ),
                tip(&preset.label().to_lowercase()),
            )
            .on_click(move |_: &ClickEvent, window, cx| pick(day, window, cx)),
        );
    }
    picks
}

/// Quick picks beside the month.
fn picks_and_month(picks: Div, state: &Entity<CalendarState>, cx: &App) -> Div {
    h_flex()
        .items_start()
        .gap(px(8.))
        .child(
            picks
                .pr(px(8.))
                .border_r_1()
                .border_color(style::card_border(cx)),
        )
        .child(div().w(px(248.)).child(month(state)))
}

fn line(cx: &App) -> Div {
    div().my(px(4.)).h(px(1.)).bg(style::card_border(cx))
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
    let pick = on_pick.clone();
    let mut picks = quick_picks(
        current,
        |day| day.format("%a %-d").to_string(),
        |preset| format!("Due {preset}"),
        move |day, window, cx| pick(Some(day), window, cx),
        cx,
    )
    .w(px(170.));
    if current.is_some() {
        picks = picks.child(line(cx)).child(
            crate::highlights::tipped(
                row("due-pick-none".into(), "No date".into(), None, false, cx)
                    .text_color(style::faint_text(cx)),
                "Clear the due date",
            )
            .on_click(move |_: &ClickEvent, window, cx| on_pick(None, window, cx)),
        );
    }
    crate::chips::card_frame(cx)
        .p(px(8.))
        .child(picks_and_month(picks, state, cx))
        .into_any_element()
}

/// The last row of a view chip's calendar: its words, its tooltip and what
/// a click does.
pub(crate) struct Foot {
    pub(crate) label: &'static str,
    pub(crate) tip: &'static str,
    pub(crate) on_click: Box<dyn Fn(&ClickEvent, &mut Window, &mut App)>,
}

fn framed(body: Div, foot: Option<Foot>, cx: &App) -> AnyElement {
    crate::chips::card_frame(cx)
        .p(px(8.))
        .child(body)
        .children(foot.map(|foot| {
            v_flex().child(line(cx)).child(
                crate::highlights::tipped(
                    row("due-pick-foot".into(), foot.label.into(), None, false, cx)
                        .child(crate::icons::symbol("plus").with_size(px(12.))),
                    foot.tip,
                )
                .on_click(foot.on_click),
            )
        }))
        .into_any_element()
}

/// A saved view's day: the quick picks, each with the date it keeps, beside
/// the month. No row to clear it, as the chip's Is empty says that.
pub(crate) fn day_card(
    state: &Entity<CalendarState>,
    current: Option<NaiveDate>,
    on_pick: impl Fn(NaiveDate, &mut Window, &mut App) + Clone + 'static,
    foot: Option<Foot>,
    cx: &App,
) -> AnyElement {
    let now = today();
    let picks = quick_picks(
        current,
        |day| day_label(day, now),
        |preset| format!("Pick the date for {preset}"),
        on_pick,
        cx,
    )
    .w(px(200.));
    framed(picks_and_month(picks, state, cx), foot, cx)
}

/// A saved view's two days: the month under a line saying what to click.
pub(crate) fn range_card(
    state: &Entity<CalendarState>,
    first: Option<NaiveDate>,
    foot: Option<Foot>,
    cx: &App,
) -> AnyElement {
    let said = if first.is_some() {
        "Pick the last day"
    } else {
        "Pick the first day"
    };
    let body = v_flex()
        .w(px(248.))
        .gap(px(6.))
        .child(
            crate::a11y::A11yRole::a11y_role(
                div().id("due-pick-says").test_support(),
                Role::GenericContainer,
            )
            .aria_label(said)
            .px(px(8.))
            .pt(px(2.))
            .text_size(px(style::size::SMALL))
            .text_color(style::secondary_text(cx))
            .child(said),
        )
        .child(range_month(state));
    framed(body, foot, cx)
}

#[cfg(test)]
mod tests {
    use super::{read_range_click, Date, NaiveDate, RangeClick};

    #[test]
    fn a_range_takes_its_two_days_in_either_order() {
        let day = |d: u32| NaiveDate::from_ymd_opt(2026, 12, d).unwrap();
        let one = |d: u32| Date::Range(Some(day(d)), None);
        let both = |a: u32, b: u32| Date::Range(Some(day(a)), Some(day(b)));
        // Another month shown, or the saved days as it opened: no click.
        assert_eq!(read_range_click(None, Date::Range(None, None)), None);
        assert_eq!(read_range_click(None, both(3, 9)), None);
        assert_eq!(read_range_click(Some(day(5)), one(5)), None);
        assert_eq!(
            read_range_click(None, one(5)),
            Some(RangeClick::First(day(5)))
        );
        assert_eq!(
            read_range_click(Some(day(5)), both(5, 9)),
            Some(RangeClick::Both(day(5), day(9)))
        );
        // The month starts over on an earlier day; the pick is done.
        assert_eq!(
            read_range_click(Some(day(5)), one(2)),
            Some(RangeClick::Both(day(5), day(2)))
        );
        assert_eq!(
            read_range_click(Some(day(5)), both(5, 5)),
            Some(RangeClick::Both(day(5), day(5)))
        );
    }
}
