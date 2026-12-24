// The : emoji list over the message box, Message Bear's: ":hea" lists what it
// could be, Return, Tab or a click puts the emoji in, Esc leaves the name as
// words, and ":tada:" swaps itself. Its rules are in threadbear_core::emoji;
// its keys come from the box, after the slash palette's and the # picker's
// (slash_palette.rs, `palette_key`).
use crate::composer::Composer;
use crate::prefs;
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
use threadbear_core::emoji::{self, Emoji, Swap};
use threadbear_core::slash::PaletteKey;
use threadbear_core::thread_mentions::{self as mentions, PickerState, Typed};

/// The list's width: an emoji and a name, so it needn't be the box's.
const WIDTH: f32 = 300.;

/// What the composer keeps for its emoji list.
#[derive(Default)]
pub(crate) struct EmojiPicker {
    /// The row the arrows are on.
    picker: PickerState,
    /// Where the ":name" Esc was pressed on starts: that one stays words
    /// however it's carried on, until the words change with the
    /// cursor somewhere else.
    dismissed: Option<usize>,
    /// The box's words at the last change, to tell a colon just typed.
    last: SharedString,
    scroll: ScrollHandle,
}

impl Composer {
    /// The ":name" before the cursor and the emoji it could be, while the
    /// list is open.
    fn emoji_picker_open(&self, cx: &App) -> Option<(Typed, Vec<Emoji>)> {
        let state = self.input.read(cx);
        if !state.selected_range().is_empty() {
            return None;
        }
        let typed = emoji::typed(&state.value(), state.cursor())?;
        if self.emoji_picker.dismissed == Some(typed.start) {
            return None;
        }
        let app = self.app.upgrade()?;
        let found = emoji::matches(&typed.query, &app.read(cx).new_thread.prefs.emoji_picks);
        (!found.is_empty()).then_some((typed, found))
    }

    /// After every change to the box, before spelling looks at the word a
    /// closing colon ends: the first match is the pick again, and a name just
    /// closed becomes its emoji.
    pub(crate) fn emoji_picker_text_changed(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (text, cursor, selecting) = {
            let state = self.input.read(cx);
            let selecting = !state.selected_range().is_empty();
            (state.value(), state.cursor(), selecting)
        };
        let old = std::mem::replace(&mut self.emoji_picker.last, text.clone());
        self.emoji_picker.picker = PickerState::default();
        let dismissed = self.emoji_picker.dismissed;
        if !selecting {
            let swap = emoji::closed(&old, &text, cursor);
            if let Some(swap) = swap.filter(|s| dismissed != Some(s.range.start)) {
                let emoji = swap.with.clone();
                self.put_emoji(&emoji, swap, window, cx);
                return;
            }
        }
        if emoji::typed(&text, cursor).map(|t| t.start) != dismissed {
            self.emoji_picker.dismissed = None;
        }
    }

    /// Arrows, Tab, Return and Esc while the list is open. False lets the box
    /// have the key as usual.
    pub(crate) fn emoji_picker_key(
        &mut self,
        key: PaletteKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((typed, found)) = self.emoji_picker_open(cx) else {
            return false;
        };
        if key == PaletteKey::Escape {
            self.emoji_picker.dismissed = Some(typed.start);
        } else if let Some(emoji) =
            mentions::handle_key(key, &found, &mut self.emoji_picker.picker, "")
        {
            self.pick_emoji(emoji, window, cx);
        } else if let Some(index) = mentions::picked(&found, &self.emoji_picker.picker)
            .and_then(|on| found.iter().position(|e| e == on))
        {
            // Keep the pick in sight as the arrows move it.
            self.emoji_picker.scroll.scroll_to_item(index);
        }
        cx.notify();
        true
    }

    fn pick_emoji(&mut self, emoji: Emoji, window: &mut Window, cx: &mut Context<Self>) {
        let Some((typed, _)) = self.emoji_picker_open(cx) else {
            return;
        };
        let swap = emoji::pick(emoji.emoji, &typed, &self.input.read(cx).value());
        self.put_emoji(emoji.emoji, swap, window, cx);
    }

    /// Puts an emoji where its name was, as one undo, and counts it towards
    /// what the list leads with.
    fn put_emoji(&mut self, emoji: &str, swap: Swap, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, _| {
                let picks = &mut app.new_thread.prefs.emoji_picks;
                let count = picks.entry(emoji.to_owned()).or_default();
                *count = count.saturating_add(1);
                prefs::save(&app.new_thread.prefs);
            });
        }
        self.input.update(cx, |s, cx| {
            s.set_selected_range(swap.range, cx);
            s.replace(swap.with, window, cx);
            s.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
        });
        cx.notify();
    }

    /// The list's layer over the box, or None while it's closed.
    pub(crate) fn render_emoji_picker(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (typed, found) = self.emoji_picker_open(cx)?;
        let picked = mentions::picked(&found, &self.emoji_picker.picker).copied();
        // No taller than the room over the box, in points, as the # picker's
        // (thread_palette.rs).
        let room = f64::from(self.box_top.get() / style::zoom_scale()) - 16.;
        let height = emoji::height(found.len()).min(room.max(0.));
        let mut rows = v_flex().w_full();
        for emoji in found {
            let on = picked == Some(emoji);
            rows = rows.child(self.render_emoji_row(emoji, &typed.query, on, cx));
        }
        let panel = div()
            .id("emoji-picker")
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
                    .id("emoji-picker-list")
                    .size_full()
                    .py(px(6.))
                    .overflow_y_scroll()
                    .track_scroll(&self.emoji_picker.scroll)
                    .child(rows),
            );
        // Where the # picker sits, from the box's left edge.
        let inset = style::COMPOSER_PADDING;
        Some(
            deferred(
                div()
                    .absolute()
                    .left(px(-inset))
                    .w(px(WIDTH))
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

    fn render_emoji_row(
        &mut self,
        emoji: Emoji,
        query: &str,
        on: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (fg, accent, hover) = (
            cx.theme().foreground,
            style::accent(cx).opacity(0.75),
            style::primary_opacity(cx, 0.05),
        );
        let text = if on { style::on_accent_text(cx) } else { fg };
        let tip: SharedString = format!("Put {} in the message (Return)", emoji.emoji).into();
        // The part of the name that's typed, in bold.
        let name = format!(":{}:", emoji.name);
        let bold = name.find(query).map(|at| {
            let weight = FontWeight::BOLD.into();
            (at..at + query.len(), weight)
        });
        h_flex()
            .id(SharedString::from(format!(
                "emoji-picker-row-{}",
                emoji.name
            )))
            .test_support()
            .role(Role::ListItem)
            .aria_label(tip.clone())
            .w_full()
            .h(px(emoji::ROW_HEIGHT as f32))
            .gap(px(10.))
            .px(px(14.))
            .cursor_pointer()
            .text_color(text)
            .when(on, |s| s.bg(accent))
            .when(!on, |s| s.hover(move |s| s.bg(hover)))
            .tip(tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.pick_emoji(emoji, window, cx);
            }))
            .child(
                div()
                    .flex_none()
                    .w(px(22.))
                    .text_size(px(size::LABEL + 5.))
                    .child(emoji.emoji),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(size::LABEL + 1.))
                    .child(StyledText::new(name).with_highlights(bold)),
            )
    }

    /// `dump`'s emoji list, while it's open.
    #[cfg(feature = "automation")]
    pub(crate) fn emoji_picker_dump(&self, cx: &App) -> Value {
        let Some((typed, found)) = self.emoji_picker_open(cx) else {
            return Value::Null;
        };
        json!({
            "query": typed.query,
            "emoji": found.iter().map(|e| json!({ "emoji": e.emoji, "name": e.name })).collect::<Vec<_>>(),
            "picked": mentions::picked(&found, &self.emoji_picker.picker).map(|e| e.emoji),
        })
    }
}
