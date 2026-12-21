// Live pages (docs/live-pages-design): a self-contained `.html` file an agent
// puts in its reply as `![title](/path/page.html)` draws as a compact clickable
// row in the transcript. Clicking opens (or focuses) it in the side pane beside
// the thread, sealed to its own file with scripts and blob workers on once
// Chromium is sandboxed (files.rs / web_panels.rs).
//
// The reply's `![...](....html)` becomes a fenced block first
// (rows::markdown::live_pages), drawn here by a block plugin of the kit's,
// as rich_boxes.rs draws ```html.
use crate::style::{self, px, size};
use gpui_kit::base::text::{MarkdownNode, MarkdownParseContext, MarkdownPlugin};
use gpui_kit::component::{h_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;

/// The fence a live page becomes in the reply's markdown: a name with a
/// random part made each time the app starts, so only the app's own rewrite
/// (rows::markdown::live_pages, for a thread that's this Mac's) makes a bar.
/// A fence an agent writes itself is just code, whatever it's called (Codex
/// and Gemini's review, 19 Nov).
pub(crate) fn fence() -> &'static str {
    static FENCE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    FENCE.get_or_init(|| {
        use std::hash::{BuildHasher as _, Hasher as _};
        let half = |n: u64| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(n);
            h.finish()
        };
        format!("threadbear-live-page-{:016x}{:016x}", half(1), half(2))
    })
}
const NODE: &str = "live-page";

pub(crate) const OPEN_TIP: &str =
    "Open in the side pane (runs sealed: no internet, no other files)";
pub(crate) const SHOWN_TIP: &str = "Showing in the side pane";

/// The bar's measures, in points at 100%.
const ROW_HEIGHT: f32 = 40.;
const PAD_X: f32 = 12.;
const RADIUS: f32 = 8.;

/// The most a live page may be, as the runner sends no more to the phone.
pub(crate) const MAX_PAGE_BYTES: u64 = 10 * 1024 * 1024;

/// The page a bar names: where it is, and what the agent called it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct LivePage {
    pub(crate) path: String,
    pub(crate) title: String,
}

impl LivePage {
    /// From the fence's body: the path on its first line, the title on the next.
    pub(crate) fn from_fence(lang: Option<&str>, value: &str) -> Option<LivePage> {
        if lang != Some(fence()) {
            return None;
        }
        let mut lines = value.lines();
        let path = lines.next()?.trim().to_owned();
        // A drive's path on Windows (`C:\...`), as `picture_path` lets through.
        if !path.starts_with('/') && !std::path::Path::new(&path).is_absolute() {
            return None;
        }
        let title = lines
            .next()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map_or_else(
                || threadbear_core::highlights::last_component(&path).to_owned(),
                str::to_owned,
            );
        Some(LivePage { path, title })
    }
}

// ---------------------------------------------------------------- the plugin

pub(crate) struct Cards;

#[derive(Clone)]
struct PageRef(LivePage);

impl MarkdownPlugin for Cards {
    fn is_block(&self) -> bool {
        true
    }

    fn name(&self) -> &str {
        NODE
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        cx: &MarkdownParseContext<'_>,
    ) -> Option<MarkdownNode> {
        let markdown::mdast::Node::Code(code) = node else {
            return None;
        };
        let page = LivePage::from_fence(code.lang.as_deref(), &code.value)?;
        let source = cx.node_source(node).unwrap_or_default().to_owned();
        // A selection across the reply copies it as the agent wrote it.
        let written = format!("![{}]({})", page.title, page.path);
        Some(
            MarkdownNode::new(NODE, PageRef(page.clone()))
                .text(written)
                .markdown(source)
                .accessibility_label(format!("Live page {}", page.title)),
        )
    }

    fn render(&self, node: &MarkdownNode, _window: &mut Window, cx: &mut App) -> impl IntoElement {
        match node.data::<PageRef>() {
            Some(PageRef(page)) => bar(page, cx),
            None => div().child(node.as_text().to_owned()).into_any_element(),
        }
    }
}

// ---------------------------------------------------------------- validation & opening

/// The page `path` names, if the open gate lets it run and it's at most 10
/// MB, with its digest; nothing about where it runs. Used by review HTML cards
/// (review_window/html_canvas.rs) as well.
pub(crate) fn check(path: &str) -> Result<(String, String), String> {
    let real = threadbear_core::local_preview::decide_page(
        path,
        threadbear_core::open_policy::Origin::ThisMac,
    )?;
    if std::fs::metadata(&real).is_ok_and(|m| m.len() > MAX_PAGE_BYTES) {
        return Err("This page is over 10 MB, so it doesn't run here.".into());
    }
    let (_, digest) =
        threadbear_core::local_preview::scan(&real).ok_or("Threadbear couldn't read that page.")?;
    Ok((real.to_string_lossy().into_owned(), digest))
}

fn is_open_in_pane(path: &str, cx: &App) -> bool {
    let panel = threadbear_core::highlights::file_panel(path);
    crate::terminal::app(cx).is_some_and(|app| app.read(cx).dock.read(cx).is_showing(&panel))
}

fn open_in_pane(page: &LivePage, window: &mut Window, cx: &mut App) {
    let Some(app) = crate::terminal::app(cx) else {
        return;
    };
    let side = app.read(cx).side.clone();
    let Some(thread) = side.read(cx).thread(cx) else {
        return;
    };
    app.update(cx, |t, cx| {
        t.open_preview_panel(
            &page.path,
            Some(page.title.clone()),
            None,
            true,
            None,
            &thread,
            cx,
        );
    });
    window.refresh();
}

// ---------------------------------------------------------------- the bar

fn bar(page: &LivePage, cx: &App) -> AnyElement {
    let open = is_open_in_pane(&page.path, cx);
    let accent = style::control_accent(cx);
    let label = style::label_text(cx);
    let secondary = style::secondary_label(cx);
    let (fill, edge, hover_fill, hover_edge, icon_bg, icon_color) = if open {
        (
            accent.opacity(0.08),
            accent.opacity(0.45),
            accent.opacity(0.12),
            accent.opacity(0.55),
            accent.opacity(0.18),
            accent,
        )
    } else {
        (
            style::code_background(cx),
            style::card_border(cx),
            style::inline_code_background(cx),
            style::primary_opacity(cx, 0.2),
            style::primary_opacity(cx, 0.06),
            secondary,
        )
    };
    let id = stable_id(&page.path);
    let filename = threadbear_core::highlights::last_component(&page.path);
    let show_filename = !filename.is_empty() && filename != page.title;
    let action: AnyElement = if open {
        h_flex()
            .flex_none()
            .items_center()
            .gap(px(5.))
            .pl(px(4.))
            .text_size(px(size::DETAIL))
            .font_weight(FontWeight::MEDIUM)
            .text_color(accent)
            .child(div().w(px(6.)).h(px(6.)).rounded_full().bg(accent))
            .child("Open")
            .into_any_element()
    } else {
        div()
            .flex_none()
            .pl(px(4.))
            .flex()
            .items_center()
            .text_color(secondary)
            .child(crate::icons::symbol("arrow.up.right").with_size(px(13.)))
            .into_any_element()
    };
    let clicked_page = page.clone();
    let row = h_flex()
        .id(SharedString::from(format!("live-page-{id}")))
        .role(Role::Button)
        .w_full()
        .h(px(ROW_HEIGHT))
        .my(px(4.))
        .px(px(PAD_X))
        .gap(px(10.))
        .items_center()
        .rounded(px(RADIUS))
        .bg(fill)
        .border(gpui_kit::px(0.5))
        .border_color(edge)
        .cursor_pointer()
        .hover(move |s| s.bg(hover_fill).border_color(hover_edge))
        // Not the start of a selection in the reply around it.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |_, window, cx| open_in_pane(&clicked_page, window, cx))
        .child(
            div()
                .w(px(22.))
                .h(px(22.))
                .flex_none()
                .rounded(px(5.))
                .bg(icon_bg)
                .flex()
                .items_center()
                .justify_center()
                .text_color(icon_color)
                .child(crate::icons::symbol("sidebar.right").with_size(px(13.))),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(size::LABEL))
                .font_weight(FontWeight::MEDIUM)
                .text_color(label)
                .child(page.title.clone()),
        )
        .when(show_filename, |row| {
            row.child(
                div()
                    .flex_none()
                    .max_w(px(175.))
                    .truncate()
                    .text_size(px(size::DETAIL))
                    .text_color(secondary)
                    .child(filename.to_owned()),
            )
        })
        .child(action);
    let tip = if open { SHOWN_TIP } else { OPEN_TIP };
    crate::highlights::tipped(row, tip).into_any_element()
}

/// A bar's element id: the same path, the same id.
fn stable_id(path: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::{fence, LivePage};

    #[test]
    fn a_fence_names_its_page_and_title() {
        assert_eq!(
            LivePage::from_fence(Some(fence()), "/w/garden.html\nGarden lights\n"),
            Some(LivePage {
                path: "/w/garden.html".into(),
                title: "Garden lights".into()
            })
        );
        assert_eq!(
            LivePage::from_fence(Some(fence()), "/w/garden.html\n").map(|p| p.title),
            Some("garden.html".into())
        );
        assert_eq!(
            LivePage::from_fence(Some("html"), "/w/garden.html\nx"),
            None
        );
        // One an agent writes by the old fixed name is only code.
        assert_eq!(
            LivePage::from_fence(Some("threadbear-live-page"), "/w/garden.html\nx"),
            None
        );
        assert!(fence().len() > "threadbear-live-page-".len() + 16);
        assert_eq!(
            LivePage::from_fence(Some(fence()), "relative/garden.html\nx"),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_fence_takes_a_drive_path() {
        assert_eq!(
            LivePage::from_fence(Some(fence()), "C:\\w\\site/garden.html\nGarden\n")
                .map(|p| p.path),
            Some("C:\\w\\site/garden.html".into())
        );
    }
}
