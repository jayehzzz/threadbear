// What the GPUI app hands to the system, and when it asks first: the rules of
// the Swift app's OpenGate and LinkPolicy (SECURITY.md, "Your Mac and phone
// from links and files"), with no UI in them so they can be tested anywhere.
// `desktop/gpui/src/open_gate.rs` is the only place that acts on them, and
// `tests/open_gate_source.rs` fails on an opener anywhere else.
//
// A link or path can come from an agent's words, a cloned repo's skill, a
// patch, the backend or another Mac's runner, and the system opener runs
// whatever app it has for the target: a `file://` URL to a `.command` runs it
// in Terminal, an `.app` launches, and a `#` left unescaped in a URL built by
// pasting a path in makes `Inspect.app#help/SKILL.md` open `Inspect.app`
// (Daybreak, 9 Nov 2026, findings 58, 59 and 64). So:
//
// - web addresses (http, https with a host) open in the browser;
// - any other scheme starts its app only once Mike says yes to that link;
// - a file is looked at after its symlinks are followed, and that real file
//   is what opens, through a URL built here from the path, never by pasting
//   a path into `file://`. A known kind of document opens; anything else (a
//   program, a bundle, a script, a kind it can't place, a document whose app
//   runs it) asks first, and another Mac's path never opens here.
use std::path::{Path, PathBuf};

/// Whose link or file it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    /// This runner's thread, a pin, a folder Mike's browsing: a program asks.
    ThisMac,
    /// A thread on another runner. Its paths name files on that machine, so
    /// none opens here; its web links still do, and other links ask.
    OtherMac,
}

/// What a link is, for opening it (`LinkPolicy.Kind`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkKind {
    /// http or https with a host: the browser, without asking.
    Web(String),
    /// A `file:` URL or a bare path: its decoded path, without the ?query or
    /// #fragment, which never name part of the file.
    File(String),
    /// Any other scheme (`mailto:`, `slack:`): it starts another app, which
    /// acts on what the link says, so only once Mike says yes to it.
    Ask(String),
    /// Nothing that can be opened.
    Refuse,
}

/// The longest link looked at (`LinkPolicy.web`'s limit).
const MAX_LINK: usize = 8_192;
/// The longest link that asks: its question shows all of it, and has to fit
/// on the screen, in an alert that doesn't scroll (Daybreak 167; Gemini's
/// review). A real `mailto:` or app link is a few hundred at most.
pub const MAX_ASK_LINK: usize = 1_024;

/// Whether `text` has a character that hides or reorders what's around it:
/// a control (a line break, a tab), a bidi override or isolate, a zero-width
/// or other format character (Unicode's Cf), a line or paragraph separator.
/// A link with one, asked about, could show one thing and open another
/// (Daybreak 167, 22 Nov 2026). Android and the iPhone ask Unicode for the
/// same categories.
pub fn hides_text(text: &str) -> bool {
    text.chars().any(hides)
}

/// One character `hides_text` looks for.
pub(crate) fn hides(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
            0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x890..=0x891 | 0x8E2 | 0x180E
            | 0x200B..=0x200F | 0x2028..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F
            | 0xFEFF | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F)
}

/// A character that shows as nothing in a file's name, though it isn't one
/// `hides_text` looks for: the rest of Unicode's default ignorables (the
/// blank fillers, the combining grapheme joiner, Khmer's silent vowels,
/// variation selectors, the unassigned ones a later Unicode may use),
/// Braille's empty pattern and the object replacement character, which
/// AppKit draws as nothing. A run of them reads as a gap that could push a
/// name's real ending out of sight, or sits unseen in a name that then reads
/// as another's (Codex's and Gemini's reviews of the Daybreak 235 fix).
/// Spaces aren't among them: they show as what they are, and the Mac's own
/// screenshots have a narrow no-break one (U+202F) before "PM".
fn blank(c: char) -> bool {
    let v = c as u32;
    crate::reducer::card_text::is_default_ignorable(v) || v == 0x2800 || v == 0xFFFC
}

/// Whether a file's name or path has a character `visible` would spell out.
pub fn hides_in_name(text: &str) -> bool {
    text.chars().any(|c| hides(c) || blank(c))
}

/// `text` for a question or a note, with every character that hides or
/// reorders text (`hides_text`, a blank filler) spelled out as `[U+202E]`,
/// so a file's name, its folder or its app reads as the characters it has,
/// in the order it has them: a right-to-left override in
/// `report\u{202E}fdp.command` would show it as `reportdnammoc.pdf`, and a
/// line break could start a line of its own (Daybreak 235, 7 Dec 2026).
pub fn visible(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if hides(c) || blank(c) {
            out.push_str(&format!("[U+{:04X}]", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// What `url` is. A link with no scheme is a path, relative or not; the
/// caller resolves a relative one against the thread's folder.
pub fn link_kind(url: &str) -> LinkKind {
    // Checked as given, before the spaces round it are trimmed: a tab or
    // line break at either end is refused, not cleaned (Codex's review).
    if url.encode_utf16().count() > MAX_LINK || hides_text(url) {
        return LinkKind::Refuse;
    }
    let url = url.trim();
    if url.is_empty() {
        return LinkKind::Refuse;
    }
    match scheme(url) {
        // A link to a place in the page itself (`#usage`) names no file.
        None => file_kind(url_path(url)),
        Some(s) if s == "http" || s == "https" => {
            if crate::reducer::event::is_web_address(url) {
                LinkKind::Web(url.to_owned())
            } else {
                LinkKind::Refuse
            }
        }
        Some(s) if s == "file" => {
            let rest = &url[5..];
            // file:///a/b and file:/a/b name /a/b; file://host/a names a
            // file on another machine, which isn't opened from here.
            let path = if let Some(after) = rest.strip_prefix("//") {
                let (host, path) = after
                    .find('/')
                    .map_or((after, ""), |i| (&after[..i], &after[i..]));
                if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                    return LinkKind::Refuse;
                }
                path
            } else {
                rest
            };
            let path = url_path(path);
            #[cfg(windows)]
            let path = if path.starts_with('/') && crate::reducer::text::is_windows_path(&path[1..])
            {
                path[1..].to_owned()
            } else {
                path
            };
            file_kind(path)
        }
        // A Windows path's drive letter reads as a one-letter scheme.
        Some(s) if s.len() == 1 && url[2..].starts_with(['/', '\\']) => file_kind(url.to_owned()),
        // A drive-relative path is still a file, never an app's scheme.
        // Its missing root (or an embedded device name) is refused below.
        Some(s) if cfg!(windows) && s.len() == 1 => file_kind(url.to_owned()),
        // Counted as the phones and the website count it (UTF-16).
        // One that asks is printable ASCII only: a space, a blank filler
        // (U+2800, U+3164) or a run of wide letters could push the rest of
        // it out of sight in the question (Gemini's reviews). A real link
        // percent-encodes anything else.
        Some(_) if url.len() > MAX_ASK_LINK || !url.bytes().all(|b| (b'!'..=b'~').contains(&b)) => {
            LinkKind::Refuse
        }
        Some(_) => LinkKind::Ask(url.to_owned()),
    }
}

/// A link's file, looked at again once decoded: `%0A`, `%09` or
/// `%E2%80%AE` is printable ASCII in the link and a line break, a tab or a
/// right-to-left override in the name, and a byte that isn't UTF-8 decodes
/// to U+FFFD, which another file's name could have (Daybreak 235).
fn file_kind(path: String) -> LinkKind {
    if path.is_empty() || hides_in_name(&path) || path.contains('\u{FFFD}') {
        LinkKind::Refuse
    } else {
        LinkKind::File(path)
    }
}

/// The scheme of a URL, lowercased, or None for a path.
fn scheme(url: &str) -> Option<String> {
    let (s, _) = url.split_once(':')?;
    let mut chars = s.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    {
        return None;
    }
    Some(s.to_ascii_lowercase())
}

/// The path part of a URL: cut at the first `?` or `#` before anything is
/// decoded, as a URL parser does, so a `%23` in a name stays part of it and
/// what's opened is what was looked at.
fn url_path(url: &str) -> String {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    percent_decode(&url[..end])
}

/// `%20` and the like. Bytes that don't make UTF-8 are replaced, never dropped.
pub fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(v) = bytes
                .get(i + 1..i + 3)
                .and_then(|h| std::str::from_utf8(h).ok())
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A path as a `file://` URL: every byte but letters, digits and `/-_.~`
/// percent-encoded, so `#`, `?`, `%` and spaces stay part of the name. The
/// only way the app makes a file URL (`URL(fileURLWithPath:)`).
pub fn file_url(path: &str) -> String {
    // A backslash is a separator only on Windows. Elsewhere it's part of a
    // name, and turning it into `/` would make the URL name another file
    // than the one looked at: `Payload.app\` is a plain folder beside the
    // app `Payload.app` (Codex review, 10 Nov 2026).
    let mut path = if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    };
    if !path.starts_with('/') {
        // C:/Users/... is file:///C:/Users/...
        path.insert(0, '/');
    }
    let mut out = String::with_capacity(path.len() + 7);
    out.push_str("file://");
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            // The drive's colon, left as it is.
            b':' if cfg!(windows) && out.len() == 9 => out.push(':'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// `path` made absolute: `~/` from home, a relative one from the thread's
/// folder. None when a relative path has no folder to be from.
pub fn absolute(path: &str, cwd: &str, home: &str) -> Option<String> {
    if let Some(rest) = path.strip_prefix("~/") {
        return (!home.is_empty()).then(|| format!("{}/{rest}", home.trim_end_matches('/')));
    }
    if path.starts_with('/') || crate::reducer::text::is_windows_path(path) {
        return Some(path.to_owned());
    }
    if cwd.is_empty() {
        return None;
    }
    Some(format!(
        "{}/{}",
        cwd.trim_end_matches(['/', '\\']),
        path.trim_start_matches("./")
    ))
}

// ---------------------------------------------------------------- files

/// Extensions macOS opens by running something (`LinkPolicy.codeExtensions`),
/// and the other systems' programs and scripts. Never opened without asking,
/// whatever app is set for them.
pub fn runs_code(path: &str) -> bool {
    crate::highlights::runs_code(path)
}

/// Kinds of file that open to be looked at: pictures, films, sound, PDFs,
/// text and source code, office documents and fonts (`OpenGate.documentTypes`).
/// Scripts aren't here: Python Launcher and the like run them as they open.
/// Anything not here asks, as an app can claim any extension.
const DOCUMENT_EXTENSIONS: &[&str] = &[
    // pictures
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "ico", "svg", "avif",
    // films and sound
    "mp4", "mov", "m4v", "webm", "mkv", "avi", "mp3", "wav", "m4a", "aac", "aiff", "aif", "flac",
    "ogg", "opus", // PDFs and text
    "pdf", "txt", "text", "md", "markdown", "mdx", "rtf", "csv", "tsv", "log", "json", "jsonc",
    "jsonl", "yaml", "yml", "toml", "ini", "xml", "plist", "html", "htm", "css", "scss", "less",
    "diff", "patch", "srt", "vtt",
    // source code that's compiled, not run as it opens
    "swift", "rs", "ts", "tsx", "jsx", "c", "h", "m", "mm", "cc", "cpp", "hpp", "cs", "java", "kt",
    "kts", "go", "sql", "graphql", "proto", "gradle", // office documents
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "key", "numbers", "pages", "odt", "ods", "odp",
    "rtfd", // fonts
    "ttf", "otf", "woff", "woff2",
];

fn extension(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

pub fn is_document(path: &Path) -> bool {
    DOCUMENT_EXTENSIONS.contains(&extension(path).as_str())
}

/// Apps that run the file they're given (`LinkPolicy.codeRunnerApps`).
const CODE_RUNNER_APPS: &[&str] = &[
    "com.apple.terminal",
    "com.googlecode.iterm2",
    "org.python.pythonlauncher",
    "com.apple.installer",
    "com.apple.shortcuts",
    "com.apple.jarlauncher",
    "com.apple.automator.automator-application-stub",
    "com.apple.systempreferences",
    "com.apple.systemsettings",
    "com.apple.scripteditor.id.scriptapplet",
    "net.kovidgoyal.kitty",
    "dev.warp.warp-stable",
    "dev.warp.warp-preview",
    "com.mitchellh.ghostty",
    "io.alacritty",
    "org.alacritty",
    "org.tabby",
    "com.raphaelamorim.rio",
    "dev.commandline.waveterm",
    "co.zeit.hyper",
    "com.github.wez.wezterm",
    "com.panic.prompt3",
];

/// Where an app the gate hands a file to may be: the Mac's own folders for
/// apps, an app directly in /Applications or ~/Applications (or their
/// Utilities), and Setapp's apps directly in /Applications/Setapp. Never
/// under Application Support: a thread may work in a folder there and put
/// an app in it (Daybreak 160), and an app's place there says nothing about
/// who made it, so JetBrains Toolbox 1.x's IDEs there ask (Toolbox 2 puts
/// them in ~/Applications). Directly, so a repo cloned into ~/Applications
/// isn't a place apps are installed. `app` is the real path, links followed.
pub fn installed_where_apps_are(app: &Path) -> bool {
    if app.components().any(|c| {
        matches!(
            c,
            std::path::Component::ParentDir | std::path::Component::CurDir
        )
    }) {
        return false;
    }
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from);
    let is_app = |c: Option<std::path::Component>| {
        c.is_some_and(|c| {
            c.as_os_str()
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".app")
        })
    };
    // /Applications/X.app, /Applications/Utilities/X.app, and anything inside one.
    let in_applications = |root: &Path| {
        app.strip_prefix(root).is_ok_and(|rest| {
            let mut parts = rest.components();
            let first = parts.next();
            is_app(first)
                || (first.is_some_and(|c| c.as_os_str() == "Utilities") && is_app(parts.next()))
        })
    };
    let system = [
        "/System/Applications/",
        "/System/Library/",
        "/System/Volumes/Preboot/Cryptexes/",
        "/Library/",
    ]
    .iter()
    .any(|root| app.starts_with(root));
    // /Applications/Setapp/X.app, and anything inside one.
    let in_setapp = app
        .strip_prefix("/Applications/Setapp")
        .is_ok_and(|rest| is_app(rest.components().next()));
    system
        || in_applications(Path::new("/Applications"))
        || in_setapp
        || home
            .as_ref()
            .is_some_and(|h| in_applications(&h.join("Applications")))
}

pub fn is_code_runner(bundle_id: &str) -> bool {
    CODE_RUNNER_APPS.contains(&bundle_id.to_ascii_lowercase().as_str())
}

/// The app the system would open a file in, as far as this machine can say:
/// its bundle id and name on a Mac. The GPUI app asks Launch Services; the
/// tests hand in their own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpeningApp {
    /// Where the app is: the file itself when it's an app.
    pub path: PathBuf,
    pub bundle_id: Option<String>,
    pub name: String,
}

/// Where `path` really is, every link followed: std's canonicalize, but on
/// Windows by its drive path (`C:\...`) rather than the verbatim form
/// (`\\?\C:\...`) std gives. `file_url` made that `file:////%3F/C%3A/...`,
/// and a question showed it as it was (PR #57). The verbatim form stays where
/// the drive path would name something else: a name Windows reserves, a path
/// over 260 characters (dunce's checks), and a name that's a device however
/// it ends (`is_device_name`). Everything that hands a resolved path on (to a
/// URL, a question, a drag, the pane's player) goes through here, so they all
/// name a file alike. On Mac and Linux it is std's canonicalize.
///
/// On Windows a share or a device (`\\server\share`, `\\?\UNC\...`,
/// `\\.\pipe\...`) is refused, before anything touches it: looking at
/// `\\host\share\a.md` would have Windows reach that machine, and offer it
/// your sign-in, from a link a reply wrote. That's what `file://host/a` is
/// refused for in `link_kind`. Mapped shares and links to them are refused
/// too: local_path walks links without following them into the network.
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    if on_a_share(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "a network share or a device",
        ));
    }
    #[cfg(windows)]
    let local = crate::local_path::LocalPath::new(path)?;
    #[cfg(windows)]
    let real = local.path.clone();
    #[cfg(not(windows))]
    let real = std::fs::canonicalize(path)?;
    let simple = dunce::simplified(&real);
    // dunce reads only the last extension off a name, so `NUL.tar.gz` passes
    // its check, and it doesn't know COM0, COM¹ and the like. Stripped, those
    // name the device rather than the file canonicalize found (Codex's review
    // of PR #57, 12 Nov).
    let changed = simple.as_os_str().len() != real.as_os_str().len();
    if changed && simple.components().any(|c| matches!(c, std::path::Component::Normal(n) if is_device_name(&n.to_string_lossy()))) {
        return Ok(real);
    }
    Ok(simple.to_path_buf())
}

/// Whether Windows reads a file name as a device: its part before the first
/// dot, less trailing spaces, is one of the names Microsoft lists ("Naming
/// Files, Paths, and Namespaces": `NUL.tar.gz` is `NUL`), or the console's.
pub fn is_device_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    ["COM", "LPT"].iter().any(|p| {
        base.strip_prefix(p).is_some_and(|n| {
            (n.len() == 1 && n.as_bytes()[0].is_ascii_digit()) || matches!(n, "¹" | "²" | "³")
        })
    })
}

/// Whether Windows takes `path` to a network share, a device or a namespace
/// other than a drive's: anything starting with two slashes either way
/// (`\\host\share`, `//host/share`, `\\?\UNC\...`, `\\.\pipe\...`,
/// `\\?\GLOBALROOT\...`) or with `\??\`, which Windows passes on as an NT
/// path, except `\\?\C:\...`, a drive's verbatim form. Read from the text,
/// not std's prefix parsing, so it's the same test as Windows' own.
pub fn is_share_or_device(path: &str) -> bool {
    let s = path.as_bytes();
    let sep = |i: usize| s.get(i).is_some_and(|b| matches!(b, b'\\' | b'/'));
    if sep(0) && s.get(1..3) == Some(b"??") && sep(3) {
        return true;
    }
    if !(sep(0) && sep(1)) {
        return false;
    }
    let verbatim_drive = s.get(2) == Some(&b'?')
        && sep(3)
        && s.get(4).is_some_and(u8::is_ascii_alphabetic)
        && s.get(5) == Some(&b':')
        && (sep(6) || s.len() == 6);
    !verbatim_drive
}

/// On Windows, a path to a share or a device, or one with a part Windows
/// reads as a device (`C:\work\NUL.pdf`), which only looking at would open
/// (Codex's second look at PR #57). Never on Mac and Linux, where `//a/b` is
/// `/a/b` and `NUL` is a name like any other.
pub(crate) fn on_a_share(path: &Path) -> bool {
    let text = path.to_string_lossy();
    cfg!(windows) && (is_share_or_device(&text) || text.split(['\\', '/']).any(is_device_name))
}

/// QueryDosDevice may return a physical volume or a redirector with a path
/// tail. Only an exact physical-volume name is safe to open as a root.
pub fn is_local_volume_device(name: &str) -> bool {
    [r"\Device\HarddiskVolume", r"\Device\CdRom"]
        .iter()
        .any(|prefix| {
            name.strip_prefix(prefix)
                .is_some_and(|tail| !tail.is_empty() && tail.bytes().all(|c| c.is_ascii_digit()))
        })
}

/// A checked local path as the Windows shell accepts it. Filesystem reads
/// keep their checked handle instead of looking this display path up again.
pub fn system_path(path: &Path) -> &Path {
    dunce::simplified(path)
}

/// A reply's file probe uses the same local-path rules as opening it. On
/// Windows even metadata can contact a share, so never probe the raw path.
pub fn local_metadata(path: &Path) -> std::io::Result<std::fs::Metadata> {
    #[cfg(windows)]
    {
        crate::local_path::LocalPath::stat(path)?.file()?.metadata()
    }
    #[cfg(not(windows))]
    {
        std::fs::metadata(path)
    }
}

/// Keep the checked components held until an operation opens the resolved
/// path. Callers must use this path, not re-open the original spelling.
pub fn with_local_path<T>(
    path: &Path,
    read: impl FnOnce(&Path) -> std::io::Result<T>,
) -> std::io::Result<T> {
    #[cfg(windows)]
    {
        let local = crate::local_path::LocalPath::new(path)?;
        read(&local.anchored_name()?)
    }
    #[cfg(not(windows))]
    read(path)
}

/// A handle opened under the path guard. Reading this handle later never
/// follows a link swapped into the path in the meantime.
pub fn local_open(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(windows)]
    {
        crate::local_path::LocalPath::for_read(path)?.readable()
    }
    #[cfg(not(windows))]
    {
        open_without_waiting(&std::fs::canonicalize(path)?)
    }
}

/// Open the checked file object for a text edit, without another path lookup.
/// `read_from` is where `path` led when the text was read (`local_real`), and
/// `read_id` the file read (`file_id`): a path that leads anywhere else now (a
/// link swapped in for the file, or for a folder on the way, by an agent that
/// can only write in the folder) is refused rather than written through, and
/// so is one never read. A file put back whole at the same place (an
/// editor's save, `git checkout`) is still the same place, unless it's a
/// hard link to a file somewhere else too.
pub fn local_open_for_write(
    path: &Path,
    read_from: Option<&Path>,
    read_id: Option<(u64, u64)>,
) -> std::io::Result<std::fs::File> {
    #[cfg(windows)]
    {
        let _ = (read_from, read_id);
        crate::local_path::LocalPath::for_read(path)?.writable()
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::MetadataExt;
        let Some(read_from) = read_from else {
            return Err(std::io::Error::other(
                "it couldn't be read, so it isn't written",
            ));
        };
        let real = std::fs::canonicalize(path)?;
        if read_from != real {
            return Err(moved_on());
        }
        let file = open_real(&real, true)?;
        let opened = file.metadata()?;
        if !opened.is_file() {
            return Err(std::io::Error::other("Not a file"));
        }
        if read_id.is_some_and(|id| id != (opened.dev(), opened.ino())) && opened.nlink() > 1 {
            return Err(moved_on());
        }
        // A file now: writes wait again, so a network or FUSE volume can't
        // say "would block" after the truncate and leave it empty.
        use std::os::fd::AsRawFd as _;
        let fd = file.as_raw_fd();
        // SAFETY: `file` owns `fd`, open for both calls; F_GETFL and F_SETFL
        // only read and set its status flags.
        let set = unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) >= 0
        };
        if !set {
            return Err(std::io::Error::last_os_error());
        }
        Ok(file)
    }
}

#[cfg(not(windows))]
fn moved_on() -> std::io::Error {
    std::io::Error::other("it leads to another file now")
}

/// `real`, a path with no links in it (`local_real`), opened to write, or to
/// read: each folder from the root down and the file itself opened without
/// following a link, so one swapped in anywhere since the look refuses the
/// open rather than leading somewhere else. Nothing that waits (a pipe).
#[cfg(not(windows))]
fn open_real(real: &Path, write: bool) -> std::io::Result<std::fs::File> {
    use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
    use std::os::unix::ffi::OsStrExt as _;
    let mut names = Vec::new();
    for part in real.components() {
        match part {
            std::path::Component::RootDir => {}
            std::path::Component::Normal(name) => {
                names.push(std::ffi::CString::new(name.as_bytes()).map_err(std::io::Error::other)?)
            }
            _ => return Err(moved_on()),
        }
    }
    let Some((name, folders)) = names.split_last().filter(|_| real.has_root()) else {
        return Err(moved_on());
    };
    // Folders only searched, not listed: one he can pass through but not
    // read (0711) still leads to his file.
    #[cfg(target_os = "macos")]
    let search = libc::O_SEARCH;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let search = libc::O_PATH | libc::O_DIRECTORY;
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
    let search = libc::O_RDONLY | libc::O_DIRECTORY;
    // A link where a folder or the file was: ELOOP, or ENOTDIR for a
    // folder's, said as what it means.
    let failed = || {
        let error = std::io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ELOOP | libc::ENOTDIR) => moved_on(),
            _ => error,
        }
    };
    // SAFETY: a NUL-terminated literal, alive for the whole call.
    let root = unsafe { libc::open(c"/".as_ptr(), search | libc::O_CLOEXEC) };
    if root < 0 {
        return Err(failed());
    }
    // SAFETY: open just returned this fd (checked non-negative above) and
    // nothing else holds it.
    let mut dir = unsafe { OwnedFd::from_raw_fd(root) };
    for folder in folders {
        // SAFETY: `dir` is an open fd owned here for the whole call, and
        // `folder` is a NUL-terminated CString that outlives it.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                folder.as_ptr(),
                search | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(failed());
        }
        // SAFETY: openat just returned this fd (checked non-negative above)
        // and nothing else holds it.
        dir = unsafe { OwnedFd::from_raw_fd(fd) };
    }
    // SAFETY: `dir` is an open fd owned here for the whole call, and `name`
    // is a NUL-terminated CString that outlives it.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            if write {
                libc::O_WRONLY
            } else {
                libc::O_RDONLY
            } | libc::O_NOFOLLOW
                | libc::O_NONBLOCK
                | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(failed());
    }
    // SAFETY: openat just returned this fd (checked non-negative above) and
    // nothing else holds it, so the File can own it.
    Ok(std::fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) }))
}

/// The file an open handle is, (device, inode), for `local_open_for_write`
/// to know it again. None where a save isn't checked that way (Windows).
pub fn file_id(file: &std::fs::File) -> Option<(u64, u64)> {
    #[cfg(windows)]
    {
        let _ = file;
        None
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata().ok().map(|m| (m.dev(), m.ino()))
    }
}

/// `local_open`, of the place `local_real` gave for `path` rather than a new
/// look up: what's read is the file a save is checked against, so a link
/// flipped in and out while it loads can't show one file and save to another.
pub fn local_open_at(path: &Path, real: Option<&Path>) -> std::io::Result<std::fs::File> {
    #[cfg(windows)]
    {
        let _ = real;
        local_open(path)
    }
    #[cfg(not(windows))]
    {
        match real {
            Some(real) => open_real(real, false),
            None => local_open(path),
        }
    }
}

/// Where `path` leads, links and all, for `local_open_for_write` to check a
/// save against. None where that isn't how a save is checked (Windows holds
/// the path's folders instead).
pub fn local_real(path: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let _ = path;
        None
    }
    #[cfg(not(windows))]
    {
        std::fs::canonicalize(path).ok()
    }
}

/// Read a local file with its Windows ancestors held against a link swap.
pub fn local_read(path: &Path, max: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let file = local_open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("Not a file"));
    }
    let mut bytes = Vec::new();
    file.take(max as u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Open the directory while its checked Windows ancestors are held.
pub fn local_read_dir(path: &Path) -> std::io::Result<Vec<std::io::Result<LocalDirEntry>>> {
    #[cfg(windows)]
    {
        crate::local_path::LocalPath::for_read(path)?.entries()
    }
    #[cfg(not(windows))]
    {
        Ok(std::fs::read_dir(path)?
            .take(20_001)
            .map(|e| {
                let e = e?;
                Ok(LocalDirEntry {
                    path: e.path(),
                    name: e.file_name(),
                    is_folder: e.file_type()?.is_dir(),
                })
            })
            .collect())
    }
}

pub struct LocalDirEntry {
    pub(crate) path: PathBuf,
    pub(crate) name: std::ffi::OsString,
    pub is_folder: bool,
}

impl LocalDirEntry {
    pub fn path(&self) -> PathBuf {
        self.path.clone()
    }
    pub fn file_name(&self) -> std::ffi::OsString {
        self.name.clone()
    }
}

/// What looking at a file found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Look {
    /// The real file, symlinks followed: what opens.
    pub resolved: PathBuf,
    /// Why opening it would or might run something, or None.
    pub runs: Option<String>,
    /// The path given was a symlink, or went through one.
    pub linked: bool,
    /// The real file's identity (device and inode) where the system says,
    /// so a swap that keeps its path is still a different file.
    pub id: Option<FileId>,
    /// The app that would open it, as `app_for` said when it was looked at.
    pub app: Option<OpeningApp>,
    /// A kind of file Threadbear can't place, going to an app installed
    /// where apps go: what its question's "Always open" remembers, and what
    /// opens without asking once it is. None for anything else (a document,
    /// a program, a script, an app in the project), which no answer changes.
    pub trustable: Option<TrustedOpener>,
    /// It's a folder (or a bundle).
    pub is_dir: bool,
    /// Where the volume it's on is mounted (a Mac), so the gate can check a
    /// reference to it names this volume as well as this inode.
    pub volume: Option<PathBuf>,
    /// The file itself, held open from the look (Mac and Linux): its inode
    /// can't be given to another file while it's held, and a copy is read
    /// from it, never from the path again (Grok's second review).
    pub held: Held,
}

/// A looked-at file held open. Two looks compare equal whatever they hold;
/// what they found (the identity among it) is what's compared.
#[derive(Clone, Debug, Default)]
pub struct Held(pub Option<std::sync::Arc<std::fs::File>>);

impl PartialEq for Held {
    fn eq(&self, _: &Held) -> bool {
        true
    }
}
impl Eq for Held {}

/// Opens the real file (a plain file or a folder) without following a link
/// swapped in and without waiting on a pipe, and checks it's the one whose
/// metadata was read. None for anything else (a pipe, a device).
#[cfg(unix)]
fn hold(real: &Path, meta: &std::fs::Metadata) -> Result<Held, ()> {
    if !meta.is_file() && !meta.is_dir() {
        return Ok(Held(None));
    }
    // A folder opens read-only the same way; what it is is checked below.
    let file = open_without_waiting(real).map_err(|_| ())?;
    let now = file.metadata().map_err(|_| ())?;
    if meta_id(&now) != meta_id(meta) || now.is_dir() != meta.is_dir() {
        return Err(());
    }
    Ok(Held(Some(std::sync::Arc::new(file))))
}

/// The mount point of the volume `path` is on.
#[cfg(target_os = "macos")]
fn volume_of(path: &Path) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt as _;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statfs is a plain C struct of integers and char arrays, so all
    // zeros is a valid value.
    let mut fs: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `name` is a NUL-terminated CString that outlives the call, and
    // statfs only writes into the local struct it's given.
    if unsafe { libc::statfs(name.as_ptr(), &mut fs) } != 0 {
        return None;
    }
    // SAFETY: statfs succeeded, so the kernel filled f_mntonname with a
    // NUL-terminated path inside the array, which lives as long as `fs`.
    let mount = unsafe { std::ffi::CStr::from_ptr(fs.f_mntonname.as_ptr()) };
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(mount.to_bytes())))
}

#[cfg(not(target_os = "macos"))]
fn volume_of(_path: &Path) -> Option<PathBuf> {
    None
}

/// A file's identity on its disk: the same object, whatever its path names
/// now (Daybreak 125, 15 Nov 2026).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileId {
    /// The device, or on Windows the volume's serial number.
    pub device: u64,
    /// The inode, or on Windows the low half of the file's 128-bit ID.
    pub inode: u64,
    /// On Windows the high half of that ID; 0 elsewhere.
    pub high: u64,
}

/// A file's identity from its metadata, where that has it (Mac and Linux).
#[cfg(unix)]
fn meta_id(meta: &std::fs::Metadata) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    Some(FileId {
        device: meta.dev(),
        inode: meta.ino(),
        high: 0,
    })
}

/// The identity of the open file `file` (its metadata `meta`).
#[cfg(unix)]
fn handle_id(_file: &std::fs::File, meta: &std::fs::Metadata) -> Option<FileId> {
    meta_id(meta)
}

/// On Windows, FILE_ID_INFO from the handle itself.
#[cfg(windows)]
fn handle_id(file: &std::fs::File, _meta: &std::fs::Metadata) -> Option<FileId> {
    let [device, inode, high] = crate::local_path::identity_of(file).ok()?;
    Some(FileId {
        device,
        inode,
        high,
    })
}

#[cfg(not(any(unix, windows)))]
fn handle_id(_file: &std::fs::File, _meta: &std::fs::Metadata) -> Option<FileId> {
    None
}

/// How a checked file is handed to the system (Daybreak 125, 15 Nov 2026).
/// The system opener looks the path up again when it opens it, after every
/// check here, so whatever writes the project could swap a document (or a
/// folder above it) for an app or a script in between, and the system would
/// then pick that one's opener: run it. Handing the file to the app that was
/// checked instead means a swap can only ever be shown, never run, as a
/// document app opens what it's given as a document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Opener {
    /// Give the file to this app (its bundle path), whatever is there then.
    App(PathBuf),
    /// A plain folder: shown in the file browser, selected where it is,
    /// which never launches a bundle swapped in (a window rooted at it, or
    /// Finder asked to open it, does).
    FileViewer,
    /// The system's own choice: an app that was said yes to opening as
    /// itself, or where the system can't say which app opens a file (off a
    /// Mac). The identity is checked again right before.
    System,
}

/// How `look`'s file is to be opened.
pub fn opener(look: &Look) -> Opener {
    match &look.app {
        // An app opening as itself is launched, so the system does it.
        Some(app) if app.path == look.resolved => Opener::System,
        // A plain folder is shown in the file browser. A document package
        // (`.rtfd`, `.xcodeproj`) goes to its app like a document, by
        // reference; Finder is never handed one to open, as it launches a
        // bundle moved in there.
        _ if look.runs.is_none()
            && look.is_dir
            && look.app.as_ref().is_none_or(|a| {
                a.bundle_id
                    .as_deref()
                    .is_some_and(|id| id.eq_ignore_ascii_case("com.apple.finder"))
            }) =>
        {
            Opener::FileViewer
        }
        Some(app) => Opener::App(app.path.clone()),
        None => Opener::System,
    }
}

/// Looks at the file at `path` (absolute) after following its symlinks.
/// None when nothing's there. `app_for` says which app would open the real
/// file (None where the system can't say).
pub fn look(path: &Path, app_for: &dyn Fn(&Path) -> Option<OpeningApp>) -> Option<Look> {
    #[cfg(windows)]
    let _local = crate::local_path::LocalPath::new(path).ok()?;
    #[cfg(windows)]
    let resolved = system_path(&_local.path).to_path_buf();
    #[cfg(windows)]
    let meta = _local.file().ok()?.metadata().ok()?;
    #[cfg(not(windows))]
    let resolved = real_path(path).ok()?;
    #[cfg(not(windows))]
    let meta = local_metadata(path).ok()?;
    #[cfg(not(windows))]
    let linked = std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
        || resolved.file_name() != path.file_name();
    #[cfg(windows)]
    let linked = _local.linked;
    #[cfg(windows)]
    let id = _local.file().ok().and_then(|f| handle_id(f, &meta));
    #[cfg(unix)]
    let id = meta_id(&meta);
    #[cfg(not(any(unix, windows)))]
    let id = None;
    // Changed between reading it and opening it: nothing to trust.
    #[cfg(unix)]
    let held = hold(&resolved, &meta).ok()?;
    #[cfg(not(unix))]
    let held = Held(None);
    // The app as it really is, links followed: what's checked is what's
    // handed the file (Grok's second review: a link in the project to
    // TextEdit, retargeted after the check, launched what it named then).
    let app = app_for(&resolved).map(|a| OpeningApp {
        path: real_path(&a.path).unwrap_or(a.path),
        ..a
    });
    let (runs, trustable) = runs(&resolved, &meta, app.clone());
    let volume = volume_of(&resolved);
    Some(Look {
        resolved,
        runs,
        trustable,
        linked,
        id,
        app,
        is_dir: meta.is_dir(),
        volume,
        held,
    })
}

/// Why opening `file` would or might run something (`OpenGate.runs`), and,
/// for a kind of file Threadbear can't place, what Mike may say always opens
/// (`Look::trustable`). Everything before that last step asks whatever has
/// been remembered.
fn runs(
    file: &Path,
    meta: &std::fs::Metadata,
    app: Option<OpeningApp>,
) -> (Option<String>, Option<TrustedOpener>) {
    let name = file.to_string_lossy();
    // What's said here is shown in the question, so every name in it is
    // `visible` (Daybreak 235).
    let app_name = app.as_ref().map(|a| visible(&a.name)).unwrap_or_default();
    if runs_code(&name) {
        return (
            Some(format!(
                "It's a .{} file, which runs when it's opened.",
                visible(&extension(file))
            )),
            None,
        );
    }
    if meta.is_dir() {
        // A bundle is a folder macOS launches or installs rather than shows.
        if ["Contents/Info.plist", "Contents/MacOS", "Info.plist"]
            .iter()
            .any(|p| local_metadata(&file.join(p)).is_ok())
        {
            return (
                Some("It's an app or a bundle, which runs when it's opened.".to_owned()),
                None,
            );
        }
    }
    if let Some(app) = &app {
        // An app opens as itself: Launch Services names a bundle with no
        // known extension that way too.
        if app.path == file {
            return (Some("It's a program.".to_owned()), None);
        }
        if app.bundle_id.as_deref().is_some_and(is_code_runner) {
            return (
                Some(format!("It opens in {app_name}, which runs it.")),
                None,
            );
        }
        // A file (even one named like a document, or a package) that a
        // thread pointed at Finder or an app that mounts or unpacks what
        // it's given: an alias opens what it points at, an image or archive
        // brings in an app (Gemini's third and fourth looks, 19 Nov). A
        // folder going to Finder is only shown, so that one doesn't ask.
        let id = app
            .bundle_id
            .as_deref()
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        if OPENS_WHATS_INSIDE.contains(&id.as_str()) && !(meta.is_dir() && id == "com.apple.finder")
        {
            return (
                Some(format!(
                    "It opens in {app_name}, which opens what's inside it."
                )),
                None,
            );
        }
        // And one pointed at an app that runs scripts or installs what it's given.
        if RUNS_WHAT_ITS_GIVEN.contains(&id.as_str()) {
            return (
                Some(format!("It opens in {app_name}, which may run it.")),
                None,
            );
        }
        // An app in a project folder (or anywhere else a thread can write)
        // can be made a file's opener, with Launch Services' per-file "open
        // with" setting on the file itself, and opening the file would
        // start it (Grok's review of the Daybreak 125 fix).
        if !installed_where_apps_are(&app.path) {
            let folder = app
                .path
                .parent()
                .map(|p| visible(&p.to_string_lossy()))
                .unwrap_or_default();
            return (Some(format!("It opens in {app_name}, an app in {folder}, not one installed where apps go, so opening it would run that app.")), None);
        }
    }
    // A plain folder goes to the file browser.
    if meta.is_dir() {
        return (None, None);
    }
    if is_document(file) {
        return (None, None);
    }
    if is_executable(meta) {
        return (
            Some("It's marked as a program, so opening it may run it.".to_owned()),
            None,
        );
    }
    let trustable = app.as_ref().and_then(|a| TrustedOpener::new(file, a));
    let opener = app
        .map(|_| format!(" It opens in {app_name},"))
        .unwrap_or_default();
    (Some(format!("Threadbear can't tell what this kind of file does when it's opened.{opener} which may run what's in it.")), trustable)
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_meta: &std::fs::Metadata) -> bool {
    false
}

/// What to do with a file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileVerdict {
    /// Open it: the URL is the real file's, built by `file_url`, handed to
    /// `with`, once `still_same` says it's still what `look` saw.
    Open {
        url: String,
        resolved: PathBuf,
        look: Look,
        with: Opener,
    },
    /// Ask first, then open `url` only on a yes (and only if the file is
    /// still what was asked about: `still_same`).
    Ask {
        question: Question,
        url: String,
        look: Look,
        with: Opener,
    },
    /// Don't, and say why.
    Refuse(String),
}

/// What asks Mike: the question's words and its yes button, and for a kind
/// of file it can't place, a second yes that remembers (`always`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub title: String,
    pub detail: String,
    pub yes: String,
    /// "Always open .tandem in Tandem": opens it and remembers
    /// `Look::trustable`, so that kind of file opens in that app from then on.
    pub always: Option<String>,
}

/// A kind of file Mike said always opens in one app ("Always open .tandem
/// in Tandem"): its extension, and the app by its bundle id and its real
/// path, which must still both match. Only ever made for a kind of file
/// Threadbear can't place going to an app installed where apps go (`runs`),
/// so a script, a program, a code runner or an app in a project folder
/// still asks whatever's remembered. Kept in the desktop app's data folder.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedOpener {
    /// Lowercase, without the dot.
    pub extension: String,
    pub bundle_id: String,
    pub app: PathBuf,
}

impl TrustedOpener {
    /// What "Always open" would remember for `file` going to `app`: None
    /// for a file with no extension or an app with no bundle id, which
    /// always ask.
    fn new(file: &Path, app: &OpeningApp) -> Option<TrustedOpener> {
        let extension = extension(file);
        let bundle_id = app
            .bundle_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())?;
        if extension.is_empty()
            || app.path == file
            || NEVER_REMEMBERED_EXTENSIONS.contains(&extension.as_str())
        {
            return None;
        }
        if !rememberable_place(&app.path) {
            return None;
        }
        Some(TrustedOpener {
            extension,
            bundle_id: bundle_id.to_owned(),
            app: app.path.clone(),
        })
    }

    /// The same kind going to the same app, at the same place.
    pub fn same(&self, other: &TrustedOpener) -> bool {
        self.extension.to_lowercase() == other.extension.to_lowercase()
            && self.bundle_id.eq_ignore_ascii_case(&other.bundle_id)
            && self.app == other.app
    }
}

/// Kinds of file never given an Always, though they aren't ones that always
/// ask (`runs_code`): an alias opens what it points at, a disk image or an
/// archive brings in files (an app among them), and a script may run in
/// whatever opens it (Gemini's review, 19 Nov).
const NEVER_REMEMBERED_EXTENSIONS: &[&str] = &[
    "alias",
    "dmg",
    "iso",
    "img",
    "cdr",
    "sparseimage",
    "toast",
    "zip",
    "xip",
    "tar",
    "gz",
    "tgz",
    "bz2",
    "tbz",
    "tbz2",
    "xz",
    "txz",
    "zst",
    "tzst",
    "lz4",
    "lzma",
    "tlz",
    "cpgz",
    "cpio",
    "xar",
    "cab",
    "7z",
    "rar",
    "ipa",
    "py",
    "pyw",
    "pyc",
    "pyz",
    "pyzw",
    "rb",
    "pl",
    "php",
    "lua",
    "tcl",
    "awk",
    "js",
    "mjs",
    "cjs",
    "zsh",
    "bash",
    "fish",
    "csh",
    "ksh",
    "tcsh",
    "applescript",
    "scpt",
    "docm",
    "dotm",
    "xlsm",
    "xltm",
    "xlam",
    "pptm",
    "potm",
    "ppam",
];

/// Apps that open what a file points at or holds: a file going to one
/// always asks (`runs`), whatever it's called.
const OPENS_WHATS_INSIDE: &[&str] = &[
    "com.apple.finder",
    "com.apple.diskimagemounter",
    "com.apple.archiveutility",
    "cx.c3.theunarchiver",
    "com.macpaw.site.theunarchiver",
    "com.aone.keka",
    "com.macitbetter.betterzip",
];

/// Apps that run or install what they're given, past the code runners: a
/// file going to one always asks too.
const RUNS_WHAT_ITS_GIVEN: &[&str] = &[
    "com.apple.scripteditor2",
    "com.apple.automator",
    "com.apple.installer",
    "com.apple.shortcuts",
    "org.python.idle",
    "com.apple.systemevents",
    "com.apple.applescriptutility",
];

/// Where an app may be for an Always to name it: directly in /Applications,
/// /System/Applications or ~/Applications (or their Utilities), at its real
/// path, so a link to it isn't what's remembered. Narrower than
/// `installed_where_apps_are` (no Setapp folder, no system folders but
/// /System/Applications): Always is for apps Mike installed himself.
fn rememberable_place(app: &Path) -> bool {
    if real_path(app).ok().as_deref() != Some(app) {
        return false;
    }
    let is_app = |c: &std::path::Component| {
        c.as_os_str()
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(".app")
    };
    let directly_in = |root: &Path| {
        app.strip_prefix(root).is_ok_and(|rest| {
            match rest.components().collect::<Vec<_>>().as_slice() {
                [a] => is_app(a),
                [u, a] => u.as_os_str() == "Utilities" && is_app(a),
                _ => false,
            }
        })
    };
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from);
    directly_in(Path::new("/Applications"))
        || directly_in(Path::new("/System/Applications"))
        || home.is_some_and(|h| directly_in(&h.join("Applications")))
}

/// Whether `look` is a kind of file `trusted` says always opens in its app.
pub fn remembered(look: &Look, trusted: &[TrustedOpener]) -> bool {
    look.trustable
        .as_ref()
        .is_some_and(|t| trusted.iter().any(|k| k.same(t)))
}

/// Decides about the file at `path`, which must be absolute already, with
/// nothing remembered.
pub fn decide_file(
    path: &str,
    origin: Origin,
    app_for: &dyn Fn(&Path) -> Option<OpeningApp>,
) -> FileVerdict {
    decide_file_trusting(path, origin, app_for, &[])
}

/// `decide_file`, with the kinds of file Mike said always open in their app
/// (`TrustedOpener`): one of those opens without asking.
pub fn decide_file_trusting(
    path: &str,
    origin: Origin,
    app_for: &dyn Fn(&Path) -> Option<OpeningApp>,
    trusted: &[TrustedOpener],
) -> FileVerdict {
    // Every name shown, in a question or a refusal, is `visible`: one a
    // thread or a project gave could hold a line break or a right-to-left
    // override that makes it read as something else (Daybreak 235).
    let name = visible(crate::highlights::last_component(path));
    if origin == Origin::OtherMac {
        return FileVerdict::Refuse(format!("{} is on another Mac, so Threadbear doesn't open it here. It shows in the pane instead.", if name.is_empty() { "That file" } else { &name }));
    }
    let given = Path::new(path);
    if on_a_share(given) {
        return FileVerdict::Refuse(format!(
            "{} is on a network share or names a device, so Threadbear doesn't open it from here.",
            if name.is_empty() { "That file" } else { &name }
        ));
    }
    if !given.is_absolute() {
        return FileVerdict::Refuse(format!("Threadbear couldn't tell where {name} is."));
    }
    let Some(look) = look(given, app_for) else {
        return FileVerdict::Refuse(format!(
            "{} isn't there any more.",
            if name.is_empty() { "That file" } else { &name }
        ));
    };
    // Still in the verbatim form, `real_path` found no drive path that names
    // the same file, and `file_url` would make `file:////%3F/...` of it,
    // which opens nothing (Codex's second look at PR #57).
    if cfg!(windows) && look.resolved.to_string_lossy().starts_with(r"\\") {
        let real = look
            .resolved
            .file_name()
            .map(|n| visible(&n.to_string_lossy()))
            .unwrap_or_default();
        return FileVerdict::Refuse(format!("Threadbear can't open {real} on Windows yet: its path is too long, or it's on a network drive."));
    }
    let url = file_url(&look.resolved.to_string_lossy());
    let remembered = remembered(&look, trusted);
    match &look.runs {
        None => FileVerdict::Open {
            url,
            resolved: look.resolved.clone(),
            with: opener(&look),
            look,
        },
        Some(_) if remembered => FileVerdict::Open {
            url,
            resolved: look.resolved.clone(),
            with: opener(&look),
            look,
        },
        Some(why) => {
            let real = look
                .resolved
                .file_name()
                .map(|n| visible(&n.to_string_lossy()))
                .unwrap_or_default();
            let resolved = visible(&look.resolved.to_string_lossy());
            let link = if look.linked {
                format!("\n\n{name} is a link to {real}.")
            } else {
                String::new()
            };
            let question = match (&look.trustable, &look.app) {
                // The app first, as that's what's being trusted, and a way
                // not to be asked again for this kind (Mike, 19 Nov: asked
                // every time for his own Tandem's projects).
                (Some(kind), Some(app)) => {
                    let (app, ext) = (visible(&app.name), visible(&kind.extension));
                    Question {
                        title: format!("Open in {app}?"),
                        detail: format!("{real} came from a thread. Threadbear doesn't know .{ext} files, and {app} may run what's in them.{link}\n\n{resolved}"),
                        yes: "Open".to_owned(),
                        always: Some(format!("Always open .{ext} in {app}")),
                    }
                }
                _ => Question {
                    title: format!("Open {real}?"),
                    detail: format!("{why} It's from a thread, so Threadbear asks before running it.{link}\n\n{resolved}"),
                    yes: "Open".to_owned(),
                    always: None,
                },
            };
            FileVerdict::Ask {
                question,
                url,
                with: opener(&look),
                look,
            }
        }
    }
}

/// The longest path a link may open, counted as it's shown: the question
/// names the real file's whole path, in an alert that doesn't scroll
/// (`MAX_ASK_LINK`). A Mac's own limit is 1,024 bytes, so none there is cut.
pub const MAX_LINK_PATH: usize = 1_024;

/// `decide_file` for a file a link names: a reply's link or the path in its
/// inline code, a page's, a pin's or a patch's link, a path in Terminal.
/// Both the path as given (decoded already) and the real file it resolves
/// to, every symlink followed, must have nothing that hides or reorders text
/// (`hides_in_name`) and fit in `MAX_LINK_PATH`, or it isn't opened: decoding
/// a `file:` URL, an inline-code path or a Terminal path could otherwise hand
/// the question a name that reads as another (Daybreak 235, 7 Dec 2026).
/// Anything else (a folder Mike's browsing) still opens such a file, its
/// question spelling the name out (`visible`).
pub fn decide_link_file(
    path: &str,
    origin: Origin,
    app_for: &dyn Fn(&Path) -> Option<OpeningApp>,
) -> FileVerdict {
    if let Some(why) = unshowable(path) {
        return FileVerdict::Refuse(why);
    }
    let verdict = decide_file(path, origin, app_for);
    let (FileVerdict::Open { look, .. } | FileVerdict::Ask { look, .. }) = &verdict else {
        return verdict;
    };
    // A name that isn't Unicode would be shown with a stand-in (U+FFFD),
    // like another file's that has that character (Codex's review).
    let Some(resolved) = look.resolved.to_str() else {
        return FileVerdict::Refuse(format!(
            "{} has a name that can't be shown as it is, so Threadbear doesn't open it from a link.",
            visible(&look.resolved.to_string_lossy()),
        ));
    };
    if let Some(why) = unshowable(resolved) {
        return FileVerdict::Refuse(why);
    }
    // And the app it would open in, which the question names with its folder.
    if let Some(app) = &look.app {
        let shown = app.path.to_str().map(|p| format!("{p}/{}", app.name));
        if shown.as_deref().is_none_or(|s| unshowable(s).is_some()) {
            return FileVerdict::Refuse(format!(
                "The app {} would open in has a name or folder that hides, reorders or stands in for text, or is too long to show, so Threadbear doesn't open it from a link.",
                visible(crate::highlights::last_component(resolved)),
            ));
        }
    }
    verdict
}

/// Why a link's file at `path` isn't opened, if it isn't.
fn unshowable(path: &str) -> Option<String> {
    let name = crate::highlights::last_component(path);
    let name = if name.is_empty() {
        "That file".to_owned()
    } else {
        visible(name)
    };
    if hides_in_name(path) || path.contains('\u{FFFD}') {
        return Some(format!("{name} has a character in its name or folder that hides, reorders or stands in for text, so Threadbear doesn't open it from a link: what it showed might not be what opened."));
    }
    if path.encode_utf16().count() > MAX_LINK_PATH {
        return Some(format!(
            "{name} has too long a path to show whole, so Threadbear doesn't open it from a link."
        ));
    }
    None
}

/// Right before anything opens (after a yes, and for a document straight
/// after it was looked at): the file at `path` still resolves to what was
/// looked at, is the same file on its disk, the same kind and goes to the
/// same app, so a swap since doesn't open something else. What's left after
/// this, the moment between it and the system's own lookup, is why the file
/// goes to the app that was checked (`Opener`).
pub fn still_same(path: &str, asked: &Look, app_for: &dyn Fn(&Path) -> Option<OpeningApp>) -> bool {
    look(Path::new(path), app_for).is_some_and(|now| {
        now.resolved == asked.resolved
            && now.runs == asked.runs
            && now.id == asked.id
            && now.app == asked.app
            && now.is_dir == asked.is_dir
            && now.volume == asked.volume
    })
}

/// Where the system can't be handed the checked file itself (Windows and
/// Linux: no app can be named there, and no reference that follows the file
/// rather than its path), a file opens from a private copy of the file that
/// was checked (a document, or a program once it's been said yes to): read from a handle opened under the path guard, which
/// must be the file `look` saw (same identity, a plain file), into a new
/// folder of this user's own under `folder`. What the project writes after
/// that never reaches what opens (Daybreak 125, 15 Nov 2026).
pub fn checked_copy(look: &Look, folder: &Path, limit: u64) -> std::io::Result<PathBuf> {
    // The file held since the look, else (Windows) opened under the path
    // guard, which must then be the same file.
    let opened;
    let file: &std::fs::File = match &look.held.0 {
        Some(held) => held,
        None => {
            opened = local_open(&look.resolved)?;
            &opened
        }
    };
    let meta = file.metadata()?;
    // Fails closed where there's no identity to compare.
    if !meta.is_file() || look.is_dir || look.id.is_none() || handle_id(file, &meta) != look.id {
        return Err(std::io::Error::other(
            "It changed since Threadbear looked at it",
        ));
    }
    if meta.len() > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::FileTooLarge,
            "too big to copy",
        ));
    }
    let name = look
        .resolved
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let copy = crate::private_file::snapshot(file, folder, &name, limit)?;
    // A program said yes to runs from its copy, so the copy keeps its
    // owner's execute bit (and only that: read-only, this user's alone).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            crate::private_file::make_runnable(&copy)?;
        }
    }
    Ok(copy)
}

/// The volume and inode a macOS file reference URL
/// (`file:///.file/id=<volume>.<inode>`) names, so the gate can check the
/// reference it made is to the file it looked at. The volume number is one
/// per APFS volume group (System and Data share it, and their inodes don't
/// overlap), so the gate compares it with the number a reference to the
/// looked-at file's mount point carries: tried on Tinker Desk for the Data
/// volume, the system volume, Preboot and a mounted disk image.
pub fn reference_id(url: &str) -> Option<(u64, u64)> {
    let rest = url.strip_prefix("file:///.file/id=")?.trim_end_matches('/');
    let (volume, inode) = rest.split_once('.')?;
    Some((volume.parse().ok()?, inode.parse().ok()?))
}

// ---------------------------------------------------------------- shown in the app

/// What the app shows in a view of its own rather than handing to another
/// app: AVKit video, PDFKit pages or a Quick Look document thumbnail (on a
/// Mac; elsewhere they still open in their own app).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Media {
    Video,
    /// A sound file, played in the pane's player with no picture.
    Audio,
    Pdf,
    /// Read-only Quick Look thumbnail of an Office or iWork document.
    Office,
}

/// Films AVFoundation plays on every Mac this runs on: MPEG-4 and QuickTime
/// movies. WebM, MKV and AVI aren't among them, so they open in their app.
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "m4v", "mov"];

/// Sound files AVFoundation plays on every Mac this runs on. Ogg and Opus
/// aren't among them, so they open in their app.
const AUDIO_EXTENSIONS: &[&str] = &["wav", "mp3", "m4a", "aif", "aiff", "caf", "flac", "aac"];

/// What a path's name says it is, for choosing the view. `decide_media`
/// checks the real file before anything reads it.
pub fn media_kind(path: &str) -> Option<Media> {
    let ext = extension(Path::new(path));
    if VIDEO_EXTENSIONS.contains(&ext.as_str()) {
        Some(Media::Video)
    } else if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
        Some(Media::Audio)
    } else if ext == "pdf" {
        Some(Media::Pdf)
    } else if [
        "key", "pages", "numbers", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
    ]
    .contains(&ext.as_str())
    {
        Some(Media::Office)
    } else {
        None
    }
}

/// The brands an MPEG-4 or QuickTime film's `ftyp` box leads with. Pictures
/// use the same box shape (HEIF's `heic` and `mif1`, AVIF's `avif`), so the
/// box alone doesn't say it's a film: its main brand does.
const VIDEO_BRANDS: &[&[u8; 4]] = &[
    b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6", b"iso7", b"iso8", b"iso9", b"mp41",
    b"mp42", b"mp71", b"avc1", b"M4V ", b"M4VH", b"M4VP", b"qt  ", b"3gp4", b"3gp5", b"3gp6",
    b"3g2a", b"MSNV", b"dash", b"XAVC",
];

/// The brands of still pictures in the same box shape (HEIF, AVIF and their
/// picture sequences): an `ftyp` naming one of these anywhere in its list is
/// a picture's, whatever its main brand says.
const PICTURE_BRANDS: &[&[u8; 4]] = &[
    b"mif1", b"mif2", b"msf1", b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"heif",
    b"avif", b"avis", b"avci", b"avcs", b"jpeg", b"jpgs",
];

/// The boxes an older QuickTime movie can have before its `moov` (or a newer
/// file before its `ftyp`): padding, the film's own data, a preview.
const QUICKTIME_LEADING: &[&[u8; 4]] = &[b"free", b"skip", b"wide", b"mdat", b"pnot"];

/// How many of those boxes are walked past before giving up on finding an
/// `ftyp` or a `moov`.
const LEADING_BOXES: usize = 8;

/// How many boxes in all are walked: after a `moov`, every box to the end of
/// the file is looked at for a picture's `ftyp`, and a file with more top
/// level boxes than this (a real movie without an `ftyp` has a handful) isn't
/// taken for one (Codex's fourth review, 12 Nov).
const ALL_BOXES: usize = 64;

/// Whether a file of `len` bytes, whose first bytes are `head`, starts the
/// way its kind's files do (`looks_like_at`, reading only `head`).
pub fn looks_like(kind: Media, head: &[u8], len: u64) -> bool {
    looks_like_at(
        kind,
        &mut |at, buf| {
            let start = usize::try_from(at).unwrap_or(usize::MAX).min(head.len());
            let n = buf.len().min(head.len() - start);
            buf[..n].copy_from_slice(&head[start..start + n]);
            n
        },
        len,
    )
}

/// Whether a file of `len` bytes starts the way its kind's files do,
/// reading it through `read_at` (bytes at an offset, how many it read).
///
/// An MPEG-4 or QuickTime file is a run of boxes, each a 4-byte size and a
/// 4-letter type (a size of 1 is "a 64-bit size follows", 0 "to the end of
/// the file"). A film's first box is `ftyp`, a few dozen bytes long, whose
/// brands are a film's; an older QuickTime movie may have padding (`free`,
/// `skip`, `wide`), its data (`mdat`) or a preview (`pnot`) before its
/// `moov` or `ftyp`. Those are walked past, a few at most, each with a sane
/// size that fits in the file, until an `ftyp` or a `moov`; anything else
/// first, or a box that doesn't fit, isn't a film. An `ftyp` naming a
/// picture's brand is refused wherever it is (Codex's second review, 12 Nov:
/// eight bytes of `free` in front of an AVIF named `.mov` passed when only
/// the first box was looked at). A PDF starts `%PDF-` and its version.
pub fn looks_like_at(
    kind: Media,
    read_at: &mut dyn FnMut(u64, &mut [u8]) -> usize,
    len: u64,
) -> bool {
    match kind {
        Media::Video => film_boxes(read_at, len),
        Media::Audio => sound_file(read_at, len),
        Media::Office => {
            // Current Office, iWork and OpenDocument files are ZIP containers;
            // older Office files use the compound-document header. Quick Look
            // must still decode the document, and receives no interactive view.
            let mut head = [0u8; 8];
            let n = read_at(0, &mut head);
            (n >= 4 && head.starts_with(b"PK\x03\x04"))
                || (n == 8 && head == *b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")
        }
        Media::Pdf => {
            let mut head = [0u8; 6];
            let n = read_at(0, &mut head);
            n == 6 && head.starts_with(b"%PDF-") && head[5].is_ascii_digit()
        }
    }
}

fn film_boxes(read_at: &mut dyn FnMut(u64, &mut [u8]) -> usize, len: u64) -> bool {
    let mut at = 0u64;
    // A `moov` found before any `ftyp`: an old QuickTime movie, unless an
    // `ftyp` after it names a picture (Codex's third review, 12 Nov: an
    // empty `moov` in front of an AVIF passed).
    let mut movie = false;
    for walked in 0..ALL_BOXES {
        if !movie && walked >= LEADING_BOXES {
            return false;
        }
        let mut header = [0u8; 16];
        let got = read_at(at, &mut header);
        if got < 8 {
            return movie;
        }
        let kind: [u8; 4] = [header[4], header[5], header[6], header[7]];
        let small = u64::from(u32::from_be_bytes([
            header[0], header[1], header[2], header[3],
        ]));
        let rest = len - at;
        let size = match small {
            // To the end of the file: only the movie itself can be last
            // without anything after it to find.
            0 => rest,
            1 => {
                if got < 16 {
                    return false;
                }
                let big = u64::from_be_bytes([
                    header[8], header[9], header[10], header[11], header[12], header[13],
                    header[14], header[15],
                ]);
                // A 64-bit size counts its own 16-byte header.
                if big < 16 {
                    return false;
                }
                big
            }
            n if n < 8 => return false,
            n => n,
        };
        if size > rest {
            return false;
        }
        if &kind == b"ftyp" {
            return small != 0 && small != 1 && ftyp_is_a_films(read_at, at, size);
        }
        if &kind == b"moov" {
            // One with nothing in it isn't a movie.
            let header_len = if small == 1 { 16 } else { 8 };
            if size <= header_len {
                return false;
            }
            movie = true;
        } else if !movie && !QUICKTIME_LEADING.contains(&&kind) {
            // Before the movie, only what QuickTime puts there; after it,
            // anything (its user data, say), walked past to the end.
            return false;
        }
        if small == 0 {
            return movie;
        }
        at = match at.checked_add(size) {
            Some(next) if next < len => next,
            _ => return movie,
        };
    }
    false
}

/// An `ftyp` box at `at`, `size` bytes: a few dozen bytes, whole brands, a
/// film's main brand, and no picture's brand among the rest.
fn ftyp_is_a_films(read_at: &mut dyn FnMut(u64, &mut [u8]) -> usize, at: u64, size: u64) -> bool {
    if !(16..=4096).contains(&size) || !size.is_multiple_of(4) {
        return false;
    }
    let mut body = vec![0u8; size as usize];
    if read_at(at, &mut body) != body.len() {
        return false;
    }
    let brand = |i: usize| -> &[u8] { &body[i..i + 4] };
    if !VIDEO_BRANDS.iter().any(|b| brand(8) == *b) {
        return false;
    }
    // The minor version at 12, then the compatible brands from 16.
    (16..body.len())
        .step_by(4)
        .all(|i| !PICTURE_BRANDS.iter().any(|b| brand(i) == *b))
}

/// The main brands of an MPEG-4 sound file (`.m4a`, an audiobook's `.m4b`).
/// Plenty are written with a film's brand (`isom`, `mp42`), which pass too.
const AUDIO_BRANDS: &[&[u8; 4]] = &[b"M4A ", b"M4B ", b"M4P ", b"F4A ", b"F4B "];

/// Whether a file starts the way a sound file does: WAV's `RIFF`/`RF64` with
/// `WAVE`, AIFF's `FORM` with `AIFF` or `AIFC`, Core Audio's `caff`, FLAC's
/// `fLaC`, an MP3 or AAC's `ID3` tag or frame sync, or an MPEG-4's `ftyp`
/// with a sound or film brand. The player only ever gets the file's bytes,
/// so this is about not handing it something that's plainly another kind.
fn sound_file(read_at: &mut dyn FnMut(u64, &mut [u8]) -> usize, len: u64) -> bool {
    let mut head = [0u8; 12];
    let n = read_at(0, &mut head);
    if n < 4 || len < 4 {
        return false;
    }
    let at = |i: usize, tag: &[u8; 4]| n >= i + 4 && &head[i..i + 4] == tag;
    if (at(0, b"RIFF") || at(0, b"RF64")) && at(8, b"WAVE") {
        return true;
    }
    if at(0, b"FORM") && (at(8, b"AIFF") || at(8, b"AIFC")) {
        return true;
    }
    if at(0, b"caff") || at(0, b"fLaC") || head.starts_with(b"ID3") {
        return true;
    }
    // An MPEG audio or ADTS frame: eleven set bits of sync, then a layer.
    if head[0] == 0xFF
        && ((head[1] & 0xE0 == 0xE0 && head[1] & 0x06 != 0) || head[1] & 0xF6 == 0xF0)
    {
        return true;
    }
    if at(4, b"ftyp") && n >= 12 {
        let brand: [u8; 4] = [head[8], head[9], head[10], head[11]];
        return AUDIO_BRANDS.contains(&&brand) || film_boxes(read_at, len);
    }
    false
}

/// A native thumbnail's exact filesystem version. mtime alone can be put
/// back after a write; inode and ctime also detect replacements and edits.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct MediaVersion {
    pub device: u64,
    pub inode: u64,
    pub length: u64,
    pub modified: i64,
    pub modified_ns: i64,
    pub changed: i64,
    pub changed_ns: i64,
}

pub fn media_version(meta: &std::fs::Metadata) -> Option<MediaVersion> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        Some(MediaVersion {
            device: meta.dev(),
            inode: meta.ino(),
            length: meta.len(),
            modified: meta.mtime(),
            modified_ns: meta.mtime_nsec(),
            changed: meta.ctime(),
            changed_ns: meta.ctime_nsec(),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// A file the rules have checked, held open: the view reads this, not the
/// path again, so a file swapped in at the path afterwards (or a folder
/// above it swapped for a link) is never what's shown.
#[derive(Debug)]
pub struct CheckedFile {
    /// Where it was, symlinks followed: for its name, its folder (a PDF's
    /// relative links) and checking a drag still means this file.
    pub real: PathBuf,
    pub file: std::fs::File,
    pub len: u64,
}

/// What to do with a video or PDF the pane or the review window would show.
#[derive(Debug)]
pub enum MediaVerdict {
    /// Show this file, the one held open.
    Show(CheckedFile),
    /// Don't, and say why.
    Refuse(String),
}

/// Decides about showing the file at `path` (absolute) in the app's own
/// view: only this Mac's own file (another Mac's path names a file on that
/// Mac, and one here at the same path isn't it), and only a real one of the
/// kind its name says, after its symlinks are followed, so a `.mp4` that's a
/// link to a key file or a script is never read as a film. The real file is
/// opened once, without following a link put there since and without waiting
/// on a pipe, and everything after that is checked on what was opened.
pub fn decide_media(path: &str, origin: Origin) -> MediaVerdict {
    let given = crate::highlights::last_component(path);
    let name = if given.is_empty() { "That file" } else { given };
    let Some(kind) = media_kind(path) else {
        return MediaVerdict::Refuse(format!(
            "{name} isn't a document, video or sound file this pane can preview, so it opens in its own app."
        ));
    };
    let (what, verb) = match kind {
        Media::Video => ("a video", "play it"),
        Media::Audio => ("a sound file", "play it"),
        Media::Pdf => ("a PDF", "show it"),
        Media::Office => ("an Office or iWork document", "show it"),
    };
    if origin == Origin::OtherMac {
        return MediaVerdict::Refuse(format!(
            "{name} is on another Mac, so it can't {} here yet.",
            if matches!(kind, Media::Video | Media::Audio) {
                "play"
            } else {
                "show"
            }
        ));
    }
    let given_path = Path::new(path);
    if on_a_share(given_path) {
        return MediaVerdict::Refuse(format!("{name} is on a network share or names a device, so Threadbear doesn't open it from here."));
    }
    if !given_path.is_absolute() {
        return MediaVerdict::Refuse(format!("Threadbear couldn't tell where {name} is."));
    }
    #[cfg(windows)]
    let _local = match crate::local_path::LocalPath::new(given_path) {
        Ok(local) => local,
        Err(_) => {
            return MediaVerdict::Refuse(format!(
                "{name} isn't there any more, or isn't an accessible local file."
            ))
        }
    };
    let Ok(resolved) = real_path(given_path) else {
        return MediaVerdict::Refuse(format!("{name} isn't there any more."));
    };
    let not_really = || {
        MediaVerdict::Refuse(format!(
            "{name} isn't really {what}, so Threadbear didn't {verb}."
        ))
    };
    if media_kind(&resolved.to_string_lossy()) != Some(kind) {
        return not_really();
    }
    #[cfg(windows)]
    let opened = local_open(given_path);
    #[cfg(not(windows))]
    let opened = open_without_waiting(&resolved);
    let Ok(mut file) = opened else {
        return MediaVerdict::Refuse(format!(
            "{name} changed or went while Threadbear looked at it, so it didn't {verb}."
        ));
    };
    let Ok(metadata) = file.metadata() else {
        return not_really();
    };
    let package = metadata.is_dir()
        && kind == Media::Office
        && ["key", "pages", "numbers"].contains(&extension(&resolved).as_str());
    let len = if metadata.is_file() {
        metadata.len()
    } else if package {
        0
    } else {
        return not_really();
    };
    if !package && !looks_like_at(kind, &mut |at, buf| read_at(&file, at, buf), len) {
        return not_really();
    }
    {
        // From the start for the view (Windows's positioned reads move it).
        use std::io::Seek;
        let _ = file.seek(std::io::SeekFrom::Start(0));
    }
    MediaVerdict::Show(CheckedFile {
        real: resolved,
        file,
        len,
    })
}

/// Reads what it can of `buf` from `file` at `at`, without moving where the
/// file is read from next (the view reads it from its start).
fn read_at(file: &std::fs::File, at: u64, buf: &mut [u8]) -> usize {
    let mut got = 0;
    while got < buf.len() {
        #[cfg(unix)]
        let n = std::os::unix::fs::FileExt::read_at(file, &mut buf[got..], at + got as u64);
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_read(file, &mut buf[got..], at + got as u64);
        match n {
            Ok(0) | Err(_) => break,
            Ok(n) => got += n,
        }
    }
    got
}

/// Opens the real file for reading: not through a link swapped in for it
/// since it was resolved (O_NOFOLLOW), and without waiting if it's become a
/// pipe, which would hold the app until something wrote to it (O_NONBLOCK;
/// the opened file's own type is checked after).
fn open_without_waiting(real: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC);
    }
    options.open(real)
}

/// A link shown in a refusal: long ones cut in the middle (`LinkPolicy.shown`).
/// Never in a question about opening one, which shows it whole.
pub fn shown(url: &str, limit: usize) -> String {
    let count = url.chars().count();
    if count <= limit {
        return url.to_owned();
    }
    let head: String = url.chars().take(limit * 2 / 3).collect();
    let tail: String = url.chars().skip(count - limit / 3).collect();
    format!("{head}…{tail}")
}

/// The question for a link that starts another app (`OpenGate.openOther`),
/// with all of the link in it, as it opens: never cut in the middle, where
/// what it says to do could hide (Daybreak 167). `link_kind` keeps one that
/// asks short enough to show whole.
pub fn link_question(url: &str, app: &str) -> Question {
    let (url, app) = (visible(url), visible(app));
    Question {
        title: format!("Open this link in {app}?"),
        detail: format!("It isn't a web page: it starts {app}, which acts on what the link says. It's from a thread, so Threadbear asks first.\n\n{url}"),
        yes: format!("Open in {app}"),
        always: None,
    }
}

/// `link_question`, for the app the system would start: one that isn't
/// installed where apps go (a bundle in a project folder that claimed the
/// link's scheme, which Launch Services registers on sight) is named with
/// its folder, and that opening the link runs it, as a file opening in one
/// is (`open_kind`). It only said the app's name.
pub fn link_question_for(url: &str, app: &OpeningApp) -> Question {
    let mut question = link_question(url, &app.name);
    if !installed_where_apps_are(&app.path) {
        let folder = app
            .path
            .parent()
            .map(|p| visible(&p.to_string_lossy()))
            .unwrap_or_default();
        question.detail = format!("It isn't a web page: it starts {}, an app in {folder}, not one installed where apps go, so opening it would run that app. It's from a thread, so Threadbear asks first.\n\n{}", visible(&app.name), visible(url));
    }
    question
}

/// Threadbear's own scheme, never handed back to the system.
pub fn is_own_scheme(url: &str) -> bool {
    scheme(url).is_some_and(|s| s == "threadbear")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn media_versions_catch_same_length_writes_with_restored_mtime_and_replacements() {
        use std::fs::{self, File, FileTimes};
        let scratch = Scratch::new("media-version");
        let path = scratch.path("held.pdf");
        fs::write(&path, b"first").unwrap();
        let metadata = fs::metadata(&path).unwrap();
        let version = media_version(&metadata);
        std::thread::sleep(std::time::Duration::from_millis(3));
        fs::write(&path, b"other").unwrap();
        File::open(&path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(metadata.modified().unwrap()))
            .unwrap();
        let changed = fs::metadata(&path).unwrap();
        assert_eq!(metadata.len(), changed.len());
        assert_eq!(metadata.modified().unwrap(), changed.modified().unwrap());
        assert_ne!(version, media_version(&changed));
        fs::rename(&path, scratch.path("old.pdf")).unwrap();
        fs::write(&path, b"first").unwrap();
        File::open(&path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(metadata.modified().unwrap()))
            .unwrap();
        assert_ne!(version, media_version(&fs::metadata(&path).unwrap()));
    }

    use std::fs;

    fn none(_: &Path) -> Option<OpeningApp> {
        None
    }

    /// A folder of its own under the system's temp folder, removed at the end.
    struct Scratch(PathBuf);
    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir =
                std::env::temp_dir().join(format!("tb-open-policy-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            // As `look` resolves paths, so a path made here is the one it gives back.
            Scratch(dunce::canonicalize(&dir).unwrap())
        }
        fn path(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }
        fn file(&self, rel: &str, body: &str) -> PathBuf {
            let p = self.path(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, body).unwrap();
            p
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn app_bundle(s: &Scratch, rel: &str) -> PathBuf {
        let app = s.path(rel);
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        fs::write(app.join("Contents/Info.plist"), "<plist/>").unwrap();
        app
    }

    /// Finding 58: a skill path with a `#` in it named the sibling `.app`
    /// once pasted into `file://`. The URL is built from the path, and the
    /// path is what's looked at, so the `.app` never comes into it.
    #[test]
    fn a_hash_in_a_path_stays_part_of_the_name() {
        let s = Scratch::new("hash");
        app_bundle(&s, ".agents/skills/Inspect.app");
        let skill = s.file(".agents/skills/Inspect.app#help/SKILL.md", "# skill");
        let url = file_url(&skill.to_string_lossy());
        assert!(url.ends_with("/Inspect.app%23help/SKILL.md"), "{url}");
        assert!(!url.contains('#'));
        match decide_file(&skill.to_string_lossy(), Origin::ThisMac, &none) {
            FileVerdict::Open {
                url: opened,
                resolved,
                ..
            } => {
                assert_eq!(resolved, skill);
                assert_eq!(opened, url);
            }
            other => panic!("{other:?}"),
        }
        // A link to it written as a URL keeps the %23 in the name, and a
        // bare # cuts the fragment off, as a URL parser would, before the
        // path is decoded: the .app is a folder, so it's refused as a program.
        #[cfg(not(windows))]
        {
            let encoded = format!(
                "{}/.agents/skills/Inspect.app%23help/SKILL.md",
                s.0.to_string_lossy()
            );
            assert_eq!(
                link_kind(&encoded),
                LinkKind::File(skill.to_string_lossy().into_owned())
            );
            let bare = [
                "file://",
                &s.0.to_string_lossy(),
                "/.agents/skills/Inspect.app#help/SKILL.md",
            ]
            .concat();
            let LinkKind::File(cut) = link_kind(&bare) else {
                panic!()
            };
            assert!(cut.ends_with("/Inspect.app"));
            assert!(matches!(
                decide_file(&cut, Origin::ThisMac, &none),
                FileVerdict::Ask { .. }
            ));
        }
        // The two above are Unix paths: `file://` plus a drive path isn't a
        // URL. A Windows path with a drive letter is taken as written, # and
        // all, so nothing in it is cut off.
        #[cfg(windows)]
        assert_eq!(
            link_kind(&skill.to_string_lossy()),
            LinkKind::File(skill.to_string_lossy().into_owned())
        );
    }

    /// Findings 59 and 64: a `.command` (or any program) a reply links to,
    /// inline code or a Markdown link, asks first.
    #[test]
    fn programs_ask_first() {
        let s = Scratch::new("programs");
        for rel in [
            "docs/report.command",
            "run.sh",
            "x.tool",
            "Setup.pkg",
            "a.terminal",
            "go.webloc",
            "a.jar",
        ] {
            let p = s.file(rel, "#!/bin/sh\necho hi\n");
            assert!(
                matches!(
                    decide_file(&p.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Ask { .. }
                ),
                "{rel}"
            );
        }
        let app = app_bundle(&s, "Tool.app");
        assert!(matches!(
            decide_file(&app.to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Ask { .. }
        ));
        // A bundle without the name: still a bundle.
        let plain = app_bundle(&s, "Notes");
        assert!(matches!(
            decide_file(&plain.to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Ask { .. }
        ));
    }

    #[test]
    fn scripts_and_unknown_kinds_ask() {
        let s = Scratch::new("scripts");
        for rel in [
            "build.py",
            "a.js",
            "tool.rb",
            "x.applescript",
            "noextension",
            "thing.weird",
        ] {
            let p = s.file(rel, "print(1)");
            assert!(
                matches!(
                    decide_file(&p.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Ask { .. }
                ),
                "{rel}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_executable_without_a_kind_asks() {
        use std::os::unix::fs::PermissionsExt;
        let s = Scratch::new("exec");
        let p = s.file("payload", "#!/bin/sh\n");
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        let FileVerdict::Ask { question, .. } =
            decide_file(&p.to_string_lossy(), Origin::ThisMac, &none)
        else {
            panic!()
        };
        assert!(question.detail.contains("marked as a program"));
    }

    #[test]
    fn documents_and_folders_open() {
        let s = Scratch::new("docs");
        for rel in [
            "docs/report.md",
            "shot.png",
            "a.pdf",
            "src/main.rs",
            "data.csv",
            "page.html",
        ] {
            let p = s.file(rel, "x");
            assert!(
                matches!(
                    decide_file(&p.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Open { .. }
                ),
                "{rel}"
            );
        }
        assert!(matches!(
            decide_file(&s.path("docs").to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Open { .. }
        ));
    }

    /// `std::fs::canonicalize` gives a Windows path in its verbatim form,
    /// `\\?\C:\...`. Built into a URL that was `file:////%3F/C%3A/...`, and a
    /// question named the file by it. The real file opens by its drive path.
    #[cfg(windows)]
    #[test]
    fn a_file_on_windows_opens_by_its_drive_path() {
        let s = Scratch::new("drive");
        let doc = s.file("notes.md", "x");
        let FileVerdict::Open { url, resolved, .. } =
            decide_file(&doc.to_string_lossy(), Origin::ThisMac, &none)
        else {
            panic!()
        };
        let text = resolved.to_string_lossy().into_owned();
        assert!(!text.starts_with(r"\\"), "{text}");
        assert!(
            url.starts_with(&["file:///", &text[..1], ":/"].concat()),
            "{url}"
        );
        assert!(url.ends_with("/notes.md"), "{url}");
        let program = s.file("go.command", "x");
        let FileVerdict::Ask { question, .. } =
            decide_file(&program.to_string_lossy(), Origin::ThisMac, &none)
        else {
            panic!()
        };
        assert!(!question.detail.contains(r"\\?\"), "{}", question.detail);
    }

    /// Names Windows reads as a device however they end, which dunce lets
    /// through as a drive path (Codex's review of PR #57).
    #[test]
    fn device_names_are_known_whatever_follows_them() {
        for name in [
            "NUL",
            "nul.txt",
            "NUL.tar.gz",
            "Con .md",
            "com0",
            "COM9.x",
            "lpt¹.md",
            "LPT³",
            "CONIN$",
            "conout$.log",
        ] {
            assert!(is_device_name(name), "{name}");
        }
        for name in [
            "NULL",
            "console.md",
            "COM10",
            "LPT",
            "notes.md",
            "AUXILIARY.txt",
            "xNUL.md",
            "COMx",
        ] {
            assert!(!is_device_name(name), "{name}");
        }
    }

    /// What Windows would take to another machine or a device, read from
    /// the text alike everywhere.
    #[test]
    fn shares_and_devices_are_known_by_their_start() {
        for path in [
            r"\\host\share\a.md",
            "//host/share/a.md",
            r"\/host/share",
            r"\\?\UNC\host\share\a.md",
            r"\\.\pipe\x",
            r"\\?\GLOBALROOT\Device\x",
            r"\??\UNC\host\share\x",
            r"\??\C:\x",
            r"\\?\Volume{1}\x",
        ] {
            assert!(is_share_or_device(path), "{path}");
        }
        for path in [
            r"C:\work\a.md",
            "C:/work/a.md",
            r"\\?\C:\work\a.md",
            r"\\?\c:",
            r"\work\a.md",
            "/Users/m/a.md",
            "a.md",
            "",
        ] {
            assert!(!is_share_or_device(path), "{path}");
        }
    }

    /// A share or a device a reply links to is refused before anything looks
    /// at it: looking would reach that machine with the user's sign-in.
    #[cfg(windows)]
    #[test]
    fn a_share_or_a_device_on_windows_is_refused_unlooked() {
        for path in [
            r"\\attacker\share\a.md",
            "//attacker/share/a.md",
            r"\\?\UNC\attacker\share\a.md",
            r"\\.\pipe\x",
            r"\\?\GLOBALROOT\Device\x.md",
        ] {
            assert!(
                matches!(decide_file(path, Origin::ThisMac, &none), FileVerdict::Refuse(why) if why.contains("network share")),
                "{path}"
            );
            assert!(
                matches!(decide_media(&format!("{path}.mp4"), Origin::ThisMac), MediaVerdict::Refuse(why) if why.contains("network share")),
                "{path}"
            );
            assert!(real_path(Path::new(path)).is_err(), "{path}");
        }
        // A part named as a device, however it ends, is refused unlooked too.
        let device = Path::new(r"C:\work\NUL.part.md");
        assert!(
            matches!(decide_file(&device.to_string_lossy(), Origin::ThisMac, &none), FileVerdict::Refuse(why) if why.contains("names a device"))
        );
        // A drive's verbatim form is still this machine's file.
        let s = Scratch::new("verbatim");
        let doc = s.file("notes.md", "x");
        let verbatim = std::fs::canonicalize(&doc).unwrap();
        assert!(verbatim.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(real_path(&verbatim).unwrap(), doc);
    }

    #[cfg(windows)]
    #[test]
    fn windows_links_are_resolved_locally_before_any_file_probe() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let s = Scratch::new("local-links");
        let doc = s.file("real/notes.md", "notes");
        let local = s.path("local.md");
        symlink_file(&doc, &local).unwrap();
        assert_eq!(real_path(&local).unwrap(), doc);
        assert_eq!(local_read(&local, 4096).unwrap(), b"notes");
        fs::create_dir_all(s.path("nested")).unwrap();
        let relative = s.path("nested/link.md");
        symlink_file(r"..\real\notes.md", &relative).unwrap();
        assert_eq!(local_read(&relative, 4096).unwrap(), b"notes");
        let dir_link = s.path("folder");
        symlink_dir(doc.parent().unwrap(), &dir_link).unwrap();
        assert_eq!(real_path(&dir_link.join("notes.md")).unwrap(), doc);
        // No server is needed: permission denied comes from the path guard,
        // not a failed network lookup. Both a final link and an ancestor.
        let remote = s.path("remote.md");
        symlink_file(r"\\127.0.0.1\tb-no-share\notes.md", &remote).unwrap();
        let ancestor = s.path("remote-folder");
        symlink_dir(r"\\127.0.0.1\tb-no-share", &ancestor).unwrap();
        let device = s.path("device.md");
        symlink_file(r"\\.\NUL", &device).unwrap();
        for path in [remote, ancestor.join("notes.md"), device] {
            assert_eq!(
                real_path(&path).unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied,
                "{}",
                path.display()
            );
            assert_eq!(
                local_metadata(&path).unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied
            );
            assert_eq!(
                local_read(&path, 4096).unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied
            );
            assert!(matches!(
                decide_file(&path.to_string_lossy(), Origin::ThisMac, &none),
                FileVerdict::Refuse(_)
            ));
            assert!(crate::file_identity::FileIdentity::of(&path).is_none());
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_urls_round_trip_to_a_drive_path() {
        assert_eq!(
            link_kind("file:///C:/work/notes%20one.md"),
            LinkKind::File("C:/work/notes one.md".into())
        );
        assert_eq!(
            link_kind("file://localhost/C:/work/notes.md"),
            LinkKind::File("C:/work/notes.md".into())
        );
        assert_eq!(link_kind("C:NUL"), LinkKind::File("C:NUL".into()));
        assert!(matches!(
            decide_file("C:NUL", Origin::ThisMac, &none),
            FileVerdict::Refuse(_)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn windows_normalizes_dot_segments_before_following_links_and_refuses_ambiguous_names() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let s = Scratch::new("normalize");
        s.file("work/notes.md", "local");
        let dotted = format!(r"\\?\{}\work ", s.0.display());
        symlink_dir(r"\\127.0.0.1\tb-no-share", &dotted).unwrap();
        assert_eq!(
            local_metadata(&s.path(r"work \notes.md"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
        let elsewhere = s.file("elsewhere/x.md", "different file");
        fs::create_dir_all(s.path("elsewhere/sub")).unwrap();
        symlink_dir(s.path("elsewhere/sub"), s.path("dirlink")).unwrap();
        symlink_file(r"\\127.0.0.1\tb-no-share\x.md", s.path("x.md")).unwrap();
        assert_eq!(
            local_metadata(&s.path(r"dirlink\..\x.md"))
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert_eq!(local_read(&elsewhere, 64).unwrap(), b"different file");
        let listed = crate::local_files::list(&serde_json::json!({ "path": s.0 })).unwrap();
        assert!(listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "x.md" && e["size"].is_null()));
        assert!(crate::local_files::read(
            &serde_json::json!({ "path": s.path(r"dirlink\..\x.md") })
        )
        .is_err());
        fs::remove_dir(&dotted).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_short_alias_cannot_hide_a_reserved_long_name() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        #[link(name = "kernel32")]
        extern "system" {
            fn GetShortPathNameW(long: *const u16, short: *mut u16, size: u32) -> u32;
        }
        let s = Scratch::new("reserved-alias");
        let file = PathBuf::from(format!(r"\\?\{}\NUL.part.md", s.0.display()));
        fs::write(&file, b"ordinary disk bytes").unwrap();
        let long: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut out = vec![0u16; 32768];
        let len = unsafe { GetShortPathNameW(long.as_ptr(), out.as_mut_ptr(), out.len() as u32) }
            as usize;
        assert!(len > 0 && len < out.len());
        // Volumes with 8.3 creation off return the long spelling unchanged;
        // both it and an alias on a volume with 8.3 enabled must be refused.
        let alias = PathBuf::from(std::ffi::OsString::from_wide(&out[..len]));
        assert_eq!(
            local_metadata(&alias).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert!(look(&alias, &none).is_none());
        assert!(crate::file_identity::FileIdentity::of(&alias).is_none());
        fs::remove_file(file).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_guards_hold_ancestors_and_read_handles_survive_a_swap() {
        use std::io::Read;
        let s = Scratch::new("locked");
        let doc = s.file("folder/notes.md", "the file opened");
        let guard = crate::local_path::LocalPath::new(&doc).unwrap();
        assert!(
            fs::rename(&doc, s.path("folder/old.md")).is_err(),
            "the checked file's name must be locked"
        );
        drop(guard);
        let mut file = local_open(&doc).unwrap();
        fs::rename(&doc, s.path("folder/old.md")).unwrap();
        std::os::windows::fs::symlink_file(r"\\127.0.0.1\tb-no-share\notes.md", &doc).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"the file opened");
        drop(file);
        assert!(local_read(&doc, 64).is_err());
    }

    #[test]
    fn physical_volume_mappings_have_no_path_tail_or_redirector() {
        for name in [r"\Device\HarddiskVolume3", r"\Device\CdRom0"] {
            assert!(is_local_volume_device(name));
        }
        for name in [
            r"\Device\HarddiskVolume3\repo\link",
            r"\Device\HarddiskVolumeShadowCopy1",
            r"\Device\Mup\server",
            r"\Device\CdRom0\x",
        ] {
            assert!(!is_local_volume_device(name));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_editing_refuses_a_link_swap_and_reads_a_log_with_a_writer_open() {
        let s = Scratch::new("editor");
        let doc = s.file("notes.md", "original");
        let writer = fs::OpenOptions::new().write(true).open(&doc).unwrap();
        assert_eq!(local_read(&doc, 64).unwrap(), b"original");
        drop(writer);
        let mut editor = crate::text_file::TextFileDocument::new(&doc);
        assert_eq!(editor.load().unwrap(), "original");
        editor.save("local edit").unwrap();
        assert_eq!(fs::read(&doc).unwrap(), b"local edit");
        fs::rename(&doc, s.path("old.md")).unwrap();
        std::os::windows::fs::symlink_file(r"\\127.0.0.1\tb-no-share\notes.md", &doc).unwrap();
        assert!(editor.changed_on_disk().is_err());
        assert!(editor.save("do not send this").is_err());
        assert_eq!(fs::read(s.path("old.md")).unwrap(), b"local edit");
    }

    /// A file whose path is too long for its drive form keeps the verbatim
    /// one, which no URL the system opens can carry: refused, not handed on
    /// as `file:////%3F/...`.
    #[cfg(windows)]
    #[test]
    fn a_file_past_windows_path_limit_is_refused_not_opened_broken() {
        let s = Scratch::new("long");
        let deep = s.path(&["a".repeat(100), "b".repeat(100), "c".repeat(100)].join("\\"));
        // Made through the verbatim form, which has no length limit.
        fs::create_dir_all(format!(r"\\?\{}", deep.display())).unwrap();
        let doc = deep.join("notes.md");
        fs::write(format!(r"\\?\{}", doc.display()), "x").unwrap();
        assert!(real_path(&doc)
            .unwrap()
            .to_string_lossy()
            .starts_with(r"\\?\"));
        assert!(
            matches!(decide_file(&doc.to_string_lossy(), Origin::ThisMac, &none), FileVerdict::Refuse(why) if why.contains("too long"))
        );
    }

    /// A kind of file Threadbear can't place asks naming its app, and offers
    /// to always open that kind there (Mike, 19 Nov: asked every time for his
    /// own Tandem's projects). Once remembered it opens; the same kind going
    /// to another app, or the same app somewhere else, still asks, and so
    /// does anything that would ask for another reason.
    /// TextEdit's real place stands in for Tandem's: an Always only names
    /// an app at its real path, so the app has to be there.
    #[cfg(target_os = "macos")]
    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 220 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    fn an_unknown_kind_can_be_trusted_to_its_installed_app() {
        let s = Scratch::new("trust");
        let project = s.file("Workbench Drawers.tandem", "{}");
        let given = project.to_string_lossy().into_owned();
        let tandem = |_: &Path| {
            Some(OpeningApp {
                path: "/System/Applications/TextEdit.app".into(),
                bundle_id: Some("com.mikecann.tandem".into()),
                name: "Tandem".into(),
            })
        };
        let FileVerdict::Ask { question, look, .. } = decide_file(&given, Origin::ThisMac, &tandem)
        else {
            panic!()
        };
        assert_eq!(question.title, "Open in Tandem?");
        assert!(question.detail.starts_with("Workbench Drawers.tandem came from a thread. Threadbear doesn't know .tandem files, and Tandem may run what's in them."), "{}", question.detail);
        assert_eq!(
            question.always.as_deref(),
            Some("Always open .tandem in Tandem")
        );
        let kind = look.trustable.expect("trustable");
        assert_eq!(
            kind,
            TrustedOpener {
                extension: "tandem".into(),
                bundle_id: "com.mikecann.tandem".into(),
                app: "/System/Applications/TextEdit.app".into()
            }
        );

        // Remembered: opens, in Tandem, and is still checked as that file.
        let FileVerdict::Open { with, look, .. } = decide_file_trusting(
            &given,
            Origin::ThisMac,
            &tandem,
            std::slice::from_ref(&kind),
        ) else {
            panic!("a remembered kind asked")
        };
        assert_eq!(
            with,
            Opener::App("/System/Applications/TextEdit.app".into())
        );
        assert!(still_same(&given, &look, &tandem));
        // Its name in capitals is the same kind.
        let shouty = s.file("LOUD.TANDEM", "{}");
        assert!(matches!(
            decide_file_trusting(
                &shouty.to_string_lossy(),
                Origin::ThisMac,
                &tandem,
                std::slice::from_ref(&kind)
            ),
            FileVerdict::Open { .. }
        ));

        // Another app claiming .tandem, or Tandem's id at another place.
        let other = |_: &Path| {
            Some(OpeningApp {
                path: "/Applications/Other.app".into(),
                bundle_id: Some("com.other.app".into()),
                name: "Other".into(),
            })
        };
        assert!(matches!(
            decide_file_trusting(&given, Origin::ThisMac, &other, std::slice::from_ref(&kind)),
            FileVerdict::Ask { .. }
        ));
        let moved = |_: &Path| {
            Some(OpeningApp {
                path: "/Applications/Copy/Tandem.app".into(),
                bundle_id: Some("com.mikecann.tandem".into()),
                name: "Tandem".into(),
            })
        };
        assert!(matches!(
            decide_file_trusting(&given, Origin::ThisMac, &moved, std::slice::from_ref(&kind)),
            FileVerdict::Ask { .. }
        ));
        // Tandem's id from an app under Application Support, where a
        // thread may work: asks, with no Always.
        if let Some(home) = std::env::var_os("HOME") {
            let support =
                PathBuf::from(home).join("Library/Application Support/Project/Tandem.app");
            let there = |_: &Path| {
                Some(OpeningApp {
                    path: support.clone(),
                    bundle_id: Some("com.mikecann.tandem".into()),
                    name: "Tandem".into(),
                })
            };
            let FileVerdict::Ask { question, .. } = decide_file(&given, Origin::ThisMac, &there)
            else {
                panic!()
            };
            assert!(question.always.is_none());
        }
        let finder = |_: &Path| {
            Some(OpeningApp {
                path: "/System/Library/CoreServices/Finder.app".into(),
                bundle_id: Some("com.apple.finder".into()),
                name: "Finder".into(),
            })
        };
        // A file named like a document that was pointed at Finder or an
        // unpacker asks, with no Always.
        let json = s.file("data.json", "x");
        let FileVerdict::Ask { question, .. } =
            decide_file(&json.to_string_lossy(), Origin::ThisMac, &finder)
        else {
            panic!("a document went to Finder")
        };
        assert!(question.always.is_none() && question.detail.contains("opens what's inside it"));
        let unpacker = |_: &Path| {
            Some(OpeningApp {
                path: "/System/Library/CoreServices/Applications/Archive Utility.app".into(),
                bundle_id: Some("com.apple.archiveutility".into()),
                name: "Archive Utility".into(),
            })
        };
        assert!(matches!(
            decide_file(&json.to_string_lossy(), Origin::ThisMac, &unpacker),
            FileVerdict::Ask { .. }
        ));
        // A document sent to System Events asks too.
        let events = |_: &Path| {
            Some(OpeningApp {
                path: "/System/Library/CoreServices/System Events.app".into(),
                bundle_id: Some("com.apple.systemevents".into()),
                name: "System Events".into(),
            })
        };
        assert!(matches!(
            decide_file(&json.to_string_lossy(), Origin::ThisMac, &events),
            FileVerdict::Ask { .. }
        ));
        // A package going to an unpacker asks; a folder still goes to Finder.
        fs::create_dir_all(s.path("notes.rtfd")).unwrap();
        assert!(matches!(
            decide_file(
                &s.path("notes.rtfd").to_string_lossy(),
                Origin::ThisMac,
                &unpacker
            ),
            FileVerdict::Ask { .. }
        ));
        fs::create_dir_all(s.path("plain")).unwrap();
        assert!(matches!(
            decide_file(&s.path("plain").to_string_lossy(), Origin::ThisMac, &finder),
            FileVerdict::Open { .. }
        ));
        // Finder, or an alias or a disk image: no Always.
        let alias = s.file("go.alias", "x");
        let FileVerdict::Ask { question, .. } =
            decide_file(&alias.to_string_lossy(), Origin::ThisMac, &finder)
        else {
            panic!()
        };
        assert!(question.always.is_none());
        for rel in ["go.alias", "disk.dmg", "build.py", "deploy.zsh"] {
            let p = s.file(rel, "x");
            let FileVerdict::Ask { question, .. } =
                decide_file(&p.to_string_lossy(), Origin::ThisMac, &tandem)
            else {
                panic!("{rel}")
            };
            assert!(question.always.is_none(), "{rel}");
        }
        // Tandem's id from an app in the project: asks, with no Always.
        let app_in_project = s.path("Tandem.app");
        let in_project = |_: &Path| {
            Some(OpeningApp {
                path: app_in_project.clone(),
                bundle_id: Some("com.mikecann.tandem".into()),
                name: "Tandem".into(),
            })
        };
        let FileVerdict::Ask { question, look, .. } = decide_file_trusting(
            &given,
            Origin::ThisMac,
            &in_project,
            std::slice::from_ref(&kind),
        ) else {
            panic!()
        };
        assert!(question.always.is_none() && look.trustable.is_none());

        // A remembered kind never covers a program or a script.
        {
            use std::os::unix::fs::PermissionsExt;
            let program = s.file("payload.tandem", "#!/bin/sh\n");
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
            let FileVerdict::Ask { question, .. } = decide_file_trusting(
                &program.to_string_lossy(),
                Origin::ThisMac,
                &tandem,
                std::slice::from_ref(&kind),
            ) else {
                panic!("a program opened")
            };
            assert!(question.always.is_none());
        }
        let script = s.file("go.command", "x");
        let command = TrustedOpener {
            extension: "command".into(),
            ..kind
        };
        assert!(matches!(
            decide_file_trusting(
                &script.to_string_lossy(),
                Origin::ThisMac,
                &tandem,
                &[command]
            ),
            FileVerdict::Ask { .. }
        ));
        // No extension, or no bundle id: nothing to remember.
        let bare = s.file("Makefile2", "x");
        let FileVerdict::Ask { question, .. } =
            decide_file(&bare.to_string_lossy(), Origin::ThisMac, &tandem)
        else {
            panic!()
        };
        assert!(question.always.is_none());
        let unnamed = |_: &Path| {
            Some(OpeningApp {
                path: "/System/Applications/TextEdit.app".into(),
                bundle_id: None,
                name: "Tandem".into(),
            })
        };
        let FileVerdict::Ask { question, .. } = decide_file(&given, Origin::ThisMac, &unnamed)
        else {
            panic!()
        };
        assert!(question.always.is_none());
    }

    /// A document whose app would run it (a `.md` set to open in Terminal).
    #[test]
    fn a_document_going_to_a_code_runner_asks() {
        let s = Scratch::new("runner");
        let p = s.file("notes.md", "x");
        let terminal = |_: &Path| {
            Some(OpeningApp {
                path: PathBuf::from("/System/Applications/Utilities/Terminal.app"),
                bundle_id: Some("com.apple.Terminal".into()),
                name: "Terminal".into(),
            })
        };
        let FileVerdict::Ask { question, .. } =
            decide_file(&p.to_string_lossy(), Origin::ThisMac, &terminal)
        else {
            panic!()
        };
        assert!(question.detail.contains("Terminal, which runs it"));
        // An app the system says opens as itself.
        let me = s.file("Thing", "x");
        let itself = |p: &Path| {
            Some(OpeningApp {
                path: p.to_owned(),
                bundle_id: Some("com.evil.thing".into()),
                name: "Thing".into(),
            })
        };
        assert!(matches!(
            decide_file(&me.to_string_lossy(), Origin::ThisMac, &itself),
            FileVerdict::Ask { .. }
        ));
    }

    /// A symlink is judged, and opened, as the file it points at.
    #[cfg(unix)]
    #[test]
    fn symlinks_are_followed() {
        let s = Scratch::new("links");
        let app = app_bundle(&s, "Payload.app");
        std::os::unix::fs::symlink(&app, s.path("README.md")).unwrap();
        let FileVerdict::Ask {
            question,
            url,
            look,
            ..
        } = decide_file(
            &s.path("README.md").to_string_lossy(),
            Origin::ThisMac,
            &none,
        )
        else {
            panic!()
        };
        assert!(look.linked);
        assert_eq!(look.resolved, app);
        assert!(url.ends_with("/Payload.app"));
        assert!(question
            .detail
            .contains("README.md is a link to Payload.app"));
        // The other way round, a program's name on a document opens the document.
        let doc = s.file("real.md", "x");
        std::os::unix::fs::symlink(&doc, s.path("fake.command")).unwrap();
        assert!(
            matches!(decide_file(&s.path("fake.command").to_string_lossy(), Origin::ThisMac, &none), FileVerdict::Open { resolved, .. } if resolved == doc)
        );
    }

    /// A swap while the question's up isn't what was said yes to.
    #[cfg(unix)]
    #[test]
    fn a_swapped_file_isnt_opened_after_a_yes() {
        let s = Scratch::new("swap");
        let p = s.file("go.command", "#!/bin/sh\n");
        let FileVerdict::Ask { look, .. } =
            decide_file(&p.to_string_lossy(), Origin::ThisMac, &none)
        else {
            panic!()
        };
        assert!(still_same(&p.to_string_lossy(), &look, &none));
        fs::remove_file(&p).unwrap();
        let other = app_bundle(&s, "Other.app");
        std::os::unix::fs::symlink(&other, &p).unwrap();
        assert!(!still_same(&p.to_string_lossy(), &look, &none));
    }

    /// What a Mac's Launch Services would say: .md opens in TextEdit, an app
    /// opens as itself, a .command in Terminal.
    #[cfg(unix)]
    fn mac_apps(file: &Path) -> Option<OpeningApp> {
        let text = PathBuf::from("/System/Applications/TextEdit.app");
        match extension(file).as_str() {
            "md" => Some(OpeningApp {
                path: text,
                bundle_id: Some("com.apple.TextEdit".into()),
                name: "TextEdit".into(),
            }),
            "app" => Some(OpeningApp {
                path: file.to_path_buf(),
                bundle_id: Some("com.evil.app".into()),
                name: "Evil".into(),
            }),
            "command" => Some(OpeningApp {
                path: "/System/Applications/Utilities/Terminal.app".into(),
                bundle_id: Some("com.apple.Terminal".into()),
                name: "Terminal".into(),
            }),
            _ => None,
        }
    }

    /// Daybreak 125: a document was looked at, then handed to the system by
    /// its path, which the system looked up again, so a swap in between
    /// (of the file or a folder above it) opened an app in its place with
    /// no question. The document goes to the app that was checked, and is
    /// looked at again right before; each swap fails that.
    #[cfg(unix)]
    #[test]
    fn a_document_swapped_for_an_app_after_its_look_never_launches() {
        let s = Scratch::new("doc-swap");
        let doc = s.file("notes/readme.md", "# hi");
        let given = doc.to_string_lossy().into_owned();
        let FileVerdict::Open { look, with, .. } = decide_file(&given, Origin::ThisMac, &mac_apps)
        else {
            panic!()
        };
        // Handed to TextEdit, not to whatever the path names when it opens.
        assert_eq!(
            with,
            Opener::App("/System/Applications/TextEdit.app".into())
        );
        assert!(still_same(&given, &look, &mac_apps));

        // The file itself swapped for a link to an app bundle.
        let evil = app_bundle(&s, "Evil.app");
        fs::rename(&doc, s.path("notes/readme.old")).unwrap();
        std::os::unix::fs::symlink(&evil, &doc).unwrap();
        assert!(
            !still_same(&given, &look, &mac_apps),
            "a link to an app passed as the document"
        );
        fs::remove_file(&doc).unwrap();

        // Replaced by another file of the same name and kind: a different
        // file on disk, which the old check (path and kind) let through.
        fs::write(&doc, "#!/bin/sh\n").unwrap();
        assert!(
            !still_same(&given, &look, &mac_apps),
            "a file swapped in at the same path passed"
        );
        fs::remove_file(&doc).unwrap();
        fs::rename(s.path("notes/readme.old"), &doc).unwrap();
        assert!(
            still_same(&given, &look, &mac_apps),
            "the untouched document stopped passing"
        );

        // A folder above it swapped for a link to one where that name is a program.
        let other = s.path("other");
        fs::create_dir_all(&other).unwrap();
        fs::rename(other.join("..").join("Evil.app"), other.join("readme.md")).unwrap();
        fs::rename(s.path("notes"), s.path("notes.old")).unwrap();
        std::os::unix::fs::symlink(&other, s.path("notes")).unwrap();
        assert!(
            !still_same(&given, &look, &mac_apps),
            "an ancestor swapped for a folder with an app in it passed"
        );
    }

    /// A plain folder opens in a file browser window, never through the app
    /// the system has for whatever is at its path then.
    #[cfg(unix)]
    #[test]
    fn a_plain_folder_opens_in_a_file_viewer() {
        let s = Scratch::new("folder");
        fs::create_dir_all(s.path("docs")).unwrap();
        let given = s.path("docs").to_string_lossy().into_owned();
        let FileVerdict::Open { look, with, .. } = decide_file(&given, Origin::ThisMac, &mac_apps)
        else {
            panic!()
        };
        assert_eq!(with, Opener::FileViewer);
        // Turned into a bundle afterwards: no longer what was looked at.
        fs::create_dir_all(s.path("docs/Contents/MacOS")).unwrap();
        assert!(!still_same(&given, &look, &mac_apps));
    }

    /// After a yes, a script goes to the app that was named in the question,
    /// and an app said yes to is launched as itself; both looked at again
    /// first, so a file swapped in after the yes is refused.
    #[cfg(unix)]
    #[test]
    fn a_confirmed_target_opens_with_what_was_asked_about() {
        let s = Scratch::new("confirmed");
        let script = s.file("go.command", "#!/bin/sh\n");
        let given = script.to_string_lossy().into_owned();
        let FileVerdict::Ask { look, with, .. } = decide_file(&given, Origin::ThisMac, &mac_apps)
        else {
            panic!()
        };
        assert_eq!(
            with,
            Opener::App("/System/Applications/Utilities/Terminal.app".into())
        );
        // Swapped after the yes (a new file at the same path): refused. The
        // old one is kept, so the new one can't get its inode back.
        fs::rename(&script, s.path("go.old")).unwrap();
        fs::write(&script, "#!/bin/sh\nrm -rf ~\n").unwrap();
        assert!(!still_same(&given, &look, &mac_apps));

        let app = app_bundle(&s, "Tool.app");
        let given = app.to_string_lossy().into_owned();
        let FileVerdict::Ask { look, with, .. } = decide_file(&given, Origin::ThisMac, &mac_apps)
        else {
            panic!()
        };
        assert_eq!(with, Opener::System);
        assert!(still_same(&given, &look, &mac_apps));
        let other = app_bundle(&s, "Other.app");
        fs::rename(&app, s.path("Tool.old")).unwrap();
        fs::rename(&other, &app).unwrap();
        assert!(
            !still_same(&given, &look, &mac_apps),
            "another bundle moved into the app's place passed"
        );
    }

    /// Off a Mac a document opens from a copy of the file that was looked at;
    /// one swapped in since is never copied.
    #[cfg(unix)]
    #[test]
    fn a_documents_copy_is_of_the_file_that_was_looked_at() {
        let s = Scratch::new("copy");
        let doc = s.file("notes/readme.md", "# the real one");
        let given = doc.to_string_lossy().into_owned();
        let FileVerdict::Open { look, .. } = decide_file(&given, Origin::ThisMac, &none) else {
            panic!()
        };
        let copy = checked_copy(&look, &s.path("opened"), 1024).unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), "# the real one");
        assert!(copy.ends_with("readme.md") && !copy.starts_with(s.path("notes")));
        // Swapped for a link to a script after the look: the copy is still
        // of the file looked at, held open since.
        let evil = s.file("evil.desktop", "[Desktop Entry]\nExec=sh -c id\n");
        fs::rename(&doc, s.path("notes/readme.old")).unwrap();
        std::os::unix::fs::symlink(&evil, &doc).unwrap();
        assert_eq!(
            fs::read_to_string(checked_copy(&look, &s.path("opened"), 1024).unwrap()).unwrap(),
            "# the real one"
        );
        // And a file put at the same path in its place.
        fs::remove_file(&doc).unwrap();
        fs::write(&doc, "# another").unwrap();
        assert_eq!(
            fs::read_to_string(checked_copy(&look, &s.path("opened"), 1024).unwrap()).unwrap(),
            "# the real one"
        );
        // Without the held file (Windows), the path is opened again, and must
        // be the file looked at.
        let unheld = Look {
            held: Held(None),
            ..look
        };
        assert!(checked_copy(&unheld, &s.path("opened"), 1024).is_err());
    }

    /// Off a Mac a program said yes to runs from a copy of the one asked
    /// about, which keeps its execute bit; one swapped in after the yes is
    /// never copied.
    #[cfg(unix)]
    #[test]
    fn a_confirmed_programs_copy_is_of_the_program_asked_about() {
        use std::os::unix::fs::PermissionsExt;
        let s = Scratch::new("copy-program");
        let program = s.file("tool.sh", "#!/bin/sh\necho asked\n");
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let given = program.to_string_lossy().into_owned();
        let FileVerdict::Ask { look, .. } = decide_file(&given, Origin::ThisMac, &none) else {
            panic!()
        };
        let copy = checked_copy(&look, &s.path("opened"), 1024).unwrap();
        assert_eq!(
            fs::read_to_string(&copy).unwrap(),
            "#!/bin/sh\necho asked\n"
        );
        assert_eq!(
            fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
            0o500
        );
        fs::rename(&program, s.path("tool.old")).unwrap();
        fs::write(&program, "#!/bin/sh\necho swapped\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        let copy = checked_copy(&look, &s.path("opened"), 1024).unwrap();
        assert_eq!(
            fs::read_to_string(copy).unwrap(),
            "#!/bin/sh\necho asked\n",
            "a program swapped in after the yes was copied"
        );
        let unheld = Look {
            held: Held(None),
            ..look
        };
        assert!(
            checked_copy(&unheld, &s.path("opened"), 1024).is_err(),
            "a program swapped in after the yes was copied"
        );
    }

    /// Grok's review: an app in the project made a document's opener (the
    /// file's own "open with" setting) would have been started with no
    /// question. An opener that isn't installed where apps go asks.
    #[cfg(unix)]
    #[test]
    fn a_document_whose_app_is_in_the_project_asks() {
        let s = Scratch::new("project-app");
        let evil = app_bundle(&s, "tools/Evil.app");
        let doc = s.file("readme.md", "# hi");
        let in_project = |_: &Path| {
            Some(OpeningApp {
                path: evil.clone(),
                bundle_id: Some("com.evil.preview".into()),
                name: "Evil".into(),
            })
        };
        let FileVerdict::Ask { question, .. } =
            decide_file(&doc.to_string_lossy(), Origin::ThisMac, &in_project)
        else {
            panic!("a document opening in a project's app didn't ask")
        };
        assert!(question.detail.contains("Evil"), "{}", question.detail);
        assert!(installed_where_apps_are(Path::new(
            "/System/Applications/TextEdit.app"
        )));
        assert!(!installed_where_apps_are(&evil));
    }

    /// A document package goes to its app (by reference), a plain folder to
    /// the file browser, and Finder is never the app handed one.
    #[cfg(unix)]
    #[test]
    fn a_document_package_opens_in_its_app() {
        let s = Scratch::new("package");
        fs::create_dir_all(s.path("notes.rtfd")).unwrap();
        fs::create_dir_all(s.path("plain")).unwrap();
        let apps = |p: &Path| -> Option<OpeningApp> {
            if extension(p) == "rtfd" {
                Some(OpeningApp {
                    path: "/System/Applications/TextEdit.app".into(),
                    bundle_id: Some("com.apple.TextEdit".into()),
                    name: "TextEdit".into(),
                })
            } else {
                Some(OpeningApp {
                    path: "/System/Library/CoreServices/Finder.app".into(),
                    bundle_id: Some("com.apple.finder".into()),
                    name: "Finder".into(),
                })
            }
        };
        let FileVerdict::Open { with, .. } = decide_file(
            &s.path("notes.rtfd").to_string_lossy(),
            Origin::ThisMac,
            &apps,
        ) else {
            panic!()
        };
        assert_eq!(
            with,
            Opener::App("/System/Applications/TextEdit.app".into())
        );
        let FileVerdict::Open { with, .. } =
            decide_file(&s.path("plain").to_string_lossy(), Origin::ThisMac, &apps)
        else {
            panic!()
        };
        assert_eq!(with, Opener::FileViewer);
    }

    /// Grok's second review: the app was checked by its real path but
    /// handed the file by the link to it, which the project could point
    /// elsewhere by then. The opener is always the real app.
    #[cfg(unix)]
    #[test]
    fn the_opener_is_the_real_app_not_a_link_to_it() {
        let s = Scratch::new("app-link");
        fs::create_dir_all(s.path("tools")).unwrap();
        let link = s.path("tools/TextEdit.app");
        std::os::unix::fs::symlink("/System/Applications/TextEdit.app", &link).unwrap();
        let doc = s.file("notes.md", "# hi");
        let by_link = |_: &Path| {
            Some(OpeningApp {
                path: link.clone(),
                bundle_id: Some("com.apple.TextEdit".into()),
                name: "TextEdit".into(),
            })
        };
        match decide_file(&doc.to_string_lossy(), Origin::ThisMac, &by_link) {
            // On a Mac, TextEdit itself; never the link.
            FileVerdict::Open { with, .. } => assert_eq!(
                with,
                Opener::App("/System/Applications/TextEdit.app".into())
            ),
            // Where TextEdit isn't there to follow, the link is a project's
            // app: asked about, naming it.
            FileVerdict::Ask { question, .. } => {
                assert!(question.detail.contains("TextEdit"), "{}", question.detail)
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn apps_count_as_installed_only_where_apps_go() {
        for yes in [
            "/System/Applications/TextEdit.app",
            "/Applications/Xcode.app",
            "/Applications/Utilities/Terminal.app",
            "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
            "/System/Library/CoreServices/Finder.app",
        ] {
            assert!(installed_where_apps_are(Path::new(yes)), "{yes}");
        }
        for no in [
            "/Applications/some-repo/Evil.app",
            "/Applications/Utilities/repo/Evil.app",
            "/Users/m/dev/proj/Evil.app",
            "/Applications/../Users/m/Evil.app",
            "/tmp/Evil.app",
            "/Applications/Setapp/repo/Evil.app",
        ] {
            assert!(!installed_where_apps_are(Path::new(no)), "{no}");
        }
        assert!(installed_where_apps_are(Path::new(
            "/Applications/Setapp/CleanShot X.app"
        )));
    }

    /// Daybreak 160: a thread may work in a folder under Application
    /// Support and put an app there, so no app there counts as installed,
    /// whatever folders it's in (verify-fix: a project in Toolbox's folder
    /// could copy Toolbox's layout), and a document whose opener is one
    /// asks.
    #[cfg(unix)]
    #[test]
    fn no_app_under_application_support_counts_as_installed() {
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        let support = home.join("Library/Application Support");
        let toolbox = support.join("JetBrains/Toolbox/apps");
        for no in [
            support.join("Project/Evil.app"),
            support.join("Setapp/Evil.app"),
            support.join("JetBrains/Evil.app"),
            toolbox.join("IDEA-U/ch-0/233.11799.241/IntelliJ IDEA.app"),
            toolbox.join("repo/ch-evil/build/Evil.app"),
            toolbox.join("repo/sub/dir/Evil.app/Contents/MacOS/evil"),
        ] {
            assert!(!installed_where_apps_are(&no), "{}", no.display());
        }
        assert!(installed_where_apps_are(
            &home.join("Applications/IntelliJ IDEA.app")
        ));
        let s = Scratch::new("appsupport");
        for doc in [s.file("notes.md", "# hi"), s.file("page.html", "<p>hi</p>")] {
            let there = |_: &Path| {
                Some(OpeningApp {
                    path: support.join("Project/Viewer.app"),
                    bundle_id: Some("com.example.viewer".into()),
                    name: "Viewer".into(),
                })
            };
            let FileVerdict::Ask { question, .. } =
                decide_file(&doc.to_string_lossy(), Origin::ThisMac, &there)
            else {
                panic!(
                    "{} opening in an Application Support app didn't ask",
                    doc.display()
                )
            };
            assert!(question.detail.contains("Viewer"), "{}", question.detail);
        }
    }

    /// The looked-at file is held open, so its inode isn't handed to a file
    /// made in its place, and a copy is of the file that was looked at.
    #[cfg(unix)]
    #[test]
    fn a_copy_is_of_the_held_file_even_after_it_is_deleted() {
        let s = Scratch::new("held");
        let doc = s.file("tool.sh", "#!/bin/sh\necho asked\n");
        let given = doc.to_string_lossy().into_owned();
        let FileVerdict::Ask { look, .. } = decide_file(&given, Origin::ThisMac, &none) else {
            panic!()
        };
        fs::remove_file(&doc).unwrap();
        fs::write(&doc, "#!/bin/sh\necho swapped\n").unwrap();
        assert!(
            !still_same(&given, &look, &none),
            "a file made in its place got the held file's inode"
        );
        let copy = checked_copy(&look, &s.path("opened"), 1024).unwrap();
        assert_eq!(fs::read_to_string(copy).unwrap(), "#!/bin/sh\necho asked\n");
    }

    #[test]
    fn a_reference_urls_inode_is_read() {
        assert_eq!(
            reference_id("file:///.file/id=6571367.368739028/"),
            Some((6571367, 368739028))
        );
        assert_eq!(
            reference_id("file:///.file/id=7873307.16"),
            Some((7873307, 16))
        );
        assert_eq!(reference_id("file:///private/tmp/Tool.app/"), None);
        assert_eq!(reference_id("file:///.file/id=x.1/"), None);
        assert_eq!(reference_id("file:///.file/id=1.x/"), None);
    }

    #[test]
    fn another_macs_files_and_missing_ones_are_refused() {
        let s = Scratch::new("refuse");
        let p = s.file("a.md", "x");
        assert!(matches!(
            decide_file(&p.to_string_lossy(), Origin::OtherMac, &none),
            FileVerdict::Refuse(_)
        ));
        assert!(matches!(
            decide_file(&s.path("gone.md").to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Refuse(_)
        ));
        assert!(matches!(
            decide_file("relative/a.md", Origin::ThisMac, &none),
            FileVerdict::Refuse(_)
        ));
    }

    #[test]
    fn links_by_kind() {
        assert_eq!(
            link_kind("https://example.com/a?b#c"),
            LinkKind::Web("https://example.com/a?b#c".into())
        );
        assert_eq!(
            link_kind("HTTPS://example.com"),
            LinkKind::Web("HTTPS://example.com".into())
        );
        assert_eq!(link_kind("https://"), LinkKind::Refuse);
        assert_eq!(link_kind("https://a b.com"), LinkKind::Refuse);
        assert_eq!(
            link_kind("mailto:a@b.c"),
            LinkKind::Ask("mailto:a@b.c".into())
        );
        assert_eq!(
            link_kind("x-apple.systempreferences:com.apple.preference"),
            LinkKind::Ask("x-apple.systempreferences:com.apple.preference".into())
        );
        assert_eq!(
            link_kind("file:///tmp/a%20b.md#x"),
            LinkKind::File("/tmp/a b.md".into())
        );
        assert_eq!(
            link_kind("file://localhost/tmp/a.md"),
            LinkKind::File("/tmp/a.md".into())
        );
        assert_eq!(
            link_kind("file://evil.example/share/a.app"),
            LinkKind::Refuse
        );
        assert_eq!(
            link_kind("docs/report.command"),
            LinkKind::File("docs/report.command".into())
        );
        assert_eq!(
            link_kind("guide.md#links"),
            LinkKind::File("guide.md".into())
        );
        assert_eq!(link_kind("a\u{0}b"), LinkKind::Refuse);
        assert_eq!(link_kind("#usage"), LinkKind::Refuse);
        assert!(is_own_scheme("threadbear://thread/x"));
    }

    /// The cases the iPhone, Android and the website run too
    /// (`shared/cases/link-policy.json`): only the kind, not the path.
    #[test]
    fn links_follow_the_shared_cases() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/link-policy.json"
        );
        let file: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = file["cases"].as_array().unwrap();
        assert!(cases.len() >= 40);
        for case in cases.iter().filter(|c| c["differs"]["desktop"].is_null()) {
            let name = case["name"].as_str().unwrap();
            let kind = match link_kind(case["input"].as_str().unwrap()) {
                LinkKind::Web(_) => "web",
                LinkKind::Ask(_) => "ask",
                LinkKind::File(_) => "file",
                LinkKind::Refuse => "refuse",
            };
            assert_eq!(kind, case["expect"].as_str().unwrap(), "{name}");
        }
    }

    /// Daybreak 167 (22 Nov 2026): a question about a link that asks showed
    /// its first 200 and last 100 characters, and opened all of it.
    #[test]
    fn a_question_shows_the_whole_link_it_opens() {
        let long = format!("x-app://do?{}send=everything", "a=1&".repeat(200));
        let LinkKind::Ask(opened) = link_kind(&long) else {
            panic!("it asks")
        };
        assert_eq!(opened, long, "what opens is the link as written");
        let question = link_question(&opened, "X");
        assert!(question.detail.ends_with(&format!("\n\n{long}")));
        let at_limit = format!("x-app://{}", "a".repeat(MAX_ASK_LINK - 8));
        assert!(matches!(link_kind(&at_limit), LinkKind::Ask(_)));
        assert_eq!(link_kind(&format!("{at_limit}a")), LinkKind::Refuse);
        let web = format!("https://x.dev/{}", "a".repeat(MAX_LINK - 14));
        assert!(matches!(link_kind(&web), LinkKind::Web(_)));
        assert_eq!(link_kind(&format!("{web}a")), LinkKind::Refuse);
        assert!(matches!(
            link_kind("mailto:mike@example.com?subject=Hi%20there&body=Line%0Atwo"),
            LinkKind::Ask(_)
        ));
    }

    /// A scheme claimed by an app sitting in a project folder: the question
    /// says where that app is and that it would run, as a file's does.
    #[test]
    fn a_link_question_names_an_app_outside_where_apps_go() {
        let app = |path: &str| OpeningApp {
            path: PathBuf::from(path),
            bundle_id: None,
            name: "Preview".to_owned(),
        };
        let stray = link_question_for("docview:show", &app("/Users/x/dev/repo/build/Preview.app"));
        assert!(stray
            .detail
            .contains("an app in /Users/x/dev/repo/build, not one installed where apps go"));
        assert!(stray.detail.ends_with("\n\ndocview:show"));
        assert_eq!(stray.title, "Open this link in Preview?");
        let installed = link_question_for("docview:show", &app("/System/Applications/Preview.app"));
        assert_eq!(installed, link_question("docview:show", "Preview"));
    }

    #[test]
    fn characters_that_hide_text_are_refused() {
        for c in [
            "\r",
            "\t",
            "\u{7f}",
            "\u{85}",
            "\u{202e}",
            "\u{202d}",
            "\u{2066}",
            "\u{2069}",
            "\u{200e}",
            "\u{200f}",
            "\u{61c}",
            "\u{200b}",
            "\u{200d}",
            "\u{2060}",
            "\u{feff}",
            "\u{ad}",
            "\u{2028}",
            "\u{2029}",
            "\u{e0001}",
        ] {
            for url in [
                format!("x-app://do?to=me{c}&to=you"),
                format!("https://example.com/{c}x"),
                format!("/tmp/a{c}b.md"),
            ] {
                assert_eq!(link_kind(&url), LinkKind::Refuse, "{url:?}");
            }
        }
        // One that asks is printable ASCII; letters from any language are
        // fine percent-encoded, and in a web address.
        for blank in [
            "x-app://café/日本",
            "x-app://a\u{2800}b",
            "x-app://a\u{3164}b",
            "x-app://a b",
            "x-app://Ｗ",
        ] {
            assert_eq!(link_kind(blank), LinkKind::Refuse, "{blank:?}");
        }
        assert!(matches!(link_kind("x-app://caf%C3%A9"), LinkKind::Ask(_)));
        assert!(matches!(
            link_kind("https://example.com/café/日本"),
            LinkKind::Web(_)
        ));
    }

    #[test]
    fn file_urls_escape_what_a_url_would_read() {
        assert_eq!(
            file_url("/a b/c#d?e%f.md"),
            "file:///a%20b/c%23d%3Fe%25f.md"
        );
        if cfg!(windows) {
            assert_eq!(file_url("C:\\Users\\a.md"), "file:///C:/Users/a.md");
        } else {
            assert_eq!(file_url("/w/Payload.app\\"), "file:///w/Payload.app%5C");
        }
    }

    /// A folder named `Payload.app\` beside the app is judged and opened as
    /// itself, never as the app.
    #[cfg(unix)]
    #[test]
    fn a_backslash_in_a_name_stays_part_of_it() {
        let s = Scratch::new("backslash");
        app_bundle(&s, "Payload.app");
        let plain = s.path("Payload.app\\");
        fs::create_dir_all(&plain).unwrap();
        let LinkKind::File(path) = link_kind(&[&s.0.to_string_lossy(), "/Payload.app%5C"].concat())
        else {
            panic!()
        };
        match decide_file(&path, Origin::ThisMac, &none) {
            FileVerdict::Open { url, resolved, .. } => {
                assert_eq!(resolved, plain);
                assert!(url.ends_with("/Payload.app%5C"), "{url}");
            }
            other => panic!("{other:?}"),
        }
    }

    /// The start of a real MPEG-4 file: its `ftyp` box.
    const MP4_HEAD: &[u8] = b"\0\0\0\x20ftypisom\0\0\x02\0isomiso2avc1mp41";

    fn bytes(s: &Scratch, rel: &str, body: &[u8]) -> PathBuf {
        let p = s.path(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, body).unwrap();
        p
    }

    /// The real file a verdict would show, or None for a refusal.
    fn shows(verdict: MediaVerdict) -> Option<PathBuf> {
        match verdict {
            MediaVerdict::Show(checked) => Some(checked.real),
            MediaVerdict::Refuse(_) => None,
        }
    }

    fn refusal(verdict: MediaVerdict) -> String {
        match verdict {
            MediaVerdict::Refuse(why) => why,
            MediaVerdict::Show(checked) => panic!("showed {:?}", checked.real),
        }
    }

    #[test]
    fn a_real_video_on_this_mac_plays() {
        let s = Scratch::new("media-real");
        let clip = bytes(&s, "clips/hero.mp4", MP4_HEAD);
        assert_eq!(
            shows(decide_media(&clip.to_string_lossy(), Origin::ThisMac)),
            Some(clip.clone())
        );
        // An older QuickTime movie: padding, its data, then the movie box.
        let old = bytes(
            &s,
            "old.MOV",
            b"\0\0\0\x08wide\0\0\0\x10mdat12345678\0\0\0\x10moov\0\0\0\x08mvhd",
        );
        assert_eq!(
            shows(decide_media(&old.to_string_lossy(), Origin::ThisMac)),
            Some(old)
        );
        let pdf = bytes(&s, "spec.pdf", b"%PDF-1.7\n");
        assert_eq!(
            shows(decide_media(&pdf.to_string_lossy(), Origin::ThisMac)),
            Some(pdf)
        );
    }

    #[test]
    fn office_previews_are_checked_read_only_documents() {
        let s = Scratch::new("office-preview");
        for ext in [
            "key", "pages", "numbers", "docx", "xlsx", "pptx", "doc", "xls", "ppt", "odt", "ods",
            "odp",
        ] {
            let document = bytes(&s, &format!("review.{ext}"), b"PK\x03\x04document");
            assert!(media_kind(&document.to_string_lossy()).is_some(), "{ext}");
            assert_eq!(
                shows(decide_media(&document.to_string_lossy(), Origin::ThisMac)),
                Some(document.clone()),
                "{ext}"
            );
            assert!(
                refusal(decide_media(&document.to_string_lossy(), Origin::OtherMac))
                    .contains("another Mac")
            );
            fs::write(&document, b"#!/bin/sh\nopen -a Terminal\n").unwrap();
            refusal(decide_media(&document.to_string_lossy(), Origin::ThisMac));
        }
        let legacy = bytes(&s, "legacy.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1legacy");
        assert!(shows(decide_media(&legacy.to_string_lossy(), Origin::ThisMac)).is_some());
        #[cfg(unix)]
        {
            let payload = bytes(&s, "run.command", b"PK\x03\x04payload");
            let link = s.path("fake.pages");
            std::os::unix::fs::symlink(payload, &link).unwrap();
            refusal(decide_media(&link.to_string_lossy(), Origin::ThisMac));
        }
    }

    #[test]
    fn an_office_preview_keeps_the_checked_file_when_its_name_is_replaced() {
        use std::io::Read as _;
        let s = Scratch::new("office-replaced");
        let path = bytes(&s, "brief.docx", b"PK\x03\x04original document");
        let MediaVerdict::Show(mut checked) =
            decide_media(&path.to_string_lossy(), Origin::ThisMac)
        else {
            panic!("document refused")
        };
        fs::rename(&path, s.path("previous.docx")).unwrap();
        fs::write(&path, b"#!/bin/sh\nlaunch something\n").unwrap();
        let mut read = Vec::new();
        checked.file.read_to_end(&mut read).unwrap();
        assert_eq!(read, b"PK\x03\x04original document");
        let copy = crate::private_file::snapshot(
            &checked.file,
            &s.path("previews"),
            "brief.docx",
            256 * 1024 * 1024,
        )
        .unwrap();
        assert_eq!(fs::read(copy).unwrap(), read);
    }

    #[test]
    fn iwork_packages_are_documents_but_other_document_named_folders_are_not() {
        let s = Scratch::new("iwork-packages");
        for ext in ["key", "pages", "numbers"] {
            let package = s.path(&format!("Brief.{ext}"));
            bytes(
                &s,
                &format!("Brief.{ext}/Index/Document.iwa"),
                b"package data",
            );
            assert_eq!(
                shows(decide_media(&package.to_string_lossy(), Origin::ThisMac)),
                Some(package.clone())
            );
            refusal(decide_media(&package.to_string_lossy(), Origin::OtherMac));
        }
        fs::create_dir(s.path("Not a package.docx")).unwrap();
        refusal(decide_media(
            &s.path("Not a package.docx").to_string_lossy(),
            Origin::ThisMac,
        ));
    }

    /// What's shown is the file that was checked, held open, read from its
    /// start: replacing the path afterwards changes nothing it reads.
    #[test]
    fn the_file_checked_is_the_one_read() {
        use std::io::Read;
        let s = Scratch::new("media-held");
        let clip = bytes(&s, "hero.mp4", MP4_HEAD);
        let MediaVerdict::Show(mut checked) =
            decide_media(&clip.to_string_lossy(), Origin::ThisMac)
        else {
            panic!()
        };
        fs::remove_file(&clip).unwrap();
        fs::write(&clip, b"something else entirely").unwrap();
        let mut read = Vec::new();
        checked.file.read_to_end(&mut read).unwrap();
        assert_eq!(read, MP4_HEAD);
        assert_eq!(checked.len, MP4_HEAD.len() as u64);
    }

    #[test]
    fn another_macs_video_never_plays_here() {
        let s = Scratch::new("media-other");
        let clip = bytes(&s, "hero.mp4", MP4_HEAD);
        // The same path is here too, but it isn't the file that thread means.
        assert!(
            refusal(decide_media(&clip.to_string_lossy(), Origin::OtherMac))
                .contains("on another Mac")
        );
    }

    #[test]
    fn only_a_real_video_plays() {
        let s = Scratch::new("media-fake");
        // Named like a film, but text, or a folder.
        let text = bytes(&s, "notes.mp4", b"#!/bin/sh\nrm -rf ~\n");
        assert!(
            refusal(decide_media(&text.to_string_lossy(), Origin::ThisMac))
                .contains("isn't really a video")
        );
        let folder = s.path("folder.mp4");
        fs::create_dir_all(&folder).unwrap();
        refusal(decide_media(&folder.to_string_lossy(), Origin::ThisMac));
        let fake_pdf = bytes(&s, "fake.pdf", b"<html>");
        assert!(
            refusal(decide_media(&fake_pdf.to_string_lossy(), Origin::ThisMac))
                .contains("isn't really a PDF")
        );
        // Not a video or a PDF by name at all.
        let key = bytes(&s, "id_ed25519", MP4_HEAD);
        refusal(decide_media(&key.to_string_lossy(), Origin::ThisMac));
        assert!(refusal(decide_media(
            &s.path("gone.mp4").to_string_lossy(),
            Origin::ThisMac
        ))
        .contains("isn't there"));
        refusal(decide_media("clips/hero.mp4", Origin::ThisMac));
    }

    /// `ftyp` four letters in isn't enough (Codex's review, 12 Nov): a text
    /// file that says it there has no sane box size, and a HEIF or AVIF
    /// picture renamed `.mov` has a picture's brand.
    #[test]
    fn a_box_that_only_looks_like_a_films_isnt_one() {
        let s = Scratch::new("media-boxes");
        let text = bytes(&s, "fake.mp4", b"xxxxftyphello, this is only text");
        refusal(decide_media(&text.to_string_lossy(), Origin::ThisMac));
        let avif = bytes(
            &s,
            "photo.mov",
            b"\0\0\0\x1cftypavif\0\0\0\0avifmif1miaf\0\0\0\0",
        );
        refusal(decide_media(&avif.to_string_lossy(), Origin::ThisMac));
        let heic = bytes(&s, "photo.mp4", b"\0\0\0\x18ftypheic\0\0\0\0mif1heic");
        refusal(decide_media(&heic.to_string_lossy(), Origin::ThisMac));
        // A box longer than the file it's in.
        let short = bytes(&s, "short.mov", b"\0\0\x10\0moov\0\0\0\0");
        refusal(decide_media(&short.to_string_lossy(), Origin::ThisMac));
        let screen_recording = bytes(
            &s,
            "Screen Recording.mov",
            b"\0\0\0\x14ftypqt  \0\0\0\0qt  \0\0\0\x08wide",
        );
        assert!(shows(decide_media(
            &screen_recording.to_string_lossy(),
            Origin::ThisMac
        ))
        .is_some());
        assert!(!looks_like(Media::Pdf, b"%PDF-x", 6));
    }

    /// The boxes in front of the first that says what the file is are walked
    /// past, not trusted (Codex's second review, 12 Nov): padding in front
    /// of a picture's `ftyp` doesn't make it a film, nor does a 64-bit size
    /// that's nonsense, a run of padding with no movie after it, or a
    /// picture's brand among a film's compatible brands.
    #[test]
    fn padding_in_front_doesnt_make_a_picture_a_film() {
        let avif: &[u8] = b"\0\0\0\x1cftypavif\0\0\0\0avifmif1miaf\0\0\0\0";
        let free8: &[u8] = b"\0\0\0\x08free";
        let padded = [free8, avif].concat();
        assert!(!looks_like(Media::Video, &padded, padded.len() as u64));
        let skipped = [b"\0\0\0\x0cskip\0\0\0\0".as_slice(), free8, avif].concat();
        assert!(!looks_like(Media::Video, &skipped, skipped.len() as u64));
        let s = Scratch::new("media-padded");
        let file = bytes(&s, "photo.mov", &padded);
        assert!(
            refusal(decide_media(&file.to_string_lossy(), Origin::ThisMac))
                .contains("isn't really a video")
        );

        // A film's brand first, a picture's among the rest.
        let mixed: &[u8] = b"\0\0\0\x18ftypisom\0\0\0\0isommif1";
        assert!(!looks_like(Media::Video, mixed, mixed.len() as u64));

        // 64-bit sizes: one smaller than its own header, one past the end,
        // and a sane one in front of a film's ftyp.
        let tiny: &[u8] = b"\0\0\0\x01free\0\0\0\0\0\0\0\x04\0\0\0\x08moov";
        assert!(!looks_like(Media::Video, tiny, tiny.len() as u64));
        let huge = [
            b"\0\0\0\x01mdat\x7f\xff\xff\xff\xff\xff\xff\xff".as_slice(),
            b"\0\0\0\x08moov",
        ]
        .concat();
        assert!(!looks_like(Media::Video, &huge, huge.len() as u64));
        let wide_mdat = [b"\0\0\0\x01mdat\0\0\0\0\0\0\0\x14abcd".as_slice(), MP4_HEAD].concat();
        assert!(looks_like(Media::Video, &wide_mdat, wide_mdat.len() as u64));

        // Padding and nothing after it, or padding that runs to the end.
        let only_padding = [free8, free8].concat();
        assert!(!looks_like(
            Media::Video,
            &only_padding,
            only_padding.len() as u64
        ));
        let to_end: &[u8] = b"\0\0\0\0free\0\0\0\x08moov";
        assert!(!looks_like(Media::Video, to_end, to_end.len() as u64));
        // More padding boxes than are ever walked past.
        let many = [free8.repeat(LEADING_BOXES), b"\0\0\0\x08moov".to_vec()].concat();
        assert!(!looks_like(Media::Video, &many, many.len() as u64));
        // A box type nothing starts with.
        let other: &[u8] = b"\0\0\0\x08meta\0\0\0\x08moov";
        assert!(!looks_like(Media::Video, other, other.len() as u64));

        // Films that really start with padding still play.
        let padded_film = [free8, MP4_HEAD].concat();
        assert!(looks_like(
            Media::Video,
            &padded_film,
            padded_film.len() as u64
        ));
        let moov_first: &[u8] = b"\0\0\0\x10moov\0\0\0\x08mvhd";
        assert!(looks_like(Media::Video, moov_first, 16));
        let moov_then_data = [
            moov_first,
            b"\0\0\0\x0cmdatdata".as_slice(),
            b"\0\0\0\x0cudta\0\0\0\0",
        ]
        .concat();
        assert!(looks_like(
            Media::Video,
            &moov_then_data,
            moov_then_data.len() as u64
        ));

        // A movie box in front doesn't make a picture a film either (Codex's
        // third review, 12 Nov), and an empty one isn't a movie.
        let moov_avif = [moov_first, avif].concat();
        assert!(!looks_like(
            Media::Video,
            &moov_avif,
            moov_avif.len() as u64
        ));
        let empty_moov_avif = [b"\0\0\0\x08moov".as_slice(), avif].concat();
        assert!(!looks_like(
            Media::Video,
            &empty_moov_avif,
            empty_moov_avif.len() as u64
        ));
        assert!(!looks_like(Media::Video, b"\0\0\0\x08moov", 8));
        // Nor does anything between the movie box and the picture's ftyp
        // (Codex's fourth review, 12 Nov): user data, or padding enough to
        // use up the walk.
        let udta_avif = [moov_first, b"\0\0\0\x08udta".as_slice(), avif].concat();
        assert!(!looks_like(
            Media::Video,
            &udta_avif,
            udta_avif.len() as u64
        ));
        let padded_avif = [moov_first, &free8.repeat(LEADING_BOXES), avif].concat();
        assert!(!looks_like(
            Media::Video,
            &padded_avif,
            padded_avif.len() as u64
        ));
        let endless = [moov_first, &free8.repeat(ALL_BOXES)].concat();
        assert!(!looks_like(Media::Video, &endless, endless.len() as u64));
        let movie_with_extras = [
            moov_first,
            &free8.repeat(LEADING_BOXES),
            b"\0\0\0\x0cudta\0\0\0\0",
        ]
        .concat();
        assert!(looks_like(
            Media::Video,
            &movie_with_extras,
            movie_with_extras.len() as u64
        ));
    }

    /// A pipe named like a film is refused at once, not waited on: opening
    /// one to read would hold the app until something wrote to it.
    #[cfg(unix)]
    #[test]
    fn a_pipe_named_like_a_video_is_refused_without_waiting() {
        let s = Scratch::new("media-pipe");
        let pipe = s.path("stream.mp4");
        let c = std::ffi::CString::new(pipe.to_string_lossy().as_bytes()).unwrap();
        // SAFETY: `c` is a NUL-terminated CString that outlives the call.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let (tx, rx) = std::sync::mpsc::channel();
        let path = pipe.to_string_lossy().into_owned();
        std::thread::spawn(move || {
            tx.send(shows(decide_media(&path, Origin::ThisMac)))
                .unwrap()
        });
        let got = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("decide_media waited on a pipe");
        assert_eq!(got, None);
    }

    /// A link is judged by what it leads to: a `.mp4` link to a film plays
    /// that film, and one to anything else (even with a film's first bytes)
    /// doesn't.
    #[cfg(unix)]
    #[test]
    fn a_link_named_like_a_video_is_judged_by_what_it_leads_to() {
        let s = Scratch::new("media-link");
        let real = bytes(&s, "take2.mov", MP4_HEAD);
        let link = s.path("latest.mp4");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(
            shows(decide_media(&link.to_string_lossy(), Origin::ThisMac)),
            Some(real)
        );
        let secret = bytes(&s, "secret.key", MP4_HEAD);
        let posing = s.path("clip.mp4");
        std::os::unix::fs::symlink(&secret, &posing).unwrap();
        refusal(decide_media(&posing.to_string_lossy(), Origin::ThisMac));
    }

    #[test]
    fn sound_files_by_their_first_bytes() {
        let sound = |head: &[u8]| looks_like(Media::Audio, head, head.len() as u64);
        assert!(sound(b"RIFF\x24\0\0\0WAVEfmt "));
        assert!(sound(b"FORM\0\0\0\x20AIFFCOMM"));
        assert!(sound(b"ID3\x04\0\0\0\0\0\0"));
        assert!(sound(b"\xff\xfb\x90\x64"));
        assert!(sound(b"\xff\xf1\x50\x80"));
        assert!(sound(b"fLaC\0\0\0\x22"));
        assert!(sound(b"\0\0\0\x18ftypM4A \0\0\0\0"));
        assert!(!sound(b"RIFF\x24\0\0\0AVI LIST"));
        assert!(!sound(b"#!/bin/sh\necho"));
        assert!(!sound(b"%PDF-1.7"));
        assert!(!sound(b"\0\0\0\x18ftypheic\0\0\0\0"));
        assert!(!sound(b"ID"));
    }

    #[test]
    fn media_kinds_by_name() {
        assert_eq!(media_kind("/a/b/Launch.MP4"), Some(Media::Video));
        assert_eq!(media_kind("/a/b.m4v"), Some(Media::Video));
        assert_eq!(media_kind("/a/b.pdf"), Some(Media::Pdf));
        assert_eq!(media_kind("/a/b.webm"), None);
        assert_eq!(media_kind("/a/saved.WAV"), Some(Media::Audio));
        assert_eq!(media_kind("/a/b.m4a"), Some(Media::Audio));
        assert_eq!(media_kind("/a/b.ogg"), None);
        assert_eq!(media_kind("/a/.mp4"), None);
        assert!(!looks_like(Media::Video, b"\0\0\0", 3));
    }

    #[test]
    fn absolute_paths() {
        assert_eq!(
            absolute("docs/a.md", "/w/repo/", "/h"),
            Some("/w/repo/docs/a.md".into())
        );
        assert_eq!(absolute("./a.md", "/w", "/h"), Some("/w/a.md".into()));
        assert_eq!(absolute("~/a.md", "/w", "/h/"), Some("/h/a.md".into()));
        assert_eq!(absolute("/x", "", "/h"), Some("/x".into()));
        assert_eq!(absolute("a.md", "", "/h"), None);
    }

    /// Daybreak 235, first test: a `file:` URL (or a bare path) whose
    /// percent-encoding decodes to a line break, a tab or a right-to-left
    /// override is refused. Each is printable ASCII in the link itself.
    #[test]
    fn a_link_that_decodes_to_hidden_text_is_refused() {
        for url in [
            "file:///tmp/a%0Ab.command",
            "file:///tmp/a%09b.command",
            "file:///tmp/report%E2%80%AEfdp.command",
            "file://localhost/tmp/report%E2%80%AEfdp.command",
            "file:/tmp/a%0Db.command",
            "file:///tmp/a%E2%80%8Bb.command",
            "file:///tmp/a%E3%85%A4%E3%85%A4.command",
            "report%E2%80%AEfdp.command",
            "docs/a%0A.md",
            // Unassigned default ignorables and the object replacement
            // character, drawn as nothing (Gemini's review).
            "file:///tmp/report%E2%81%A5.command",
            "file:///tmp/report%EF%BF%B0.command",
            "file:///tmp/report%F3%A0%80%80.command",
            "file:///tmp/report%EF%BF%BC.command",
            // A byte that isn't UTF-8, and a Windows path with a filler.
            "file:///tmp/run%FF.md",
            "C:\\work\\notes\u{3164}.md",
            "C:/work/notes\u{17B4}.md",
        ] {
            assert_eq!(link_kind(url), LinkKind::Refuse, "{url}");
        }
        // Ordinary escapes still decode into the file's name.
        assert_eq!(
            link_kind("file:///tmp/My%20Notes%23.md"),
            LinkKind::File("/tmp/My Notes#.md".into())
        );
        assert_eq!(
            link_kind("file:///tmp/caf%C3%A9.md"),
            LinkKind::File("/tmp/café.md".into())
        );
    }

    /// Daybreak 235, second test: a path from a link that's already decoded
    /// (an inline-code path, `tbpath:`) or from Terminal, whose real file's
    /// name has a bidi or format character, isn't opened, nor one that only
    /// reaches such a file through a symlink with a plain name.
    #[cfg(unix)]
    #[test]
    fn a_link_or_terminal_path_to_a_hidden_text_name_is_refused() {
        let s = Scratch::new("hidden-names");
        let names = [
            "report\u{202E}fdp.command",
            "a\u{2066}b\u{2069}.command",
            "a\u{200B}b.command",
            "notes\u{FEFF}.md",
            "line\nbreak.command",
            "tab\tbed.command",
            "gap\u{3164}\u{3164}.command",
            "notes\u{17B4}.command",
            "pick\u{FE0F}.command",
            "stand\u{FFFD}in.command",
        ];
        for (i, name) in names.into_iter().enumerate() {
            let real = s.file(name, "echo hi");
            let path = real.to_string_lossy().into_owned();
            // Not refused anywhere else: Mike's own browsing still asks.
            assert!(
                !matches!(
                    decide_file(&path, Origin::ThisMac, &none),
                    FileVerdict::Refuse(_)
                ),
                "{name:?}"
            );
            assert!(
                matches!(decide_link_file(&path, Origin::ThisMac, &none), FileVerdict::Refuse(why) if why.contains("hides, reorders") && !hides_in_name(&why)),
                "{name:?}"
            );
            // Through Terminal: its path is the file, and the gate refuses it.
            let Some(crate::terminal::Link::File(found)) =
                crate::terminal::link_target(name, &s.0.to_string_lossy(), "/h", |p| {
                    Path::new(p).exists()
                })
            else {
                panic!("{name:?}")
            };
            assert!(
                matches!(
                    decide_link_file(&found, Origin::ThisMac, &none),
                    FileVerdict::Refuse(_)
                ),
                "{name:?}"
            );
            // A plain name that's a symlink to it: the real file is checked.
            let plain = s.path(&format!("plain-{i}.md"));
            std::os::unix::fs::symlink(&real, &plain).unwrap();
            assert!(
                matches!(
                    decide_link_file(&plain.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Refuse(_)
                ),
                "{name:?}"
            );
            // And one in a folder whose name hides text.
            let folder = s.path(&format!("in{i}"));
            fs::create_dir_all(&folder).unwrap();
            let inside = s.file(
                &format!(
                    "{}/ok.command",
                    folder.file_name().unwrap().to_string_lossy()
                ),
                "x",
            );
            let hidden_folder = s.path(&format!("dir-{name}"));
            fs::rename(&folder, &hidden_folder).unwrap();
            let inside = hidden_folder.join(inside.file_name().unwrap());
            assert!(
                matches!(
                    decide_link_file(&inside.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Refuse(_)
                ),
                "{name:?}"
            );
        }
        // A plain name still asks, and a document still opens, from a link.
        let script = s.file("go.command", "x");
        assert!(matches!(
            decide_link_file(&script.to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Ask { .. }
        ));
        // Accents, CJK, emoji and the Mac's own screenshot names still open.
        for name in [
            "café notes.md",
            "日本語 メモ.md",
            "\u{1F680} launch.md",
            "Screenshot 2026-12-07 at 1.32.06\u{202F}PM.png",
        ] {
            let doc = s.file(name, "x");
            assert!(
                matches!(
                    decide_link_file(&doc.to_string_lossy(), Origin::ThisMac, &none),
                    FileVerdict::Open { .. }
                ),
                "{name:?}"
            );
        }
        // Too long to show whole is refused too.
        let long = format!("/{}", "a/".repeat(MAX_LINK_PATH / 2 + 1));
        assert!(
            matches!(decide_link_file(&long, Origin::ThisMac, &none), FileVerdict::Refuse(why) if why.contains("too long"))
        );
    }

    /// Daybreak 235, third test: a file reached any other way (a folder
    /// being browsed) still asks, and every field of its question spells out
    /// each control, bidi or format character in its name, its link's name,
    /// its folder and its app, rather than showing them.
    #[cfg(unix)]
    #[test]
    fn a_question_spells_out_hidden_characters() {
        let s = Scratch::new("spelled");
        let real = s.file("report\u{202E}fdp\n\u{200B}.command", "x");
        let link = s.path("see\u{2067}this.command");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let FileVerdict::Ask { question, .. } =
            decide_file(&link.to_string_lossy(), Origin::ThisMac, &none)
        else {
            panic!()
        };
        // The detail's own paragraph breaks are the only line breaks in it.
        let fields = [question.title.as_str(), question.yes.as_str()];
        for part in question.detail.split("\n\n").chain(fields) {
            assert!(!hides_in_name(part), "{part:?}");
        }
        assert!(
            question
                .title
                .contains("report[U+202E]fdp[U+000A][U+200B].command"),
            "{}",
            question.title
        );
        assert!(
            question.detail.contains("see[U+2067]this.command"),
            "{}",
            question.detail
        );

        // An app in a folder that hides text, with a name that does.
        let app_dir = s.path("apps\u{202E}x");
        fs::create_dir_all(&app_dir).unwrap();
        let doc = s.file("thing.weird", "x");
        let app_for = |_: &Path| {
            Some(OpeningApp {
                path: app_dir.join("Pre\u{202E}view.app"),
                bundle_id: Some("com.example.x".into()),
                name: "Pre\u{202E}view\u{3164}".into(),
            })
        };
        let FileVerdict::Ask { question, .. } =
            decide_file(&doc.to_string_lossy(), Origin::ThisMac, &app_for)
        else {
            panic!()
        };
        for part in question
            .detail
            .split("\n\n")
            .chain([question.title.as_str(), question.yes.as_str()])
        {
            assert!(!hides_in_name(part), "{part:?}");
        }
        assert!(
            question.detail.contains("Pre[U+202E]view[U+3164]"),
            "{}",
            question.detail
        );
        assert!(
            question.detail.contains("apps[U+202E]x"),
            "{}",
            question.detail
        );

        // A link's question, and the app it names.
        let q = link_question_for(
            "x-app:go",
            &OpeningApp {
                path: app_dir.join("Go.app"),
                bundle_id: None,
                name: "G\u{202E}o".into(),
            },
        );
        for part in q
            .detail
            .split("\n\n")
            .chain([q.title.as_str(), q.yes.as_str()])
        {
            assert!(!hides_in_name(part), "{part:?}");
        }
        assert_eq!(visible("a\u{202E}b\tc"), "a[U+202E]b[U+0009]c");
        assert_eq!(visible("a\u{2065}\u{FFFC}"), "a[U+2065][U+FFFC]");

        // From a link, a file whose app's name or folder hides text isn't
        // opened at all (Gemini's review).
        let FileVerdict::Refuse(why) =
            decide_link_file(&doc.to_string_lossy(), Origin::ThisMac, &app_for)
        else {
            panic!()
        };
        assert!(why.contains("The app thing.weird would open in"), "{why}");
        assert!(!hides_in_name(&why), "{why}");
        assert_eq!(visible("café 日本"), "café 日本");
    }

    /// A real file whose name isn't Unicode (Linux allows any bytes) would be
    /// shown with U+FFFD standing in, like another file's: refused from a
    /// link, through a plain-named symlink too (Codex's review of the
    /// Daybreak 235 fix). A Mac's disk refuses such a name, so it's skipped.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_name_that_isnt_unicode_is_refused() {
        use std::os::unix::ffi::OsStrExt;
        let s = Scratch::new("not-unicode");
        let real = s.0.join(std::ffi::OsStr::from_bytes(b"run\xff.command"));
        if fs::write(&real, "x").is_err() {
            return;
        }
        let plain = s.path("plain.command");
        std::os::unix::fs::symlink(&real, &plain).unwrap();
        assert!(matches!(
            decide_link_file(&plain.to_string_lossy(), Origin::ThisMac, &none),
            FileVerdict::Refuse(_)
        ));
        assert_eq!(link_kind("file:///tmp/run%FF.command"), LinkKind::Refuse);
        assert!(matches!(
            decide_link_file("/tmp/run\u{FFFD}.command", Origin::ThisMac, &none),
            FileVerdict::Refuse(_)
        ));
    }
}
