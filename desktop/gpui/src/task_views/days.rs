//! The calendar a saved view's Due chip picks its days from, where another
//! chip has its values menu: one day beside quick picks, or the first and
//! last of `between`. It's part of the line's `Pending`, so whatever takes
//! that away (Undo, another view, a list from another device) closes it. A
//! pick saves at once; a first day alone never does.
use super::{ChipRef, ViewAction};
use crate::app::Threadbear;
use crate::due_calendar::{self, Foot, RangeClick};
use crate::shell::SidebarMode;
use crate::style::px;
use gpui_kit::component::calendar::{CalendarState, Date};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::task_capture::NaiveDate;
use threadbear_core::task_views::{write_day, Condition, Join, Op};

/// The open calendar.
pub(super) struct DayPicker {
    pub(super) chip: ChipRef,
    /// The op it picks for, which the chip shows but may not be saved with.
    op: Op,
    state: Entity<CalendarState>,
    /// `between`'s first day, once there is one.
    first: Option<NaiveDate>,
    position: Point<Pixels>,
    /// `Pending::menu` as it opened, when the chip isn't saved as it shows:
    /// closed with the count the same, what's pending goes.
    ends: Option<u64>,
    /// What had the keyboard before it.
    before: Option<FocusHandle>,
    /// The mouse went down outside it, and is still down.
    pressed_out: bool,
    _picked: Subscription,
}

impl Threadbear {
    pub(super) fn open_day_picker(
        &mut self,
        chip: ChipRef,
        op: Op,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let unsaved = self.is_chip_unsaved(chip);
        if unsaved {
            self.keep_pending();
        }
        self.close_day_picker(window, cx);
        let ends = unsaved.then_some(self.tasks.page.pending.menu);
        let saved = self
            .find_chip(chip)
            .and_then(|c| c.days().map(|days| (c.op, days)));
        let mut first = None;
        let state = if op == Op::Between {
            let (start, end) = match saved {
                Some((Op::Between, (start, end))) => (Some(start), Some(end)),
                // One day going to between is the first of the two.
                Some((_, (day, _))) => {
                    first = Some(day);
                    (first, None)
                }
                None => (None, None),
            };
            due_calendar::new_range_state(start, end, window, cx)
        } else {
            due_calendar::new_state(saved.map(|(_, (day, _))| day), window, cx)
        };
        let picked = if op == Op::Between {
            // Watched, not listened to: the month says nothing of a first
            // click, or of a second on an earlier day.
            cx.observe_in(&state, window, |this, state, window, cx| {
                let now = state.read(cx).date();
                this.click_range(now, window, cx);
            })
        } else {
            cx.subscribe_in(&state, window, |this, _, ev, window, cx| {
                if let Some(day) = due_calendar::picked_day(ev) {
                    this.pick_days(day, day, window, cx);
                }
            })
        };
        let before = window.focused(cx);
        let focus = state.read(cx).focus_handle.clone();
        window.focus(&focus, cx);
        crate::web_panels::keyboard_to_app(window);
        if let Some(pending) = self.pending_mut() {
            pending.closed = Default::default();
            pending.days = Some(DayPicker {
                chip,
                op,
                state,
                first,
                position,
                ends,
                before,
                pressed_out: false,
                _picked: picked,
            });
        }
        cx.notify();
    }

    fn click_range(&mut self, now: Date, window: &mut Window, cx: &mut Context<Self>) {
        let Some(days) = self.tasks.page.pending.days.as_mut() else {
            return;
        };
        match due_calendar::read_range_click(days.first, now) {
            // One `pick_days` would refuse: as if it wasn't clicked.
            Some(RangeClick::First(day)) if write_day(day).is_none() => {
                let state = days.state.clone();
                state.update(cx, |state, cx| {
                    state.set_date(Date::Range(None, None), window, cx);
                });
            }
            Some(RangeClick::First(day)) => {
                days.first = Some(day);
                cx.notify();
            }
            Some(RangeClick::Both(a, b)) => self.pick_days(a, b, window, cx),
            None => {}
        }
    }

    /// The days picked: saved on the chip as one change, and the calendar
    /// gone.
    fn pick_days(
        &mut self,
        a: NaiveDate,
        b: NaiveDate,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The month pages on past the years a day can be written in.
        if write_day(a).is_none() || write_day(b).is_none() {
            return;
        }
        let Some(DayPicker {
            chip, op, position, ..
        }) = self.tasks.page.pending.days
        else {
            return;
        };
        self.keep_pending();
        self.close_day_picker(window, cx);
        if chip == ChipRef::Dashed {
            let Some(dashed) = self.find_pending().and_then(|p| p.chip) else {
                return;
            };
            let mut c = Condition::new(dashed.field, op, Vec::new());
            c.set_days(op, a, b);
            self.finish_chip(c, dashed.place, position, window, cx);
            return;
        }
        let Some(mut c) = self.find_chip(chip) else {
            return;
        };
        c.set_days(op, a, b);
        if let Some(pending) = self.pending_mut() {
            pending.op = None;
        }
        self.put_chip(chip, c, cx);
        cx.notify();
    }

    /// Closed with nothing picked: a chip that isn't saved as it shows goes
    /// back to how it was, or goes.
    pub(super) fn close_day_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(days) = self.tasks.page.pending.days.take() else {
            return;
        };
        let focus = days.state.read(cx).focus_handle.clone();
        crate::sidebar::give_back_focus(&focus, days.before.as_ref(), window, cx);
        self.end_days(&days);
        cx.notify();
    }

    /// A menu or calendar opening on `chip`: a calendar on another one
    /// closes, and takes what it left unfinished.
    pub(super) fn close_other_day_picker(
        &mut self,
        chip: ChipRef,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.has_day_picker(chip) {
            self.close_day_picker(window, cx);
        }
    }

    /// What its closing with nothing picked ends.
    pub(super) fn end_days(&mut self, days: &DayPicker) {
        let pending = &mut self.tasks.page.pending;
        if days.ends == Some(pending.menu) {
            pending.close_unfinished();
        }
    }

    /// The main panel moved on from the Tasks page by the keyboard, say:
    /// the calendar isn't there when it comes back.
    pub(crate) fn drop_day_picker_off_page(&mut self) {
        if self.home_page() == Some(SidebarMode::Tasks) {
            return;
        }
        if let Some(days) = self.tasks.page.pending.days.take() {
            self.end_days(&days);
        }
    }

    pub(super) fn has_day_picker(&self, chip: ChipRef) -> bool {
        self.find_pending()
            .and_then(|p| p.days.as_ref())
            .is_some_and(|d| d.chip == chip)
    }

    /// Where the open calendar is, as `open_menu_at`.
    pub(crate) fn day_picker_at(&self) -> Option<Point<Pixels>> {
        if self.home_page() != Some(SidebarMode::Tasks) {
            return None;
        }
        let days = self.find_pending()?.days.as_ref()?;
        // Where the menu it came from was, till its chip's been drawn.
        Some(self.under_chip(days.chip).unwrap_or(days.position))
    }

    /// The first day a chip going to `between` has, with its last still to
    /// pick.
    pub(super) fn find_first_day(&self, chip: ChipRef) -> Option<NaiveDate> {
        if self.has_day_picker(chip) {
            return self.find_pending()?.days.as_ref()?.first;
        }
        if self.find_pending_op(chip) != Some(Op::Between) {
            return None;
        }
        self.find_chip(chip)?.days().map(|(first, _)| first)
    }

    /// The open calendar's card, drawn over the page.
    pub(super) fn render_day_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let position = self.day_picker_at()?;
        let days = self.find_pending()?.days.as_ref()?;
        let foot = self.day_picker_foot(days.chip, cx);
        let card = if days.op == Op::Between {
            due_calendar::range_card(&days.state, days.first, foot, cx)
        } else {
            let me = cx.entity().downgrade();
            due_calendar::day_card(
                &days.state,
                days.state.read(cx).date().start(),
                move |day, window, cx| {
                    me.update(cx, |this, cx| this.pick_days(day, day, window, cx))
                        .ok();
                },
                foot,
                cx,
            )
        };
        let opened = days.state.entity_id();
        let key = super::chip_key(days.chip);
        let card = div()
            .id("view-day-picker")
            .occlude()
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" {
                    this.close_day_picker(window, cx);
                    cx.stop_propagation();
                }
            }))
            // A press outside closes it, but only once it's let go:
            // closing can put the chip's words back, and move what was
            // pressed (Undo) from under the pointer before its click.
            .on_mouse_down_out(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                if ev.button != MouseButton::Left {
                    this.close_day_picker(window, cx);
                } else if let Some(days) = this.tasks.page.pending.days.as_mut() {
                    days.pressed_out = true;
                }
            }))
            .capture_any_mouse_up(cx.listener({
                let key = key.clone();
                move |this, _: &MouseUpEvent, window, cx| {
                    this.let_go_outside(&key, opened, window, cx);
                }
            }))
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(move |this, _: &MouseUpEvent, window, cx| {
                    this.let_go_outside(&key, opened, window, cx);
                }),
            )
            .child(card);
        Some(
            deferred(
                anchored()
                    .position(position)
                    .snap_to_window_with_margin(px(8.))
                    .child(card),
            )
            .with_priority(1)
            .into_any_element(),
        )
    }

    /// The mouse let go, after a press outside the calendar `opened`: it
    /// closes after that click has reached what it's on, which may have
    /// closed it already, or kept what's pending for a menu of its own.
    fn let_go_outside(
        &mut self,
        chip: &str,
        opened: EntityId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let pending = &mut self.tasks.page.pending;
        let open = move |days: &DayPicker| days.pressed_out && days.state.entity_id() == opened;
        if !pending.days.as_ref().is_some_and(open) {
            return;
        }
        pending.closed.note(chip);
        cx.defer_in(window, move |this, window, cx| {
            if this.tasks.page.pending.days.as_ref().is_some_and(open) {
                this.close_day_picker(window, cx);
            }
        });
    }

    /// The chip's Or… (And… on an "or" line), when its values menu would
    /// have it.
    fn day_picker_foot(&self, chip: ChipRef, cx: &mut Context<Self>) -> Option<Foot> {
        let ChipRef::Saved(at) = chip else {
            return None;
        };
        if self.is_chip_unsaved(chip) {
            return None;
        }
        let join = self.find_choice_join(at)?;
        Some(Foot {
            label: super::choice_word(join),
            tip: match join {
                Join::Or => "Also show tasks that match another condition",
                Join::And => "Only show tasks that match another condition too",
            },
            on_click: Box::new(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                this.close_day_picker(window, cx);
                let rows = this.add_choice_menu(|c| ViewAction::AddChoice(at, c));
                this.open_line_menu(rows, ev.position(), window, cx);
            })),
        })
    }
}
