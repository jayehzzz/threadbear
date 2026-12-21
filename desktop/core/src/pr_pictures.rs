//! The pictures in a PR's description and comments, as the PR panel shows
//! them (pull_requests.rs), markdown's `![](…)` and HTML's `<img>` alike (the
//! kit reads both). Mike, 18 Dec 2026: a PR's screenshots table drew as an
//! empty grid, because every rich text view draws nothing for a picture it
//! names (open_gate.rs, `no_pictures`).
//!
//! Only GitHub's own picture addresses are fetched: what github.com shows
//! for the same words. A picture from anywhere else would tell that server
//! the PR was opened, as a tracking pixel in an email does, so it's still
//! left out. GitHub sends other sites' pictures through its own proxy
//! (camo), which is allowed: a camo address in the words loads as it would
//! on github.com, through GitHub, never from this Mac.

/// GitHub's hosts that serve pictures as they are.
const PICTURE_HOSTS: &[&str] = &[
    "raw.githubusercontent.com",
    "user-images.githubusercontent.com",
    "private-user-images.githubusercontent.com",
    "camo.githubusercontent.com",
    "avatars.githubusercontent.com",
    "media.githubusercontent.com",
    "objects.githubusercontent.com",
];

/// The address the panel fetches a picture from, for one GitHub would show,
/// or `None`. A `github.com/<owner>/<repo>/blob/…` file is asked for as
/// `raw/…`, the picture itself rather than the page about it.
pub fn picture_url(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let url = url.split('#').next().unwrap_or(url);
    let rest = rest.split('#').next().unwrap_or(rest);
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    // No login or port, and nothing that isn't a plain host name.
    if authority.is_empty()
        || !authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        || url
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return None;
    }
    let host = authority.to_ascii_lowercase();
    // No `..`, nor an encoded `.`, `/` or `\`, to step out of the paths
    // below. In the path only: a signed address's query has `%2F`s.
    let path = path.split('?').next().unwrap_or(path);
    let lower = path.to_ascii_lowercase();
    if path.split('/').any(|part| part == "." || part == "..")
        || ["%2e", "%2f", "%5c", "\\"]
            .iter()
            .any(|bad| lower.contains(bad))
    {
        return None;
    }
    if PICTURE_HOSTS.contains(&host.as_str()) {
        return Some(url.to_owned());
    }
    if host != "github.com" {
        return None;
    }
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        // A picture dropped into a comment.
        ["user-attachments", "assets", id] if !id.is_empty() => Some(url.to_owned()),
        // One dropped in before user-attachments, and a repo's own file.
        [owner, repo, "assets", rest @ ..] | [owner, repo, "raw", rest @ ..]
            if filled(&[*owner, *repo]) && rest.len() >= 2 && filled(rest) =>
        {
            Some(url.to_owned())
        }
        [owner, repo, "blob", rest @ ..]
            if filled(&[*owner, *repo]) && rest.len() >= 2 && filled(rest) =>
        {
            // This `blob` segment, not an owner or repo of that name.
            let at = "https://".len() + authority.len() + 1 + owner.len() + 1 + repo.len();
            let after = url.get(at..)?.strip_prefix("/blob/")?;
            Some(format!("{}/raw/{after}", &url[..at]))
        }
        _ => None,
    }
}

fn filled(parts: &[&str]) -> bool {
    parts.iter().all(|part| !part.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repos_file_is_fetched_as_itself() {
        assert_eq!(
            picture_url("https://github.com/mikecann/site/blob/pr-assets/pr-88/a.png?raw=true")
                .as_deref(),
            Some("https://github.com/mikecann/site/raw/pr-assets/pr-88/a.png?raw=true")
        );
        assert_eq!(
            picture_url("https://github.com/blob/blob/blob/main/a.png").as_deref(),
            Some("https://github.com/blob/blob/raw/main/a.png")
        );
        assert_eq!(
            picture_url("https://github.com/o/r/raw/main/a.png").as_deref(),
            Some("https://github.com/o/r/raw/main/a.png")
        );
        assert_eq!(
            picture_url("https://raw.githubusercontent.com/o/r/main/a.png#top").as_deref(),
            Some("https://raw.githubusercontent.com/o/r/main/a.png")
        );
    }

    #[test]
    fn dropped_in_pictures_are_fetched() {
        for url in [
            "https://github.com/user-attachments/assets/2f0c-11",
            "https://github.com/o/r/assets/123/2f0c-11",
            "https://user-images.githubusercontent.com/1/2.png",
            "https://camo.githubusercontent.com/abc/def",
            "https://objects.githubusercontent.com/a/2?X-Amz-Credential=x%2F2026%2Fs3&t=image%2Fpng",
        ] {
            assert_eq!(picture_url(url).as_deref(), Some(url), "{url}");
        }
    }

    #[test]
    fn anywhere_else_is_left_out() {
        for url in [
            "http://raw.githubusercontent.com/o/r/main/a.png",
            "https://example.com/a.png",
            "https://tracker.example/github.com/o/r/raw/main/a.png",
            "https://raw.githubusercontent.com.evil.example/a.png",
            "https://user@raw.githubusercontent.com/a.png",
            "https://raw.githubusercontent.com:8443/a.png",
            "https://github.com/o/r/pull/1",
            "https://github.com/o/r",
            "https://github.com/o/r/blob/main",
            "data:image/png;base64,AAAA",
            "file:///etc/passwd",
            "/local/a.png",
        ] {
            assert_eq!(picture_url(url), None, "{url}");
        }
    }

    #[test]
    fn half_a_github_path_isnt_fetched() {
        for url in [
            "https://github.com/acme/app/assets",
            "https://github.com/acme/app/assets/1",
            "https://github.com/acme/app/raw/main",
            "https://github.com/acme/app/raw//a.png",
            "https://github.com/acme//raw/main/a.png",
            "https://github.com/user-attachments/assets/",
            "https://github.com/user-attachments/assets/x/y",
            "https://github.com/user-attachments/assets/..",
            "https://github.com/o/r/raw/a/../../../settings",
            "https://github.com/o/r/blob/a/%2e%2e/%2E%2E/x",
            "https://raw.githubusercontent.com/o/r/main/..%2fx",
        ] {
            assert_eq!(picture_url(url), None, "{url}");
        }
    }
}
