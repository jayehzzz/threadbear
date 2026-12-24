// The sheet a plugin's blue button brings up: what it will be able to do,
// asked once, in Threadbear's own words (core's `Sheet`; docs/protocol/plugins.md,
// "Limited and Full access"). Mike picked it over a page with it all on, and
// over a box at the side (review 3dfe8f7f, 23 Dec 2026).
//
// What's on it is kept as it was when it came up. If anything it says has
// changed by the time you press yes, nothing is allowed and the page says so:
// you only ever agree to what you were reading. The runner checks the version
// again too.
//
// A list too long for the sheet is read to its end first: till then the button
// that says yes says "See the rest" and moves it down.
use super::{blue_button, look};
use crate::app::Threadbear;
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::component::dialog::DialogEntrance;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, StyledExt as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::plugins_page::{Page, Pick, Sheet, Tile};

const CANCEL_TIP: &str = "Leave it as it is";
const REST_TIP: &str = "There's more it can do further down";
const CHANGED: &str = "It changed while you were reading, so nothing was done. Look at it again.";

/// The one that's up. No `pick`: it asks about all the suggested ones.
pub(super) struct Up {
    pub(super) pick: Option<Pick>,
    pub(super) sheet: Sheet,
}

struct PluginSheet {
    app: WeakEntity<Threadbear>,
    sheet: Sheet,
    tile: Tile,
    scroll: ScrollHandle,
    /// It's been drawn, so how long the list is is known.
    drawn: bool,
    /// The end of the list has been on show.
    read: bool,
}

impl PluginSheet {
    /// How much of the list is still below.
    fn below(&self) -> Pixels {
        self.scroll.max_offset().y + self.scroll.offset().y
    }

    /// The blue button: yes, once the end's been drawn. Till then it only
    /// moves down, however fast it's pressed.
    fn press(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.read {
            let at = self.scroll.offset();
            let page = (self.scroll.bounds().size.height - px(40.)).max(px(40.));
            let to = (at.y - page).max(-self.scroll.max_offset().y);
            self.scroll.set_offset(point(at.x, to));
            return cx.notify();
        }
        let app = self.app.clone();
        // Not from inside this view's own update: the answer takes it down.
        window.defer(cx, move |window, cx| {
            app.update(cx, |app, cx| app.answer_plugin_sheet(true, window, cx))
                .ok();
        });
    }
}

impl Threadbear {
    /// The page's blue button: the sheet, or for one with nothing to agree to
    /// (a Full access suggestion, which is only added) what it does.
    pub(super) fn press_plugin_button(
        &mut self,
        pick: Pick,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((of, detail)) = self.plugins_page.detail().filter(|(of, _)| *of == pick) else {
            return;
        };
        let Some(sheet) = detail.sheet else {
            return self.press_plugin_main(of, cx);
        };
        self.ask_plugin_sheet(Some(of), sheet, detail.tile, window, cx);
    }

    /// Turn on all, beside Suggested.
    pub(super) fn press_turn_on_all(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(sheet) = self.plugins_page.together() {
            self.ask_plugin_sheet(None, sheet, Page::default().tile(), window, cx);
        }
    }

    fn ask_plugin_sheet(
        &mut self,
        pick: Option<Pick>,
        sheet: Sheet,
        tile: Tile,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if window.has_active_dialog(cx) {
            return;
        }
        // One for want of a project still says what to send (press_plugin_main).
        self.plugins_page.refusal = (self.plugins_page.refusal.take()).filter(|r| r.about_place);
        self.plugins_page.sheet = Some(Up {
            pick,
            sheet: sheet.clone(),
        });
        // The blue button's own tooltip would come up over the list.
        crate::tips::cover(Some(vec![
            CANCEL_TIP.into(),
            REST_TIP.into(),
            sheet.confirm_tip.clone().into(),
        ]));
        let app = cx.entity().downgrade();
        let view = cx.new(|_| PluginSheet {
            app: app.clone(),
            sheet,
            tile,
            scroll: ScrollHandle::new(),
            drawn: false,
            read: false,
        });
        window.open_dialog(cx, move |dialog, _, cx| {
            let app = app.clone();
            dialog
                .w(px(420.))
                .centered()
                .entrance(DialogEntrance::FadeSlide)
                .p(px(22.))
                .bg(cx.theme().popover)
                .border_1()
                .border_color(style::card_border(cx))
                .rounded(px(14.))
                .close_button(false)
                // The second press of a double click lands out here.
                .overlay_closable(false)
                .child(view.clone())
                // Return never says yes: that's a press of the button.
                .on_ok(|_, _, _| false)
                // Escape.
                .on_close(move |_, _, cx| {
                    app.update(cx, |app, cx| {
                        app.plugins_page.take_sheet();
                        cx.notify();
                    })
                    .ok();
                })
        });
        crate::web_panels::keyboard_to_app(window);
        cx.notify();
    }

    /// Takes the sheet down, and with `yes` does what it asked, if that's
    /// still what it would ask.
    fn answer_plugin_sheet(&mut self, yes: bool, window: &mut Window, cx: &mut Context<Self>) {
        window.close_dialog(cx);
        let Some(up) = self.plugins_page.take_sheet() else {
            return;
        };
        cx.notify();
        if !yes {
            return;
        }
        if self.plugins_page.still_asks(&up) {
            match up.pick {
                Some(pick) => self.press_plugin_main(pick, cx),
                None => self.turn_on_all(cx),
            }
        } else {
            self.plugins_page.refusal = Some(super::Refusal {
                pick: up.pick,
                message: CHANGED.to_owned(),
                about_place: false,
            });
        }
    }
}

impl Render for PluginSheet {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.drawn {
            self.read |= self.below() <= px(2.);
        } else {
            self.drawn = true;
            let me = cx.entity().downgrade();
            window.on_next_frame(move |_, cx| {
                me.update(cx, |_, cx| cx.notify()).ok();
            });
        }
        let more = !self.read && self.below() > px(2.);
        let s = &self.sheet;
        // The buttons stay in view however much it can do.
        let most = (window.viewport_size().height - px(300.)).max(px(160.));
        let list = v_flex()
            .gap(px(12.))
            .children(s.full.as_ref().map(|why| look::full_access_box(why, cx)))
            .children(s.sections.iter().map(|x| look::section(x, cx)))
            .children(s.cannot.map(|words| look::cannot_line(words, &s.notes, cx)));
        let app = self.app.clone();
        let cancel = move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
            app.update(cx, |app, cx| app.answer_plugin_sheet(false, window, cx))
                .ok();
        };
        let (yes, yes_tip) = if more {
            ("See the rest", REST_TIP.to_owned())
        } else {
            (s.confirm, s.confirm_tip.clone())
        };
        v_flex()
            .gap(px(12.))
            .text_color(style::label_text(cx))
            .child(look::tile(&self.tile, 44.))
            .child(
                v_flex()
                    .gap(px(2.))
                    .child(
                        div()
                            .text_size(px(16.))
                            .line_height(px(22.))
                            .font_semibold()
                            .child(s.title.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .line_height(px(17.))
                            .text_color(style::secondary_text(cx))
                            .child(s.from.clone()),
                    ),
            )
            .child(
                div()
                    .relative()
                    .child(
                        div()
                            .id("plugin-sheet-list")
                            .max_h(most)
                            .overflow_y_scroll()
                            .track_scroll(&self.scroll)
                            .child(list),
                    )
                    .child(
                        div()
                            .id("plugin-sheet-bar")
                            .absolute()
                            .inset_0()
                            .child(div().size_full().vertical_scrollbar(&self.scroll)),
                    ),
            )
            .child(
                h_flex()
                    .justify_end()
                    .gap(px(8.))
                    .pt(px(4.))
                    .child(
                        PushButton::new("plugin-sheet-cancel", "Cancel", CANCEL_TIP)
                            .render(cx, cancel),
                    )
                    .child(
                        blue_button("plugin-sheet-yes", yes_tip, true, false, cx)
                            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                                this.press(window, cx);
                            }))
                            .child(yes),
                    ),
            )
    }
}
