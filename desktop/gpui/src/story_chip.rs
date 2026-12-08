// The Storybook story beside the thread, as a chip over the message box
// (Mike, 3 Dec: "Tell the agent which Storybook story I'm on, with a chip in
// the message box I can remove"). While one of the thread's url panels shows
// a story (Storybook's `?path=/story/<id>`), the chip names it, and the next
// message carries a line saying which story and its address. Once sent, or
// removed with its ×, it stays away until the panel moves to another story.
use crate::composer::Composer;
use crate::style;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use std::cell::RefCell;
use std::collections::HashMap;

pub(crate) const CHIP_TIP: &str =
    "Goes with your next message, so the agent knows which story you're looking at";
pub(crate) const REMOVE_TIP: &str = "Don't tell the agent about this story";

thread_local! {
    /// Each thread's story already told (sent with a message) or taken off
    /// with ×, by its id: no chip for it until the panel moves on.
    static SETTLED: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    /// Each page's story when it last said something, by its pool key, so a
    /// move to another story redraws the box.
    static SEEN: RefCell<HashMap<String, Option<String>>> = RefCell::new(HashMap::new());
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Story {
    /// Storybook's id for it, "screens-order--ready".
    pub id: String,
    /// As the page's title gives it, "Screens / Order - Ready", else the id.
    pub name: String,
    /// The page's address, args and all.
    pub url: String,
}

/// The story a page is showing, from its address and title.
pub(crate) fn story_of(address: &str, title: &str) -> Option<Story> {
    let query = address.split_once('?')?.1.split('#').next()?;
    let path = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("path="))?
        .replace("%2F", "/")
        .replace("%2f", "/");
    let id = path.strip_prefix("/story/")?.trim();
    if id.is_empty() {
        return None;
    }
    // "Screens / Order - Ready ⋅ Storybook": the story, then the site's name.
    let name = title
        .rsplit_once(" \u{22C5} ")
        .map(|(name, _)| name.trim())
        .filter(|name| !name.is_empty())
        .unwrap_or(id);
    Some(Story {
        id: id.to_owned(),
        name: name.to_owned(),
        url: address.to_owned(),
    })
}

/// The line the message carries.
pub(crate) fn line(story: &Story) -> String {
    format!(
        "(Looking at the Storybook story \"{}\": {})",
        story.name, story.url
    )
}

/// Whether the page at `key` has moved to another story (or off one) since
/// it last said: the box redraws for its chip.
pub(crate) fn moved(key: &str, address: &str, title: &str) -> bool {
    let now = story_of(address, title).map(|s| format!("{}\n{}", s.id, s.name));
    SEEN.with(|seen| seen.borrow_mut().insert(key.to_owned(), now.clone()) != Some(now))
}

fn settled(thread: &str, id: &str) -> bool {
    SETTLED.with(|s| s.borrow().get(thread).is_some_and(|told| told == id))
}

fn settle(thread: &str, id: &str) {
    SETTLED.with(|s| s.borrow_mut().insert(thread.to_owned(), id.to_owned()));
}

impl Composer {
    /// The story the chip shows: one on a panel beside this thread, not yet
    /// told or taken off. None while an older message is being edited.
    pub(crate) fn story_chip(&self, cx: &App) -> Option<Story> {
        let thread = self.thread_id.as_ref()?;
        if self.editing.is_some() {
            return None;
        }
        let summary = self.pane()?.read(cx).summary.clone();
        let story = crate::web_panels::story_beside(&summary, cx)?;
        (!settled(thread, &story.id)).then_some(story)
    }

    /// What a message of `words` carries for the chip: its line, unless the
    /// words already name the story (pinned notes do).
    pub(crate) fn story_line(&self, words: &str, cx: &App) -> Option<(Story, Option<String>)> {
        let story = self.story_chip(cx)?;
        let named = words.contains(&story.url) || words.contains(&format!("/story/{}", story.id));
        let line = (!named).then(|| line(&story));
        Some((story, line))
    }

    /// The story's been sent: no chip until the panel moves on.
    pub(crate) fn story_sent(&self, story: &Story) {
        if let Some(thread) = &self.thread_id {
            settle(thread, &story.id);
        }
    }

    pub(crate) fn render_story_chip(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let story = self.story_chip(cx)?;
        let thread = self.thread_id.clone()?;
        let (label, secondary) = (style::label_text(cx), style::secondary_label(cx));
        let id = story.id.clone();
        let remove = div()
            .id("story-chip-remove")
            .test_support()
            .role(Role::Button)
            .aria_label(REMOVE_TIP)
            .cursor_pointer()
            .child(
                gpui_kit::component::Icon::from(gpui_kit::assets::IconName::X)
                    .with_size(px(10.))
                    .text_color(secondary),
            )
            .tip(REMOVE_TIP)
            .on_click(cx.listener(move |_, _, _, cx| {
                cx.stop_propagation();
                settle(&thread, &id);
                cx.notify();
            }));
        Some(
            h_flex()
                .w_full()
                .child(
                    crate::composer_drafts::chip_frame("story-chip", cx)
                        .test_support()
                        .role(Role::Group)
                        .aria_label(SharedString::from(format!("Storybook: {}", story.name)))
                        .tip(CHIP_TIP)
                        .child(
                            gpui_kit::component::Icon::from(gpui_kit::assets::IconName::Book)
                                .with_size(px(11.))
                                .text_color(secondary),
                        )
                        .child(div().text_color(secondary).child("Storybook"))
                        .child(div().text_color(label).child(story.name))
                        .child(remove),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    // Not super::*: gpui_kit's own `test` would come with it.
    use super::{line, moved, story_of};

    #[test]
    fn reads_the_story_from_the_address_and_title() {
        let story = story_of(
            "http://localhost:6006/?path=/story/screens-order--ready&args=copies:2",
            "Screens / Order - Ready \u{22C5} Storybook",
        )
        .unwrap();
        assert_eq!(story.id, "screens-order--ready");
        assert_eq!(story.name, "Screens / Order - Ready");
        assert_eq!(
            line(&story),
            "(Looking at the Storybook story \"Screens / Order - Ready\": http://localhost:6006/?path=/story/screens-order--ready&args=copies:2)"
        );
        // Escaped slashes, and a title that isn't Storybook's yet.
        let story = story_of("http://localhost:6006/?path=%2Fstory%2Fa--b", "Storybook").unwrap();
        assert_eq!((story.id.as_str(), story.name.as_str()), ("a--b", "a--b"));
        // Docs pages and the home page aren't stories.
        assert_eq!(
            story_of("http://localhost:6006/?path=/docs/a--docs", "x"),
            None
        );
        assert_eq!(story_of("http://localhost:6006/", "x"), None);
        assert_eq!(story_of("http://localhost:6006/?path=/story/", "x"), None);
    }

    #[test]
    fn a_move_to_another_story_is_news_once() {
        let at = |id: &str| format!("http://localhost:6006/?path=/story/{id}");
        assert!(moved("k", &at("a--b"), "A - B \u{22C5} Storybook"));
        assert!(!moved("k", &at("a--b"), "A - B \u{22C5} Storybook"));
        // Args changing is the same story.
        assert!(!moved(
            "k",
            &format!("{}&args=x:1", at("a--b")),
            "A - B \u{22C5} Storybook"
        ));
        assert!(moved("k", &at("a--c"), "A - C \u{22C5} Storybook"));
        assert!(moved("k", "http://localhost:6006/", "Storybook"));
    }
}
