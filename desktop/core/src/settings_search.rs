//! Live search across the Settings window's sections.
//!
//! Each section knows which tab it lives under and the words people search for
//! (its title, row labels and common synonyms). Dynamic items (experiments,
//! keyboard shortcuts, pools, runners, plugins, reviewers, private folders and
//! paired devices) pass their own strings alongside the static keywords.

/// Every section shown in Settings, in sidebar order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsSection {
    NewThreads,
    Usage,
    Sleep,
    Emails,
    Quitting,
    Updates,
    Appearance,
    Panels,
    MessageBox,
    Notifications,
    QuietInbox,
    Keyboard,
    Instructions,
    CodeReview,
    PullRequests,
    SmallJobs,
    PrivateFolders,
    Pools,
    Plugins,
    Connectors,
    DefaultRunner,
    Runners,
    RunnerVersion,
    DevicesAdd,
    DevicesPaired,
    FullSync,
    Experiments,
    ActivityLog,
    WebRuntime,
}

impl SettingsSection {
    pub const ALL: [Self; 29] = [
        Self::NewThreads,
        Self::Usage,
        Self::Sleep,
        Self::Emails,
        Self::Quitting,
        Self::Updates,
        Self::Appearance,
        Self::Panels,
        Self::MessageBox,
        Self::Notifications,
        Self::QuietInbox,
        Self::Keyboard,
        Self::Instructions,
        Self::CodeReview,
        Self::PullRequests,
        Self::SmallJobs,
        Self::PrivateFolders,
        Self::Pools,
        Self::Plugins,
        Self::Connectors,
        Self::DefaultRunner,
        Self::Runners,
        Self::RunnerVersion,
        Self::DevicesAdd,
        Self::DevicesPaired,
        Self::FullSync,
        Self::Experiments,
        Self::ActivityLog,
        Self::WebRuntime,
    ];

    /// The tab's script/link name (matches `settings_window::Tab::name`).
    pub const fn tab_name(self) -> &'static str {
        match self {
            Self::NewThreads
            | Self::Usage
            | Self::Sleep
            | Self::Emails
            | Self::Quitting
            | Self::Updates => "general",
            Self::Appearance | Self::Panels | Self::MessageBox => "appearance",
            Self::Notifications | Self::QuietInbox => "notifications",
            Self::Keyboard => "keyboard",
            Self::Instructions => "instructions",
            Self::CodeReview | Self::PullRequests => "code-review",
            Self::SmallJobs | Self::PrivateFolders => "models",
            Self::Pools => "pools",
            Self::Plugins => "plugins",
            Self::Connectors => "connectors",
            Self::DefaultRunner | Self::Runners | Self::RunnerVersion => "runners",
            Self::DevicesAdd | Self::DevicesPaired | Self::FullSync => "devices",
            Self::Experiments | Self::ActivityLog | Self::WebRuntime => "advanced",
        }
    }

    pub const fn title(self) -> &'static str {
        match self {
            Self::NewThreads => "New threads",
            Self::Usage => "Usage",
            Self::Sleep => "Sleep",
            Self::Emails => "Emails",
            Self::Quitting => "Quitting",
            Self::Updates => "Updates from Mike",
            Self::Appearance => "Appearance",
            Self::Panels => "Panels",
            Self::MessageBox => "Message box",
            Self::Notifications => "Notifications",
            Self::QuietInbox => "Quiet inbox",
            Self::Keyboard => "Keyboard",
            Self::Instructions => "Instructions",
            Self::CodeReview => "Code review",
            Self::PullRequests => "Pull requests",
            Self::SmallJobs => "Small jobs",
            Self::PrivateFolders => "Private folders",
            Self::Pools => "Pools",
            Self::Plugins => "Plugins",
            Self::Connectors => "Connectors",
            Self::DefaultRunner => "Default runner",
            Self::Runners => "Runners",
            Self::RunnerVersion => "Runner",
            Self::DevicesAdd => "Add a phone or browser",
            Self::DevicesPaired => "Paired",
            Self::FullSync => "Full sync",
            Self::Experiments => "Experiments",
            Self::ActivityLog => "Activity log",
            Self::WebRuntime => "Web runtime",
        }
    }

    /// Lowercase text matched against a search query: tab name, section title,
    /// row labels and everyday words people look for.
    pub const fn keywords(self) -> &'static str {
        match self {
            Self::NewThreads => "general new threads default folder directory cwd start path",
            Self::Usage => {
                "general usage spare week unused quota weekly fable sonnet opus limits model reset"
            }
            Self::Sleep => "general sleep keep mac awake caffeinate power working idle",
            Self::Emails => {
                "general emails mail hold held auto outside content prompt injection safety send post ask first"
            }
            Self::Quitting => "general quitting ask before quitting quit confirm cmd+q close app",
            Self::Updates => "general updates from mike bring them in releases fork upstream",
            Self::Appearance => {
                "appearance theme look same as the mac windows light dark background pure black midnight paper custom hex accent color colour bear spacing roomy compact text size zoom font allo system serif mono"
            }
            Self::Panels => {
                "appearance panels move panels by their background drag open pull requests in the pane pr github dock layout"
            }
            Self::MessageBox => {
                "appearance message box composer send later arrow chevron schedule hide"
            }
            Self::Notifications => {
                "notifications sound ding chime bell droplet volume play finishes alert audio"
            }
            Self::QuietInbox => {
                "notifications quiet inbox archive finished threads auto hide routine"
            }
            Self::Keyboard => "keyboard shortcuts hotkeys keys bindings rebind reset",
            Self::Instructions => {
                "instructions standing prompt global rules system every agent session"
            }
            Self::CodeReview => {
                "code review lab reviewers panel every change big risky changes codex gemini claude grok opencode"
            }
            Self::PullRequests => {
                "code review pull requests pr github auto-fix wand watch comments failing checks ci merge conflict repos repositories owner organisation organization also never allow exclude"
            }
            Self::SmallJobs => {
                "models small jobs run on titles librarian haiku pool provider order"
            }
            Self::PrivateFolders => {
                "models private folders exclude privacy confidential small jobs"
            }
            Self::Pools => "pools accounts logins rotation failover backup claude codex",
            Self::Plugins => "plugins agent plugins mcp skills folders extensions",
            Self::Connectors => {
                "connectors gateway services signed in sign out connect plugbear notion sentry gmail"
            }
            Self::DefaultRunner => "runners default runner new threads start on machine this mac",
            Self::Runners => {
                "runners machines order online offline remote sync cpu memory disk screen logins uptime build cloud fly delete cost"
            }
            Self::RunnerVersion => "runners runner version daemon background update",
            Self::DevicesAdd => {
                "phone browser devices add pair iphone qr code website open signed in"
            }
            Self::DevicesPaired => "phone browser devices paired revoke token safari chrome iphone",
            Self::FullSync => {
                "phone browser devices full sync send tool output to convex diffs cloud"
            }
            Self::Experiments => "advanced experiments beta flags features try preview",
            Self::ActivityLog => {
                "advanced activity log keep an activity log telemetry clicks tb activity"
            }
            Self::WebRuntime => {
                "advanced web runtime chromium cef live pages diagrams html webview installed"
            }
        }
    }
}

/// Whether `haystack` matches a single lowercase query token.
/// Alphanumeric tokens match at the start of any word (split on punctuation,
/// slashes and whitespace), so "ding" matches "ding" without matching
/// "standing" or "bindings", while paths like "~/dev/convex" still match
/// "convex". Tokens containing symbols or punctuation (e.g. "⌘e", "cmd+q",
/// "~/dev") match as substrings.
fn token_matches(haystack: &str, token: &str) -> bool {
    if token.chars().all(char::is_alphanumeric) {
        haystack
            .split(|c: char| !c.is_alphanumeric())
            .any(|word| !word.is_empty() && word.starts_with(token))
    } else {
        haystack.contains(token)
    }
}

/// Whether every whitespace-separated word in `query` matches (ignoring case)
/// in `static_text` or in any of `extra`. Empty queries never match.
pub fn matches_any(query: &str, static_text: &str, extra: &[&str]) -> bool {
    let tokens: Vec<String> = query
        .split_whitespace()
        .map(str::to_ascii_lowercase)
        .collect();
    if tokens.is_empty() {
        return false;
    }
    let lower_static = static_text.to_ascii_lowercase();
    let lower_extra: Vec<String> = extra.iter().map(|s| s.to_ascii_lowercase()).collect();
    tokens.iter().all(|tok| {
        token_matches(&lower_static, tok) || lower_extra.iter().any(|hay| token_matches(hay, tok))
    })
}

/// Convenience wrapper for matching a section against its static keywords plus
/// optional dynamic strings (experiment names, runner names, pool names, etc.).
pub fn matches_section(section: SettingsSection, query: &str, extra: &[&str]) -> bool {
    matches_any(query, section.keywords(), extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matched(query: &str, plugins_on: bool) -> Vec<SettingsSection> {
        SettingsSection::ALL
            .into_iter()
            .filter(|s| *s != SettingsSection::Plugins || plugins_on)
            .filter(|s| matches_section(*s, query, &[]))
            .collect()
    }

    #[test]
    fn empty_query_matches_nothing() {
        assert!(matched("", true).is_empty());
        assert!(matched("   ", true).is_empty());
    }

    #[test]
    fn finds_moved_settings_across_tabs() {
        assert_eq!(matched("fable", false), vec![SettingsSection::Usage]);
        assert_eq!(matched("ding", false), vec![SettingsSection::Notifications]);
        assert_eq!(matched("quiet", false), vec![SettingsSection::QuietInbox]);
        assert_eq!(matched("full sync", false), vec![SettingsSection::FullSync]);
        assert_eq!(
            matched("web runtime", false),
            vec![SettingsSection::WebRuntime]
        );
        assert_eq!(matched("mac awake", false), vec![SettingsSection::Sleep]);
        assert_eq!(matched("font", false), vec![SettingsSection::Appearance]);
        assert_eq!(
            matched("review", false),
            vec![SettingsSection::CodeReview, SettingsSection::PullRequests]
        );
        assert_eq!(
            matched("auto-fix", false),
            vec![SettingsSection::PullRequests]
        );
        assert_eq!(
            matched("version", false),
            vec![SettingsSection::RunnerVersion]
        );
    }

    #[test]
    fn multi_word_and_dynamic_text_match() {
        assert!(matches_section(
            SettingsSection::Experiments,
            "weave merge",
            &["Weave merge", "Merge git conflicts cleanly"]
        ));
        assert!(!matches_section(
            SettingsSection::Experiments,
            "weave nonexistent",
            &["Weave merge"]
        ));
    }

    #[test]
    fn plugins_hidden_when_experiment_is_off() {
        assert!(matched("mcp", false).is_empty());
        assert_eq!(matched("mcp", true), vec![SettingsSection::Plugins]);
    }
}
