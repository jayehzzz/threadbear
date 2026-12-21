// A patch is just the bytes the runner read. Paths inside it are display
// labels, never files to open. Keep the kit's parsed rows for both drawing
// and Find, so context and missing ranges agree with what is on screen.
use crate::highlights::tipped;
use crate::style::{self, px};
use gpui_kit::component::diff::{Diff, DiffFile, DiffHunkSeparator, DiffLinePosition, DiffState};
use gpui_kit::component::{h_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::ops::Range;
use std::rc::Rc;
use threadbear_core::find::Finder;

pub(crate) struct PatchPreview {
    state: Entity<DiffState>,
    pub(crate) text: String,
    lines: Vec<(usize, DiffLinePosition)>,
}

impl PatchPreview {
    pub(crate) fn parse(text: &str, cx: &mut App) -> Option<Rc<Self>> {
        // Bound work at open time even for a patch of mostly empty lines.
        if text.lines().nth(20_000).is_some() {
            return None;
        }
        let files = DiffFile::parse(text).ok()?;
        // The kit keys folding and search by path. A series which touches
        // the same path twice needs the original patch to disambiguate it.
        let mut paths = std::collections::HashSet::new();
        if files.is_empty()
            || files
                .iter()
                .any(|f| !f.has_changes() || !paths.insert(f.path()))
        {
            return None;
        }
        let mut text = String::new();
        let mut lines = Vec::new();
        for file in &files {
            for (position, line) in file.unified_lines() {
                lines.push((text.len(), position));
                text.push_str(line);
                text.push('\n');
            }
        }
        let state = cx.new(|cx| DiffState::new(files, cx).with_context_lines(None));
        Some(Rc::new(Self { state, text, lines }))
    }

    fn current_match(&self, finder: &Finder) -> Option<(DiffLinePosition, Range<usize>)> {
        let range = finder.current_range()?;
        let index = self
            .lines
            .partition_point(|(offset, _)| *offset <= range.start);
        let (offset, position) = self.lines.get(index.checked_sub(1)?)?;
        Some((position.clone(), range.start - offset..range.end - offset))
    }

    pub(crate) fn reveal_match(&self, finder: &Finder, cx: &mut App) {
        if let Some((position, _)) = self.current_match(finder) {
            self.state
                .update(cx, |state, cx| state.scroll_to_line(position, cx));
        }
    }

    #[cfg(feature = "automation")]
    pub(crate) fn visible_text(&self, cx: &App) -> String {
        let state = self.state.read(cx);
        state
            .files()
            .iter()
            .filter(|file| !state.is_file_collapsed(file.path()))
            .flat_map(|file| file.unified_lines())
            .flat_map(|(_, line)| line.chars().chain(std::iter::once('\n')))
            .take(4000)
            .collect()
    }

    pub(crate) fn render_patch(&self, finder: Option<&Finder>, cx: &App) -> AnyElement {
        let state = self.state.clone();
        let mut diff = Diff::new(&state)
            .soft_wrap(true)
            .hunk_separator(DiffHunkSeparator::LineInfo)
            .render_header(move |file, _, cx| {
                let name = match (file.original_path(), file.modified_path()) {
                    (Some(old), Some(new)) if old != new => format!("{old} → {new}"),
                    _ => file.path().to_string(),
                };
                // Give the file name room before truncating long folders.
                let (folder, leaf) = name.split_at(name.rfind('/').map_or(0, |i| i + 1));
                let label = h_flex()
                    .min_w_0()
                    .flex_1()
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_color(cx.theme().muted_foreground)
                            .child(folder.to_owned()),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .max_w_full()
                            .flex_shrink_0()
                            .truncate()
                            .child(leaf.to_owned()),
                    );
                let path = file.path().clone();
                let state = state.clone();
                tipped(
                    h_flex()
                        .id(path.clone())
                        .aria_expanded(!state.read(cx).is_file_collapsed(&path))
                        .w_full()
                        .min_w_0()
                        .gap(px(8.))
                        .cursor_pointer()
                        .font_family(cx.theme().mono_font_family.clone())
                        .text_size(px(style::size::DETAIL))
                        .child(label)
                        .child(
                            div()
                                .text_color(style::added_text(cx))
                                .child(format!("+{}", file.additions())),
                        )
                        .child(
                            div()
                                .text_color(style::removed_text(cx))
                                .child(format!("−{}", file.deletions())),
                        ),
                    format!("Show or hide changes to {name}"),
                )
                .on_click(move |_, _, cx| {
                    state.update(cx, |s, cx| {
                        s.set_file_collapsed(&path, !s.is_file_collapsed(&path), cx);
                    })
                })
            });
        if let Some((position, range)) = finder.and_then(|f| self.current_match(f)) {
            diff = diff.search_match(position, range);
        }
        div()
            .size_full()
            .px(px(7.))
            .pb(px(6.))
            .child(
                div()
                    .size_full()
                    .rounded(px(7.))
                    .border_1()
                    .border_color(cx.theme().border)
                    .overflow_hidden()
                    .child(diff.size_full()),
            )
            .into_any_element()
    }
}
