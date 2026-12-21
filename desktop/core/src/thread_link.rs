// `threadbear://thread/<id>`, `threadbear://new?…`, `threadbear://settings[/<section>]`
// and `threadbear://sign-in[?page=<slug>[&owner=1]]`:
// links that act inside the app, a port of ThreadbearCore's ThreadLink.swift.
// BrowserBear's Open thread pill on an agent's Chrome tab opens one
// (`open threadbear://thread/<id>`), so the thread shows in the app rather
// than on the website. A link comes from outside the app, so all it can ever
// do is name a thread to show, fill in the new-thread box, open one of
// Settings' fixed sections, or open the browser sign-in approval modal (which
// carries no secret and never lets the link pick a host): anything else under
// the scheme (the phone's `threadbear://pair`) opens nothing here.

pub const SCHEME: &str = "threadbear";

/// The link for a thread.
pub fn url(thread_id: &str) -> String {
    format!("{SCHEME}://thread/{thread_id}")
}

/// The thread a link points at, or None for any other link
/// (`ThreadLink.threadId(from:)`). The scheme and the host are matched
/// whatever their case; the id is the path's first part.
pub fn thread_id(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once(':')?;
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    let rest = rest.strip_prefix("//")?;
    // Cut the query and fragment off first, as a URL parser does.
    let rest = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    // A user before the host, or a port after it, are still that host.
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    if !host.eq_ignore_ascii_case("thread") {
        return None;
    }
    let id = crate::open_policy::percent_decode(
        path.trim_start_matches('/').split('/').next().unwrap_or(""),
    );
    // Thread ids are UUIDs and the like: nothing that could be a path.
    if !is_thread_id(&id) {
        return None;
    }
    Some(id)
}

/// Whether `id` is shaped like a thread id: 1 to 64 letters, digits, `-`
/// and `_` (a runner's are UUIDs; the mock's and fixtures' are words). The
/// same rule as the backend's `isThreadId` (convex/runnerAccess.ts) and the
/// runner's (runner/src/thread-id.ts). Another runner's ids come through
/// the backend, and a compromised extra Mac can write any string there, so
/// an id from outside this runner is checked with this before it's kept:
/// one with a quote, a space, a `)` or a `$(` would otherwise end up in a
/// shell line (Copy debug info) or markdown (a thread chip).
pub fn is_thread_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// A `threadbear://new?text=…&project=…&folder=…` link: another app (Earshot's
/// Ask Claude, say) asking for a new thread with words already in its message
/// box. It only fills the box: nothing is sent until Mike presses Send, so a
/// link from anywhere can't start work. `project` is a project's id and
/// `folder` one of its folders; the app checks both against what it has.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NewThreadLink {
    pub text: String,
    pub project: Option<String>,
    pub folder: Option<String>,
}

/// The longest message a link may put in the box.
pub const NEW_THREAD_TEXT_MAX: usize = 20_000;

/// The new thread a link asks for, or None for any other link.
pub fn new_thread(url: &str) -> Option<NewThreadLink> {
    let (scheme, rest) = url.split_once(':')?;
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    let rest = rest.strip_prefix("//")?;
    let rest = &rest[..rest.find('#').unwrap_or(rest.len())];
    let (authority, query) = rest.split_once('?').unwrap_or((rest, ""));
    if !authority.trim_end_matches('/').eq_ignore_ascii_case("new") {
        return None;
    }
    let mut link = NewThreadLink::default();
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = crate::open_policy::percent_decode(&value.replace('+', " "));
        match key {
            "text" => {
                link.text = plain_words(&value)
                    .chars()
                    .take(NEW_THREAD_TEXT_MAX)
                    .collect()
            }
            "project" if is_thread_id(&value) => link.project = Some(value),
            "folder" if !value.is_empty() => link.folder = Some(value),
            _ => {}
        }
    }
    Some(link)
}

/// A link's words as plain lines: `\r\n`, `\r` and the line and paragraph
/// separators made `\n`, and control characters and every character Unicode
/// draws as nothing taken out, so what shows in the box is all Send carries.
/// Any page can open a link, and a right-to-left override, an escape or a run
/// of tag characters could otherwise reorder or hide what Mike reads before
/// sending (Codex's review, 1 Dec 2026). The iPhone's
/// `NewThreadLink.plain` keeps the same list.
fn plain_words(text: &str) -> String {
    text.replace("\r\n", "\n")
        .chars()
        .map(|c| match c {
            '\r' | '\u{2028}' | '\u{2029}' => '\n',
            c => c,
        })
        .filter(|c| matches!(c, '\n' | '\t') || !(c.is_control() || draws_as_nothing(*c)))
        .collect()
}

/// Unicode's Default_Ignorable_Code_Point (DerivedCoreProperties.txt): soft
/// hyphens, joiners, direction marks and overrides, variation selectors, tag
/// characters and the rest that show nothing. Emoji lose their joiners.
fn draws_as_nothing(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x034F | 0x061C | 0x115F..=0x1160 | 0x17B4..=0x17B5 | 0x180B..=0x180F
        | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x206F | 0x3164 | 0xFE00..=0xFE0F
        | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFF8 | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A
        | 0xE0000..=0xE0FFF)
}

/// A `threadbear://settings[/<section>]` link: Settings opened on one of its
/// fixed sections. The section is only named here; the app matches it against
/// its fixed tabs so an unknown name opens nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsLink {
    /// The section's name (lowercased), or None for General.
    pub tab: Option<String>,
}

/// The Settings section a link asks for, or None for any other link. The
/// scheme and host are matched case-insensitively; the optional section is the
/// single path segment, percent-decoded and lowercased.
pub fn settings(url: &str) -> Option<SettingsLink> {
    let (scheme, rest) = url.split_once(':')?;
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    let rest = rest.strip_prefix("//")?;
    // Cut query and fragment off first, as a URL parser does.
    let rest = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    if !host.eq_ignore_ascii_case("settings") {
        return None;
    }
    let mut parts = path
        .trim_start_matches('/')
        .split('/')
        .filter(|p| !p.is_empty());
    let Some(first) = parts.next() else {
        return Some(SettingsLink { tab: None });
    };
    if parts.next().is_some() {
        return None;
    }
    let tab = crate::open_policy::percent_decode(first).to_ascii_lowercase();
    if tab.contains('/') {
        return None;
    }
    Some(SettingsLink { tab: Some(tab) })
}

/// Whether `slug` is an artifact page slug: 32 lowercase ASCII hex characters
/// (`convex/artifactPage.ts`, `ARTIFACT_SLUG`).
pub fn is_artifact_slug(slug: &str) -> bool {
    slug.len() == 32 && slug.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A `threadbear://sign-in[?page=<slug>[&owner=1]]` link: a private HTML page
/// or the unsigned website asking Threadbear to pop a confirmation modal and
/// open the user's own browser signed in on this Mac's own configured site.
/// Carries no secret and no host, so a spoofed link from any page cannot send
/// credentials anywhere else.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SignInLink {
    /// Optional 32-hex artifact slug (`/a/<slug>`).
    pub page: Option<String>,
    /// True when returning to `?owner=1` on a public page with tables.
    pub owner: bool,
}

impl SignInLink {
    /// The relative path to open after signing in, if the link named a valid
    /// artifact page.
    pub fn next_path(&self) -> Option<String> {
        let slug = self.page.as_deref()?;
        if self.owner {
            Some(format!("/a/{slug}?owner=1"))
        } else {
            Some(format!("/a/{slug}"))
        }
    }

    /// Short display text for the approval modal's Page row.
    pub fn display_page(&self) -> Option<String> {
        let slug = self.page.as_deref()?;
        let short = format!("/a/{}\u{2026}{}", &slug[..4], &slug[slug.len() - 4..]);
        if self.owner {
            Some(format!("{short} (owner)"))
        } else {
            Some(short)
        }
    }
}

/// The browser sign-in request a link asks for, or None for any other link.
/// Matches `threadbear://sign-in` (optional trailing `/`, no path segments).
/// Only a valid 32-hex `page` slug and `owner=1` (when `page` is valid) are
/// kept; everything else is dropped.
pub fn sign_in(url: &str) -> Option<SignInLink> {
    let (scheme, rest) = url.split_once(':')?;
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    let rest = rest.strip_prefix("//")?;
    let rest = &rest[..rest.find('#').unwrap_or(rest.len())];
    let (authority_and_path, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (authority, path) = authority_and_path.split_at(
        authority_and_path
            .find('/')
            .unwrap_or(authority_and_path.len()),
    );
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    if !host.eq_ignore_ascii_case("sign-in") {
        return None;
    }
    if !path.is_empty() && path != "/" {
        return None;
    }
    let mut link = SignInLink::default();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = crate::open_policy::percent_decode(value);
        match key {
            "page" if is_artifact_slug(&value) => link.page = Some(value),
            "owner" if value == "1" => link.owner = true,
            _ => {}
        }
    }
    if link.page.is_none() {
        link.owner = false;
    }
    Some(link)
}

/// Attaches `&next=<encoded-path>` to the `#code=...` fragment of a runner's
/// `signInLink` when returning to an artifact page, leaving the host and code
/// untouched.
pub fn attach_sign_in_next(sign_in_link: &str, target: &SignInLink) -> String {
    let Some(next) = target.next_path() else {
        return sign_in_link.to_owned();
    };
    if !sign_in_link.contains("#code=") {
        return sign_in_link.to_owned();
    }
    let encoded = next
        .replace('/', "%2F")
        .replace('?', "%3F")
        .replace('=', "%3D");
    format!("{sign_in_link}&next={encoded}")
}

/// The last thread among links the system handed over at once, as the Swift
/// app's `application(_:open:)` takes the last of them.
pub fn last_thread<'a>(urls: impl IntoIterator<Item = &'a str>) -> Option<String> {
    urls.into_iter().filter_map(thread_id).last()
}

/// Why a reply's `thread:` link opened nothing, matching `matches` of the
/// threads in the sidebar (none, or more than one), as the Swift app's
/// error bar says it (`TranscriptController.openThreadLink`).
pub fn unopened_link_message(matches: usize) -> String {
    if matches == 0 {
        "That thread isn't in your sidebar, so it can't open here. Check the thread ID in the link. The thread may also have been deleted or archived on another machine.".to_owned()
    } else {
        format!("That link matches {matches} threads, so none was opened.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_thread_link_fills_the_box() {
        let link = new_thread("threadbear://new?project=p_d7b98e86&folder=~%2Fdev%2Fme%2Fearshot&text=Who%20was%20this%3F%0Aa+b%2Bc%20%E2%9C%B3").unwrap();
        assert_eq!(link.text, "Who was this?\na b+c \u{2733}");
        assert_eq!(link.project.as_deref(), Some("p_d7b98e86"));
        assert_eq!(link.folder.as_deref(), Some("~/dev/me/earshot"));
        assert_eq!(new_thread("THREADBEAR://New/?text=hi").unwrap().text, "hi");
        // A project id that isn't one is dropped, not passed on.
        assert_eq!(
            new_thread("threadbear://new?project=..%2Fx&text=hi")
                .unwrap()
                .project,
            None
        );
        assert_eq!(new_thread("threadbear://thread/abc"), None);
        assert_eq!(new_thread("https://new?text=hi"), None);
        // Not a thread link either.
        assert_eq!(thread_id("threadbear://new?text=hi"), None);
        let long = format!(
            "threadbear://new?text={}",
            "a".repeat(NEW_THREAD_TEXT_MAX + 5)
        );
        assert_eq!(new_thread(&long).unwrap().text.len(), NEW_THREAD_TEXT_MAX);
    }

    #[test]
    fn a_new_thread_link_hides_nothing_in_the_box() {
        // Control and direction-changing characters could hide or reorder
        // words that Send would still carry, so they're taken out; line
        // breaks and tabs stay (David Clark's fork, 25 Nov 2026).
        let link = new_thread(
            "threadbear://new?text=ok%E2%80%AEevil%00%1B[31m%E2%80%8B%EF%BB%BF%E2%81%A6x%0D%0Anext%0Done%09tab",
        )
        .unwrap();
        assert_eq!(link.text, "okevil[31mx\nnext\none\ttab");
        // Codex's review: Arabic letter mark, word joiner, soft hyphen,
        // variation selectors and tag characters show nothing too.
        let link = new_thread(
            "threadbear://new?text=Pay%20%D8%9C1-2%20de%E2%81%A0le%C2%ADte%EF%B8%80%F3%A0%84%80Review%F3%A0%81%B2%F3%A0%81%AD%E2%80%A8end",
        )
        .unwrap();
        assert_eq!(link.text, "Pay 1-2 deleteReview\nend");
    }

    #[test]
    fn a_new_thread_link_reads_the_same_as_on_the_iphone() {
        // ios/Threadbear/ThreadbearApp.swift's NewThreadLink reads these the
        // same way (1 Dec 2026).
        for (query, words) in [
            ("text=a+b", "a b"),
            ("text=a%2Bb", "a+b"),
            ("text=review&text=delete", "delete"),
            ("text=review%FFdelete", "review\u{FFFD}delete"),
            ("text=100%25+off%zz%4", "100% off%zz%4"),
        ] {
            let url = format!("threadbear://new?{query}");
            assert_eq!(new_thread(&url).unwrap().text, words, "{query}");
        }
    }

    #[test]
    fn a_settings_link_names_its_section() {
        assert_eq!(settings("threadbear://settings").unwrap().tab, None);
        assert_eq!(settings("threadbear://settings/").unwrap().tab, None);
        assert_eq!(
            settings("threadbear://settings/general")
                .unwrap()
                .tab
                .as_deref(),
            Some("general")
        );
        assert_eq!(
            settings("THREADBEAR://Settings/Keyboard?from=link#top")
                .unwrap()
                .tab
                .as_deref(),
            Some("keyboard"),
            "scheme and host in any case; section lowercased"
        );
        assert_eq!(
            settings("threadbear://settings/models/")
                .unwrap()
                .tab
                .as_deref(),
            Some("models")
        );
    }

    #[test]
    fn other_links_name_no_settings() {
        for link in [
            "threadbear://thread/abc",
            "threadbear://new?text=hi",
            "threadbear://pair?url=x",
            "threadbear://settings/models/extra",
            "threadbear://settings/models%2Fextra",
            "threadbear:settings/general",
            "https://settings/general",
            "settings/general",
            "",
        ] {
            assert_eq!(settings(link), None, "{link}");
        }
    }

    #[test]
    fn a_link_that_opens_nothing_says_why() {
        assert!(unopened_link_message(0).starts_with("That thread isn't in your sidebar"));
        assert_eq!(
            unopened_link_message(3),
            "That link matches 3 threads, so none was opened."
        );
    }

    #[test]
    fn a_thread_link_names_its_thread() {
        let id = "0cf430ac-f429-4b2e-9c1d-2f6a8b7c9d0e";
        assert_eq!(thread_id(&url(id)).as_deref(), Some(id));
        assert_eq!(
            thread_id("THREADBEAR://Thread/abc_1").as_deref(),
            Some("abc_1"),
            "scheme and host in any case"
        );
        assert_eq!(
            thread_id("threadbear://thread/abc/more").as_deref(),
            Some("abc"),
            "the path's first part"
        );
        assert_eq!(
            thread_id("threadbear://thread/abc?from=pill#top").as_deref(),
            Some("abc")
        );
        assert_eq!(
            thread_id("threadbear://thread/abc/").as_deref(),
            Some("abc")
        );
    }

    #[test]
    fn other_links_name_no_thread() {
        for link in [
            "threadbear://pair?url=https%3A%2F%2Fx.convex.cloud&token=tb_1",
            "threadbear://other?url=x",
            "threadbear://thread",
            "threadbear://thread/",
            "threadbear:thread/abc",
            "https://thread/abc",
            "thread/abc",
            "",
        ] {
            assert_eq!(thread_id(link), None, "{link}");
        }
    }

    #[test]
    fn nothing_that_could_be_a_path_or_more_gets_through() {
        for link in [
            "threadbear://thread/..",
            "threadbear://thread/a%2Fb",
            "threadbear://thread/a%20b",
            "threadbear://thread/a.b",
            "threadbear://thread/%2e%2e",
            "threadbear://thread/a;rm",
        ] {
            assert_eq!(thread_id(link), None, "{link}");
        }
    }

    #[test]
    fn the_last_thread_link_of_several_wins() {
        let links = [
            "threadbear://thread/one",
            "https://example.com",
            "threadbear://thread/two",
            "threadbear://pair?x",
        ];
        assert_eq!(last_thread(links).as_deref(), Some("two"));
        assert_eq!(last_thread(["https://example.com"]), None);
    }

    #[test]
    fn a_sign_in_link_takes_only_a_valid_page_slug_and_owner_flag() {
        let slug = "8fd09e30f5903a93471048c1c6c32d33";
        assert_eq!(
            sign_in("threadbear://sign-in"),
            Some(SignInLink {
                page: None,
                owner: false
            })
        );
        assert_eq!(
            sign_in("THREADBEAR://Sign-In/"),
            Some(SignInLink {
                page: None,
                owner: false
            })
        );
        let page_link = sign_in(&format!("threadbear://sign-in?page={slug}")).unwrap();
        assert_eq!(page_link.page.as_deref(), Some(slug));
        assert!(!page_link.owner);
        assert_eq!(
            page_link.next_path().as_deref(),
            Some("/a/8fd09e30f5903a93471048c1c6c32d33")
        );
        assert_eq!(
            page_link.display_page().as_deref(),
            Some("/a/8fd0\u{2026}2d33")
        );

        let owner_link =
            sign_in(&format!("threadbear://sign-in?page={slug}&owner=1#ignored")).unwrap();
        assert_eq!(owner_link.page.as_deref(), Some(slug));
        assert!(owner_link.owner);
        assert_eq!(
            owner_link.next_path().as_deref(),
            Some("/a/8fd09e30f5903a93471048c1c6c32d33?owner=1")
        );
        assert_eq!(
            owner_link.display_page().as_deref(),
            Some("/a/8fd0\u{2026}2d33 (owner)")
        );

        // Bad slugs or owner=1 without a valid slug are dropped safely.
        for bad_page in [
            "../evil",
            "8FD09E30F5903A93471048C1C6C32D33",
            "8fd09e30",
            "https://evil.example",
            "8fd09e30f5903a93471048c1c6c32d33/extra",
        ] {
            let parsed = sign_in(&format!("threadbear://sign-in?page={bad_page}&owner=1")).unwrap();
            assert_eq!(parsed.page, None, "{bad_page}");
            assert!(!parsed.owner, "{bad_page}");
        }
        let owner_only = sign_in("threadbear://sign-in?owner=1&host=evil.example").unwrap();
        assert_eq!(owner_only, SignInLink::default());
    }

    #[test]
    fn other_links_are_not_sign_in_links() {
        for link in [
            "threadbear://sign-in/extra",
            "threadbear://settings/devices",
            "threadbear://pair?url=x&token=y",
            "threadbear:sign-in",
            "https://sign-in",
            "",
        ] {
            assert_eq!(sign_in(link), None, "{link}");
        }
    }

    #[test]
    fn attach_sign_in_next_appends_encoded_target_only_to_code_links() {
        let base = "https://example.convex.site/#code=tbp_0123456789abcdef";
        assert_eq!(attach_sign_in_next(base, &SignInLink::default()), base);

        let slug = "8fd09e30f5903a93471048c1c6c32d33".to_owned();
        assert_eq!(
            attach_sign_in_next(
                base,
                &SignInLink {
                    page: Some(slug.clone()),
                    owner: false
                }
            ),
            format!("{base}&next=%2Fa%2F{slug}")
        );
        assert_eq!(
            attach_sign_in_next(
                base,
                &SignInLink {
                    page: Some(slug.clone()),
                    owner: true
                }
            ),
            format!("{base}&next=%2Fa%2F{slug}%3Fowner%3D1")
        );
        // Never appends to a link without a #code= fragment.
        let plain = "https://example.convex.site/";
        assert_eq!(
            attach_sign_in_next(
                plain,
                &SignInLink {
                    page: Some(slug),
                    owner: false
                }
            ),
            plain
        );
    }
}
