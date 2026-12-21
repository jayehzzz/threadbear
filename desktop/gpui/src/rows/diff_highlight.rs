//! Off-main-thread syntax highlighting and inline word-diff spans for diff rows.
//!
//! Each hunk's visible lines are projected into a new-side document (context +
//! added lines) and, when removals are present, an old-side document (context +
//! removed lines). Highlighting each side independently keeps multi-line
//! strings, comments and JSX blocks from being corrupted by interleaved removed
//! and added lines.

use std::ops::Range;

use gpui_kit::{App, HighlightStyle, Hsla};
use threadbear_core::highlights::code_language;
use threadbear_core::reducer::DiffLineKind;

use crate::code_colours;

/// Per-hunk document byte cap so giant generated files don't stall the
/// background highlighter or blow the colour cache budget.
const MAX_HIGHLIGHT_BYTES: usize = 128 * 1024;
/// Exact token-LCS cap per line; longer (usually minified) lines fall back to
/// an O(n) prefix/suffix diff.
const MAX_LCS_TOKENS: usize = 160;
/// Minimum share (percent) of unchanged non-whitespace bytes on both lines of a
/// removed/added pair before emitting inline word-diff highlights.
const MIN_SIMILARITY_PERCENT: usize = 35;
/// Maximum contiguous run size when pairing unequal removed/added blocks.
const MAX_UNEQUAL_PAIR_RUN: usize = 4;

/// Resolves a file path to a syntect language name for diff highlighting.
///
/// Covers formats like Markdown, HTML, TSX and TOML that `code_language` omits
/// or aliases because the file previewer routes them to specialised viewers.
pub(crate) fn diff_language(path: &str) -> Option<&'static str> {
    let ext = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase());
    if let Some(ext) = ext.as_deref() {
        match ext {
            "tsx" => return Some("tsx"),
            "jsx" => return Some("jsx"),
            "md" | "markdown" | "mdx" => return Some("markdown"),
            "html" | "htm" | "svelte" | "vue" | "astro" => return Some("html"),
            "toml" => return Some("toml"),
            "zig" => return Some("zig"),
            "nix" => return Some("nix"),
            "proto" => return Some("protobuf"),
            "tf" | "tfvars" => return Some("terraform"),
            "mm" => return Some("objectivec"),
            "cxx" => return Some("cpp"),
            "gql" => return Some("graphql"),
            "dockerfile" => return Some("dockerfile"),
            _ => {}
        }
    }
    code_language(path)
}

/// Minimal line view needed to compute syntax and word-diff highlights.
pub(crate) struct HighlightLine<'a> {
    pub(crate) kind: DiffLineKind,
    pub(crate) text: &'a str,
}

/// Computes merged `(Range<usize>, HighlightStyle)` runs for every line in a
/// single diff hunk (context, added and removed lines between hunk breaks).
///
/// Syntax styles are fetched from the background `code_colours` cache (non-
/// blocking; lines render plain with word-diff highlights until syntect
/// finishes and triggers a redraw).
pub(crate) fn highlight_hunk(
    lang: Option<&str>,
    lines: &[HighlightLine<'_>],
    added_word_bg: Hsla,
    removed_word_bg: Hsla,
    cx: &App,
) -> Vec<Vec<(Range<usize>, HighlightStyle)>> {
    use gpui_kit::component::ActiveTheme as _;

    let mut syntax_per_line: Vec<Vec<(Range<usize>, HighlightStyle)>> =
        vec![Vec::new(); lines.len()];

    if let Some(lang) = lang {
        let theme = &cx.theme().highlight_theme;
        let (new_doc, new_slots) = build_side_doc(lines, false);
        if !new_doc.is_empty() && new_doc.len() <= MAX_HIGHLIGHT_BYTES {
            if let Some(styles) = code_colours::styles_for(theme, lang, &new_doc, cx) {
                slice_styles_to_lines(&styles, &new_slots, lines, &mut syntax_per_line);
            }
        }
        let has_removed = lines.iter().any(|l| l.kind == DiffLineKind::Removed);
        if has_removed {
            let (old_doc, old_slots) = build_side_doc(lines, true);
            if !old_doc.is_empty() && old_doc.len() <= MAX_HIGHLIGHT_BYTES {
                if let Some(styles) = code_colours::styles_for(theme, lang, &old_doc, cx) {
                    slice_styles_to_lines(&styles, &old_slots, lines, &mut syntax_per_line);
                }
            }
        }
    }

    let word_per_line = hunk_word_diffs(lines);
    let mut out = Vec::with_capacity(lines.len());
    for (i, line) in lines.iter().enumerate() {
        let syntax = &syntax_per_line[i];
        let words = &word_per_line[i];
        if words.is_empty() {
            out.push(syntax.clone());
        } else {
            let word_bg = match line.kind {
                DiffLineKind::Added => added_word_bg,
                DiffLineKind::Removed => removed_word_bg,
                _ => added_word_bg,
            };
            out.push(merge_highlights(syntax, words, word_bg));
        }
    }
    out
}

/// Slot mapping a line in a projected side document back to its hunk row index.
struct LineSlot {
    row: usize,
    start: usize,
    len: usize,
    /// Only rows belonging to this side receive styles (context rows are
    /// included in `old_doc` for parser context, but take their styles from
    /// `new_doc`).
    emit: bool,
}

fn build_side_doc(lines: &[HighlightLine<'_>], old_side: bool) -> (String, Vec<LineSlot>) {
    let mut doc = String::new();
    let mut slots = Vec::new();
    for (row, line) in lines.iter().enumerate() {
        let include = if old_side {
            matches!(line.kind, DiffLineKind::Context | DiffLineKind::Removed)
        } else {
            matches!(line.kind, DiffLineKind::Context | DiffLineKind::Added)
        };
        if !include {
            continue;
        }
        let emit = if old_side {
            line.kind == DiffLineKind::Removed
        } else {
            matches!(line.kind, DiffLineKind::Context | DiffLineKind::Added)
        };
        if !slots.is_empty() {
            doc.push('\n');
        }
        let start = doc.len();
        doc.push_str(line.text);
        slots.push(LineSlot {
            row,
            start,
            len: line.text.len(),
            emit,
        });
    }
    (doc, slots)
}

/// Projects sorted document-level syntax runs onto line-relative runs in one
/// linear pass.
fn slice_styles_to_lines(
    styles: &[(Range<usize>, HighlightStyle)],
    slots: &[LineSlot],
    lines: &[HighlightLine<'_>],
    out: &mut [Vec<(Range<usize>, HighlightStyle)>],
) {
    let mut style_ix = 0usize;
    for slot in slots {
        if !slot.emit || slot.len == 0 {
            continue;
        }
        let line_end = slot.start + slot.len;
        let text = lines[slot.row].text;
        while style_ix < styles.len() && styles[style_ix].0.end <= slot.start {
            style_ix += 1;
        }
        let mut cur = style_ix;
        while cur < styles.len() && styles[cur].0.start < line_end {
            let (ref range, style) = styles[cur];
            if style != HighlightStyle::default() {
                let s = range.start.max(slot.start) - slot.start;
                let e = range.end.min(line_end) - slot.start;
                if s < e && e <= text.len() && text.is_char_boundary(s) && text.is_char_boundary(e)
                {
                    out[slot.row].push((s..e, style));
                }
            }
            if range.end <= line_end {
                cur += 1;
            } else {
                break;
            }
        }
        style_ix = cur;
    }
}

/// Finds inline changed byte ranges for paired removed/added runs in a hunk.
fn hunk_word_diffs(lines: &[HighlightLine<'_>]) -> Vec<Vec<Range<usize>>> {
    let mut out = vec![Vec::new(); lines.len()];
    let mut i = 0usize;
    while i < lines.len() {
        if lines[i].kind != DiffLineKind::Removed {
            i += 1;
            continue;
        }
        let del_start = i;
        while i < lines.len() && lines[i].kind == DiffLineKind::Removed {
            i += 1;
        }
        let del_end = i;
        let add_start = i;
        while i < lines.len() && lines[i].kind == DiffLineKind::Added {
            i += 1;
        }
        let add_end = i;
        let del_len = del_end - del_start;
        let add_len = add_end - add_start;
        if add_len == 0 {
            continue;
        }
        let can_pair = del_len == add_len
            || (del_len <= MAX_UNEQUAL_PAIR_RUN && add_len <= MAX_UNEQUAL_PAIR_RUN);
        if !can_pair {
            continue;
        }
        for k in 0..del_len.min(add_len) {
            let del_row = del_start + k;
            let add_row = add_start + k;
            if let Some((old_ranges, new_ranges)) =
                word_diff_ranges(lines[del_row].text, lines[add_row].text)
            {
                out[del_row] = old_ranges;
                out[add_row] = new_ranges;
            }
        }
    }
    out
}

#[derive(Clone)]
struct Token<'a> {
    range: Range<usize>,
    text: &'a str,
    is_ws: bool,
}

fn tokenize(s: &str) -> Vec<Token<'_>> {
    let mut tokens = Vec::new();
    let mut chars = s.char_indices().peekable();
    while let Some((start, ch)) = chars.next() {
        if ch.is_alphanumeric() || ch == '_' {
            let mut end = start + ch.len_utf8();
            while let Some(&(ix, next)) = chars.peek() {
                if next.is_alphanumeric() || next == '_' {
                    end = ix + next.len_utf8();
                    chars.next();
                } else {
                    break;
                }
            }
            tokens.push(Token {
                range: start..end,
                text: &s[start..end],
                is_ws: false,
            });
        } else if ch.is_whitespace() {
            let mut end = start + ch.len_utf8();
            while let Some(&(ix, next)) = chars.peek() {
                if next.is_whitespace() {
                    end = ix + next.len_utf8();
                    chars.next();
                } else {
                    break;
                }
            }
            tokens.push(Token {
                range: start..end,
                text: &s[start..end],
                is_ws: true,
            });
        } else {
            let end = start + ch.len_utf8();
            tokens.push(Token {
                range: start..end,
                text: &s[start..end],
                is_ws: false,
            });
        }
    }
    tokens
}

/// Computes inline changed byte ranges between an old and new line pair.
///
/// Returns `None` when the lines are identical, blank, or too dissimilar to
/// benefit from word-level highlights.
pub(crate) fn word_diff_ranges(
    old: &str,
    new: &str,
) -> Option<(Vec<Range<usize>>, Vec<Range<usize>>)> {
    if old == new || old.trim().is_empty() || new.trim().is_empty() {
        return None;
    }
    let old_tokens = tokenize(old);
    let new_tokens = tokenize(new);
    let (old_matched, new_matched) =
        if old_tokens.len() <= MAX_LCS_TOKENS && new_tokens.len() <= MAX_LCS_TOKENS {
            lcs_match(&old_tokens, &new_tokens)
        } else {
            prefix_suffix_match(&old_tokens, &new_tokens)
        };

    let old_non_ws: usize = old_tokens
        .iter()
        .filter(|t| !t.is_ws)
        .map(|t| t.text.len())
        .sum();
    let new_non_ws: usize = new_tokens
        .iter()
        .filter(|t| !t.is_ws)
        .map(|t| t.text.len())
        .sum();
    let old_same: usize = old_tokens
        .iter()
        .zip(&old_matched)
        .filter(|(t, &m)| m && !t.is_ws)
        .map(|(t, _)| t.text.len())
        .sum();
    let new_same: usize = new_tokens
        .iter()
        .zip(&new_matched)
        .filter(|(t, &m)| m && !t.is_ws)
        .map(|(t, _)| t.text.len())
        .sum();

    if old_non_ws == 0
        || new_non_ws == 0
        || old_same * 100 < old_non_ws * MIN_SIMILARITY_PERCENT
        || new_same * 100 < new_non_ws * MIN_SIMILARITY_PERCENT
    {
        return None;
    }

    let old_ranges = collect_changed_ranges(old, &old_tokens, &old_matched);
    let new_ranges = collect_changed_ranges(new, &new_tokens, &new_matched);
    if old_ranges.is_empty() && new_ranges.is_empty() {
        return None;
    }
    Some((old_ranges, new_ranges))
}

fn lcs_match(a: &[Token<'_>], b: &[Token<'_>]) -> (Vec<bool>, Vec<bool>) {
    let mut a_matched = vec![false; a.len()];
    let mut b_matched = vec![false; b.len()];
    let mut prefix = 0usize;
    while prefix < a.len() && prefix < b.len() && a[prefix].text == b[prefix].text {
        a_matched[prefix] = true;
        b_matched[prefix] = true;
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < a.len() - prefix
        && suffix < b.len() - prefix
        && a[a.len() - 1 - suffix].text == b[b.len() - 1 - suffix].text
    {
        a_matched[a.len() - 1 - suffix] = true;
        b_matched[b.len() - 1 - suffix] = true;
        suffix += 1;
    }
    let a_mid = &a[prefix..a.len() - suffix];
    let b_mid = &b[prefix..b.len() - suffix];
    let n = a_mid.len();
    let m = b_mid.len();
    if n == 0 || m == 0 {
        return (a_matched, b_matched);
    }
    let cols = m + 1;
    let mut dp = vec![0u16; (n + 1) * cols];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * cols + j] = if a_mid[i].text == b_mid[j].text {
                dp[(i + 1) * cols + (j + 1)] + 1
            } else {
                dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
            };
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a_mid[i].text == b_mid[j].text {
            a_matched[prefix + i] = true;
            b_matched[prefix + j] = true;
            i += 1;
            j += 1;
        } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    (a_matched, b_matched)
}

fn prefix_suffix_match(a: &[Token<'_>], b: &[Token<'_>]) -> (Vec<bool>, Vec<bool>) {
    let mut a_matched = vec![false; a.len()];
    let mut b_matched = vec![false; b.len()];
    let mut prefix = 0usize;
    while prefix < a.len() && prefix < b.len() && a[prefix].text == b[prefix].text {
        a_matched[prefix] = true;
        b_matched[prefix] = true;
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < a.len() - prefix
        && suffix < b.len() - prefix
        && a[a.len() - 1 - suffix].text == b[b.len() - 1 - suffix].text
    {
        a_matched[a.len() - 1 - suffix] = true;
        b_matched[b.len() - 1 - suffix] = true;
        suffix += 1;
    }
    (a_matched, b_matched)
}

/// Converts unmatched token flags into contiguous byte ranges, bridging
/// whitespace-only gaps between adjacent changed tokens so multi-word edits
/// render as one smooth highlight.
fn collect_changed_ranges(text: &str, tokens: &[Token<'_>], matched: &[bool]) -> Vec<Range<usize>> {
    let mut ranges: Vec<Range<usize>> = Vec::new();
    for (tok, &is_match) in tokens.iter().zip(matched) {
        if is_match {
            continue;
        }
        if let Some(last) = ranges.last_mut() {
            if last.end == tok.range.start
                || text[last.end..tok.range.start]
                    .chars()
                    .all(char::is_whitespace)
            {
                last.end = tok.range.end;
                continue;
            }
        }
        ranges.push(tok.range.clone());
    }
    ranges
}

/// Merges sorted non-overlapping syntax runs with sorted non-overlapping
/// word-diff background ranges into a single sorted non-overlapping list.
pub(crate) fn merge_highlights(
    syntax: &[(Range<usize>, HighlightStyle)],
    word_ranges: &[Range<usize>],
    word_bg: Hsla,
) -> Vec<(Range<usize>, HighlightStyle)> {
    let mut points = Vec::with_capacity((syntax.len() + word_ranges.len()) * 2);
    for (r, _) in syntax {
        if r.start < r.end {
            points.push(r.start);
            points.push(r.end);
        }
    }
    for r in word_ranges {
        if r.start < r.end {
            points.push(r.start);
            points.push(r.end);
        }
    }
    points.sort_unstable();
    points.dedup();
    if points.len() < 2 {
        return Vec::new();
    }

    let mut out: Vec<(Range<usize>, HighlightStyle)> = Vec::new();
    let mut s_ix = 0usize;
    let mut w_ix = 0usize;
    for pair in points.windows(2) {
        let (start, end) = (pair[0], pair[1]);
        while s_ix < syntax.len() && syntax[s_ix].0.end <= start {
            s_ix += 1;
        }
        while w_ix < word_ranges.len() && word_ranges[w_ix].end <= start {
            w_ix += 1;
        }
        let mut style = if s_ix < syntax.len() && syntax[s_ix].0.start <= start {
            syntax[s_ix].1
        } else {
            HighlightStyle::default()
        };
        if w_ix < word_ranges.len() && word_ranges[w_ix].start <= start {
            style.background_color = Some(word_bg);
        }
        if style == HighlightStyle::default() {
            continue;
        }
        if let Some((last_range, last_style)) = out.last_mut() {
            if last_range.end == start && *last_style == style {
                last_range.end = end;
                continue;
            }
        }
        out.push((start..end, style));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_language_resolves_common_code_and_markup_paths() {
        assert_eq!(
            diff_language("src/client/index.test.ts"),
            Some("typescript")
        );
        assert_eq!(diff_language("web/src/App.tsx"), Some("tsx"));
        assert_eq!(diff_language("CHANGELOG.md"), Some("markdown"));
        assert_eq!(diff_language("desktop/Cargo.toml"), Some("toml"));
        assert_eq!(diff_language("desktop/gpui/src/rows/diff.rs"), Some("rust"));
        assert_eq!(diff_language("Makefile"), Some("makefile"));
        assert_eq!(diff_language("Dockerfile"), Some("dockerfile"));
        assert_eq!(diff_language("site/index.html"), Some("html"));
        assert_eq!(diff_language("notes.txt"), None);
    }

    #[test]
    fn word_diff_highlights_single_string_change() {
        let old = r#"const SLEEP_WORKER = "idle";"#;
        let new = r#"const SLEEP_WORKER = "sleeper";"#;
        let (old_r, new_r) = word_diff_ranges(old, new).expect("similar lines");
        assert_eq!(
            old_r.iter().map(|r| &old[r.clone()]).collect::<Vec<_>>(),
            vec!["idle"]
        );
        assert_eq!(
            new_r.iter().map(|r| &new[r.clone()]).collect::<Vec<_>>(),
            vec!["sleeper"]
        );
    }

    #[test]
    fn word_diff_highlights_trailing_arg_addition_as_one_span() {
        let old = "    name: SLEEP_WORKER, timeoutMs: 500,";
        let new = "    name: SLEEP_WORKER, timeoutMs: 2_000, monitorLagMs: 100,";
        let (old_r, new_r) = word_diff_ranges(old, new).expect("similar lines");
        assert_eq!(
            old_r.iter().map(|r| &old[r.clone()]).collect::<Vec<_>>(),
            vec!["500"]
        );
        assert_eq!(
            new_r.iter().map(|r| &new[r.clone()]).collect::<Vec<_>>(),
            vec!["2_000, monitorLagMs: 100"]
        );
    }

    #[test]
    fn word_diff_highlights_multiple_disjoint_changes_separately() {
        let old = "fn foo(a: i32, b: i32) -> i32 {";
        let new = "fn bar(a: i32, b: u64) -> u64 {";
        let (old_r, new_r) = word_diff_ranges(old, new).expect("similar lines");
        assert_eq!(
            old_r.iter().map(|r| &old[r.clone()]).collect::<Vec<_>>(),
            vec!["foo", "i32", "i32"]
        );
        assert_eq!(
            new_r.iter().map(|r| &new[r.clone()]).collect::<Vec<_>>(),
            vec!["bar", "u64", "u64"]
        );
    }

    #[test]
    fn word_diff_skips_unrelated_and_blank_lines() {
        assert!(word_diff_ranges(
            "return null;",
            "const items = await ctx.db.query(\"items\");"
        )
        .is_none());
        assert!(word_diff_ranges("", "const x = 1;").is_none());
        assert!(word_diff_ranges("const x = 1;", "const x = 1;").is_none());
    }

    #[test]
    fn word_diff_handles_unicode_and_long_lines() {
        let old = "const msg = \"café — old\";";
        let new = "const msg = \"café — new\";";
        let (old_r, new_r) = word_diff_ranges(old, new).expect("unicode lines");
        assert_eq!(
            old_r.iter().map(|r| &old[r.clone()]).collect::<Vec<_>>(),
            vec!["old"]
        );
        assert_eq!(
            new_r.iter().map(|r| &new[r.clone()]).collect::<Vec<_>>(),
            vec!["new"]
        );

        // > MAX_LCS_TOKENS falls back cleanly to prefix/suffix diff.
        let prefix: String = (0..100).map(|i| format!("a{i} + ")).collect();
        let long_old = format!("{prefix}OLD_VAL");
        let long_new = format!("{prefix}NEW_VAL");
        let (old_r, new_r) = word_diff_ranges(&long_old, &long_new).expect("long fallback");
        assert_eq!(
            old_r
                .iter()
                .map(|r| &long_old[r.clone()])
                .collect::<Vec<_>>(),
            vec!["OLD_VAL"]
        );
        assert_eq!(
            new_r
                .iter()
                .map(|r| &long_new[r.clone()])
                .collect::<Vec<_>>(),
            vec!["NEW_VAL"]
        );
    }

    #[test]
    fn merge_highlights_combines_overlapping_syntax_and_word_bg() {
        let kw = HighlightStyle {
            color: Some(gpui_kit::blue()),
            ..Default::default()
        };
        let str_style = HighlightStyle {
            color: Some(gpui_kit::green()),
            ..Default::default()
        };
        let bg = gpui_kit::red();
        // Syntax: 0..5 kw, 10..20 string; Word bg: 11..19 (inside string) and 22..25 (plain).
        let merged = merge_highlights(&[(0..5, kw), (10..20, str_style)], &[11..19, 22..25], bg);
        let mut str_with_bg = str_style;
        str_with_bg.background_color = Some(bg);
        let plain_with_bg = HighlightStyle {
            background_color: Some(bg),
            ..Default::default()
        };
        assert_eq!(
            merged,
            vec![
                (0..5, kw),
                (10..11, str_style),
                (11..19, str_with_bg),
                (19..20, str_style),
                (22..25, plain_with_bg),
            ]
        );
    }

    #[test]
    fn slice_styles_splits_multiline_spans_onto_each_row() {
        let lines = [
            HighlightLine {
                kind: DiffLineKind::Context,
                text: "/* start",
            },
            HighlightLine {
                kind: DiffLineKind::Added,
                text: "end */",
            },
        ];
        let (doc, slots) = build_side_doc(&lines, false);
        assert_eq!(doc, "/* start\nend */");
        let cm = HighlightStyle {
            color: Some(gpui_kit::blue()),
            ..Default::default()
        };
        let mut out = vec![Vec::new(); 2];
        slice_styles_to_lines(&[(0..doc.len(), cm)], &slots, &lines, &mut out);
        assert_eq!(out[0], vec![(0..8, cm)]);
        assert_eq!(out[1], vec![(0..6, cm)]);
    }

    #[test]
    fn syntect_highlights_diff_languages_in_dark_theme() {
        use gpui_kit::base::text::CodeBlock;
        use gpui_kit::component::highlighter::HighlightTheme;
        use gpui_kit::component::text::shared_code_block_highlighter;

        let theme = HighlightTheme::default_dark();
        let hl = shared_code_block_highlighter(&theme);
        for (lang, code) in [
            ("typescript", "const x = \"hello\";\n"),
            (
                "swift",
                "let fileURL: URL\nprivate var offset: Int64 = 0\n// note\n",
            ),
            ("json", "{\n  \"title\": \"November meetup\"\n}\n"),
            (
                "html",
                "<article class=\"event\">\n  <h2>hi</h2>\n</article>\n",
            ),
            ("markdown", "- A `ping` that lands\n"),
            ("rust", "fn main() { let x = 42; }\n"),
        ] {
            let styles = hl(&CodeBlock::from_code(code, Some(lang)));
            let colored = styles.iter().filter(|(_, s)| s.color.is_some()).count();
            assert!(
                colored > 0,
                "expected coloured spans for `{lang}`, got {styles:?}"
            );
        }
    }
}
