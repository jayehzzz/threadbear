//! A task's number in a reply (`#67`) as a link the transcript draws as a
//! pill (the app's task_pills.rs). A pull request is a number too, so one
//! inside a link, in code, or named as a PR or an issue is left alone.
use std::borrow::Cow;

/// The scheme of a pill's link: `[#67](tbtask:67)`.
pub const SCHEME: &str = "tbtask:";

/// The task number a pill's link names.
pub fn number_of(url: &str) -> Option<u64> {
    url.strip_prefix(SCHEME)?.parse().ok()
}

/// `text` with each `#N` that `known` says is a task as a pill's link, and
/// the numbers linked, in order. `text` as it was when there are none.
pub fn with_task_links<'a>(text: &'a str, known: &dyn Fn(u64) -> bool) -> (Cow<'a, str>, Vec<u64>) {
    // Most replies name no task: don't parse those.
    if mentions(text, 0, text.len(), known).is_empty() {
        return (Cow::Borrowed(text), Vec::new());
    }
    let Ok(tree) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
        return (Cow::Borrowed(text), Vec::new());
    };
    let mut found = Vec::new();
    collect(&tree, text, known, &mut found);
    found.sort_by_key(|(start, _, _)| *start);
    if found.is_empty() {
        return (Cow::Borrowed(text), Vec::new());
    }
    let mut out = String::with_capacity(text.len() + found.len() * 16);
    let mut from = 0;
    for (start, end, n) in &found {
        out.push_str(&text[from..*start]);
        out.push_str(&format!("[#{n}]({SCHEME}{n})"));
        from = *end;
    }
    out.push_str(&text[from..]);
    (
        Cow::Owned(out),
        found.into_iter().map(|(_, _, n)| n).collect(),
    )
}

/// Each `#N` in plain words (no Markdown in them) that `known` says is a
/// task's, as (start, end, N): a done card's follow-up, between its links.
pub fn task_numbers(words: &str, known: &dyn Fn(u64) -> bool) -> Vec<(usize, usize, u64)> {
    mentions(words, 0, words.len(), known)
}

// Plain words only: a link's own words, code and raw HTML are other nodes.
fn collect(
    node: &markdown::mdast::Node,
    text: &str,
    known: &dyn Fn(u64) -> bool,
    found: &mut Vec<(usize, usize, u64)>,
) {
    use markdown::mdast::Node;
    match node {
        Node::Link(_) | Node::LinkReference(_) => {}
        Node::Text(words) => {
            if let Some(at) = &words.position {
                let (start, end) = (at.start.offset, at.end.offset);
                if start <= end && text.is_char_boundary(start) && text.is_char_boundary(end) {
                    found.extend(mentions(text, start, end, known));
                }
            }
        }
        _ => {
            for child in node.children().into_iter().flatten() {
                collect(child, text, known, found);
            }
        }
    }
}

/// Each `#N` between `from` and `to` that is a task's: (start, end, N).
fn mentions(
    text: &str,
    from: usize,
    to: usize,
    known: &dyn Fn(u64) -> bool,
) -> Vec<(usize, usize, u64)> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = from;
    while i < to {
        if bytes[i] != b'#' {
            i += 1;
            continue;
        }
        let digits = bytes[i + 1..to]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        let end = i + 1 + digits;
        let before = text[..i].chars().next_back();
        let after = text[end..].chars().next();
        // `owner/repo#12`, `a#1`, `##3`, `\#4` and `#12abc` are something else.
        let alone = before.is_none_or(|c| !c.is_alphanumeric() && !"#/\\&_-".contains(c))
            && after.is_none_or(|c| !c.is_alphanumeric() && c != '_');
        if (1..=9).contains(&digits) && alone && !named_otherwise(&text[..i]) {
            if let Some(n) = text[i + 1..end].parse().ok().filter(|n| known(*n)) {
                out.push((i, end, n));
            }
        }
        i = end.max(i + 1);
    }
    out
}

// "PR #67", "pull request #67" and "issue #67" are GitHub's numbers.
pub(crate) fn named_otherwise(before: &str) -> bool {
    names_pr(before) || ends_with_word(before, &["issue", "issues"])
}

/// "PR #67" and "pull request #67", but not "issue #67".
pub(crate) fn names_pr(before: &str) -> bool {
    ends_with_word(
        before,
        &["pr", "prs", "pull request", "pull requests", "pull"],
    )
}

fn ends_with_word(before: &str, words: &[&str]) -> bool {
    let tail: String = before
        .trim_end()
        .chars()
        .rev()
        .take(14)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<String>()
        .to_lowercase();
    words.iter().any(|word| {
        tail.strip_suffix(word).is_some_and(|rest| {
            rest.chars()
                .next_back()
                .is_none_or(|c| !c.is_alphanumeric())
        })
    })
}

/// The first few words of a task's title for its pill, with an ellipsis
/// when some are left off.
pub fn short_title(title: &str) -> String {
    const ROOM: usize = 22;
    let title = title.trim();
    if title.chars().count() <= ROOM {
        return title.to_owned();
    }
    let mut out = String::new();
    for word in title.split_whitespace() {
        let more = out.chars().count() + word.chars().count() + usize::from(!out.is_empty());
        if more > ROOM {
            break;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    if out.is_empty() {
        out = title.chars().take(ROOM).collect();
    }
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(text: &str) -> (String, Vec<u64>) {
        let (out, found) = with_task_links(text, &|n| n == 67 || n == 69);
        (out.into_owned(), found)
    }

    #[test]
    fn a_task_number_in_a_sentence_is_linked() {
        assert_eq!(
            link("Ready for the move #67. New: (#69), **#67**, not #70."),
            (
                "Ready for the move [#67](tbtask:67). New: ([#69](tbtask:69)), **[#67](tbtask:67)**, not #70.".to_owned(),
                vec![67, 69, 67]
            )
        );
        assert_eq!(number_of("tbtask:67"), Some(67));
        assert_eq!(number_of("https://x.y/67"), None);
    }

    #[test]
    fn a_pull_request_with_a_tasks_number_is_left_alone() {
        for text in [
            "Merged in [#67](https://github.com/acme/app/pull/67).",
            "Merged in PR #67 and pull request #67, closing issue #67.",
            "See acme/app#67, `#67` and a#67 or #67b.",
            "```\n#67\n```",
            "No tasks here, only #5.",
        ] {
            let (out, found) = with_task_links(text, &|n| n == 67);
            assert!(matches!(out, Cow::Borrowed(_)), "{text}");
            assert!(found.is_empty(), "{text}");
        }
        assert_eq!(
            link("Sprint #67 beside [#67](https://github.com/a/b/pull/67)").0,
            "Sprint [#67](tbtask:67) beside [#67](https://github.com/a/b/pull/67)"
        );
    }

    #[test]
    fn a_pill_has_the_first_few_words() {
        assert_eq!(short_title("Fix the build"), "Fix the build");
        assert_eq!(
            short_title("Keep mail and MessageBear checks working when PlugBear stops"),
            "Keep mail and…"
        );
        assert_eq!(
            short_title("Verify the watcher and scheduled briefs"),
            "Verify the watcher and…"
        );
        assert_eq!(
            short_title("Supercalifragilisticexpialidocious words"),
            "Supercalifragilisticex…"
        );
    }
}
