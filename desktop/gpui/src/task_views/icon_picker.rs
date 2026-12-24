//! Change icon: a small card under a saved view's row in the Tasks left bar,
//! with a search box over the icons it finds (`threadbear_core::view_icons`).
//! A pick is saved at once and closes it. Mike picked this over a grid in the
//! menu and one with emoji and colours (23 Dec 2026).
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::icons;
use crate::shell::SidebarMode;
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::mac_look;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::task_views::TaskView;
use threadbear_core::view_icons::{describe_icon, find_icons};

const COLUMNS: f32 = 8.;
const ROWS: f32 = 6.;
const TILE: f32 = 32.;
const GAP: f32 = 2.;

/// A row of `n` tiles, end to end.
fn tiles_length(n: f32) -> Pixels {
    px(n * TILE + (n - 1.) * GAP)
}

/// The open card.
pub(crate) struct IconPicker {
    /// The view it picks for.
    view: String,
    search: Entity<InputState>,
    scroll: ScrollHandle,
    /// What had the keyboard before it.
    before: Option<FocusHandle>,
    _typed: Subscription,
}

/// Where each view's row was last drawn, by the view's id: the card opens
/// under its own.
pub(crate) type DrawnRows =
    std::rc::Rc<std::cell::RefCell<std::collections::HashMap<String, Bounds<Pixels>>>>;

/// What a view is drawn with: the icon picked for it, or the automatic one
/// when there's none or this version has no drawing of it.
pub(super) fn view_symbol(view: &TaskView) -> &'static str {
    view.icon()
        .and_then(icons::find_bundled)
        .unwrap_or_else(|| view.symbol())
}

impl Threadbear {
    pub(super) fn open_icon_picker(
        &mut self,
        view: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.find_task_view(view).is_none() {
            return;
        }
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search icons"));
        let typed = cx.subscribe_in(
            &search,
            window,
            |this, _, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => {
                    if let Some(picker) = &this.tasks.page.icon_picker {
                        picker.scroll.set_offset(point(px(0.), px(0.)));
                    }
                    cx.notify();
                }
                InputEvent::PressEnter { .. } => this.pick_first_icon(window, cx),
                _ => {}
            },
        );
        let before = window.focused(cx);
        let focus = search.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        crate::web_panels::keyboard_to_app(window);
        self.tasks.page.icon_picker = Some(IconPicker {
            view: view.to_owned(),
            search,
            scroll: ScrollHandle::new(),
            before,
            _typed: typed,
        });
        cx.notify();
    }

    fn close_icon_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.tasks.page.icon_picker.take() else {
            return;
        };
        let focus = picker.search.read(cx).focus_handle(cx);
        crate::sidebar::give_back_focus(&focus, picker.before.as_ref(), window, cx);
        cx.notify();
    }

    /// It goes with the left bar it's under, and with its view.
    pub(crate) fn drop_stray_icon_picker(&mut self) {
        let stray = self.tasks.page.icon_picker.as_ref().is_some_and(|p| {
            self.mode != SidebarMode::Tasks || self.find_task_view(&p.view).is_none()
        });
        if stray {
            self.tasks.page.icon_picker = None;
        }
    }

    /// Return: the first icon found, once something's been typed.
    fn pick_first_icon(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = &self.tasks.page.icon_picker else {
            return;
        };
        let typed = picker.search.read(cx).value();
        if typed.trim().is_empty() {
            return;
        }
        if let Some(name) = find_icons(&typed, icons::list_bundled()).first().copied() {
            self.pick_icon(Some(name), window, cx);
        }
    }

    /// The icon picked, or (None) the automatic one again: saved, and the
    /// card gone.
    fn pick_icon(&mut self, icon: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.tasks.page.icon_picker.as_ref().map(|p| p.view.clone()) else {
            return;
        };
        self.close_icon_picker(window, cx);
        self.write_task_views(
            |list| {
                if let Some(view) = list.iter_mut().find(|v| v.id == id) {
                    view.set_icon(icon);
                }
            },
            cx,
        );
    }

    /// Whether the card's open for this view.
    pub(super) fn has_icon_picker(&self, view: &str) -> bool {
        self.tasks
            .page
            .icon_picker
            .as_ref()
            .is_some_and(|p| p.view == view)
    }

    /// Where the open card is, as `open_menu_at`.
    pub(crate) fn icon_picker_at(&self) -> Option<Point<Pixels>> {
        if self.mode != SidebarMode::Tasks {
            return None;
        }
        let picker = self.tasks.page.icon_picker.as_ref()?;
        let row = *self.tasks.page.drawn_rows.borrow().get(&picker.view)?;
        Some(point(row.left() + px(8.), row.bottom() + px(4.)))
    }

    /// The open card, drawn over the whole window as the menus are
    /// (`render_open_menu`): the left bar would clip it.
    pub(crate) fn render_icon_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let position = self.icon_picker_at()?;
        let picker = self.tasks.page.icon_picker.as_ref()?;
        let picked = self.find_task_view(&picker.view)?.icon();
        let look = mac_look::colors(cx);
        let typed = picker.search.read(cx).value();
        let searching = !typed.trim().is_empty();
        let found = find_icons(&typed, icons::list_bundled());
        let results = if found.is_empty() {
            div()
                .p(px(12.))
                .text_color(style::secondary_text(cx))
                .child(format!("No icon called \u{201C}{}\u{201D}", typed.trim()))
                .into_any_element()
        } else {
            let tiles = found.into_iter().enumerate().map(|(i, name)| {
                self.render_icon_tile(name, picked == Some(name), searching && i == 0, cx)
            });
            h_flex()
                .w(tiles_length(COLUMNS))
                .flex_wrap()
                .gap(px(GAP))
                .children(tiles)
                .into_any_element()
        };
        let search = h_flex()
            .h(px(32.))
            .px(px(10.))
            .gap(px(8.))
            .rounded(px(9.))
            .bg(style::hover_fill(cx))
            .child(
                icons::symbol("magnifyingglass")
                    .with_size(px(14.))
                    .text_color(look.icon),
            )
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&picker.search)
                        .appearance(false)
                        .bordered(false)
                        .pl(px(0.))
                        .text_size(mac_look::TEXT_SIZE),
                ),
            );
        let card = v_flex()
            .id("view-icon-picker")
            .occlude()
            .p(mac_look::PADDING)
            .rounded(mac_look::RADIUS)
            .bg(look.background)
            .text_color(look.label)
            .text_size(mac_look::TEXT_SIZE)
            .border_1()
            .border_color(look.edge)
            .shadow(mac_look::shadow(cx))
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" {
                    this.close_icon_picker(window, cx);
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, window, cx| {
                this.close_icon_picker(window, cx);
            }))
            .child(search)
            .child(
                // As tall for a few icons as for many, so it stays put as
                // words are typed.
                div()
                    .relative()
                    .mt(px(8.))
                    .w(tiles_length(COLUMNS))
                    .h(tiles_length(ROWS))
                    .child(
                        div()
                            .id("view-icon-grid")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&picker.scroll)
                            .child(results),
                    )
                    .child(
                        div()
                            .absolute()
                            .inset_0()
                            .child(div().size_full().vertical_scrollbar(&picker.scroll)),
                    ),
            )
            .when(picked.is_some(), |card| {
                card.child(style::menu::separator(cx)).child(
                    tipped(
                        style::menu::row(
                            "view-icon-automatic",
                            Some(icons::symbol("arrow.uturn.backward")),
                            cx,
                        )
                        .child("Back to automatic"),
                        "Take the icon from what this view shows",
                    )
                    .on_click(cx.listener(
                        |this, _: &ClickEvent, window, cx| {
                            this.pick_icon(None, window, cx);
                        },
                    )),
                )
            });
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

    /// One icon: blue when it's the view's own, washed when Return picks it.
    fn render_icon_tile(
        &self,
        name: &'static str,
        picked: bool,
        first: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let look = mac_look::colors(cx);
        let blue = style::link_text(cx);
        let tile = h_flex()
            .id(SharedString::from(format!("view-icon-{name}")))
            .flex_none()
            .size(px(TILE))
            .justify_center()
            .rounded(px(9.))
            .cursor_pointer()
            .hover(move |s| s.bg(look.highlight))
            .when(first, |s| s.bg(look.highlight))
            .when(picked, |s| s.bg(blue.opacity(0.2)))
            .child(
                icons::symbol(icons::find_bundled(name).unwrap_or(name))
                    .with_size(px(17.))
                    .text_color(if picked { blue } else { look.label }),
            );
        tipped(tile, describe_icon(name))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.pick_icon(Some(name), window, cx);
            }))
            .into_any_element()
    }
}
