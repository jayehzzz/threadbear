// The owner's personal cloud runner as the app shows it (docs/cloud-runner.md,
// docs/protocol/cloud-start.md): one entry in Runs on, there before it's been
// set up, a card on the composer of each thread waiting for it, and a section
// in Settings > Runners. What each says, and which buttons it has, is decided
// here from the thread's `cloudStart` and the last `cloudRunner.state`.
use serde::Deserialize;
use serde_json::Value;

/// What a new thread's `service` pick holds for Cloud: it's kept, defaulted to
/// and warmed for as a virtual runner is (this Mac's folder and logins), and
/// asked for with `cloud: true`. No virtual runner has this id: theirs are
/// made from a provider's name (`fly-…`).
pub const CLOUD: &str = "cloudRunner";

/// Its name, in Runs on and wherever a thread says where it runs.
pub const NAME: &str = "Cloud";

/// What it costs, wherever it's offered.
pub const COST: &str = "About 2¢ an hour while it works and US$1.50 a month for its disk. It sleeps when nothing is running.";

/// `ThreadSummary.cloudStart`: the thread waits to start on Cloud, its message
/// in its queue.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudStart {
    /// setup, starting, github or failed. One this app doesn't know still
    /// says it's waiting, with the way out.
    #[serde(deserialize_with = "crate::wire::field")]
    pub step: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub message: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    pub repo: Option<String>,
}

/// What to type on GitHub's page to sign Cloud in. Only in Cloud's state,
/// which is the owner's: a thread's summary reaches agents too.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct GitHubCode {
    #[serde(deserialize_with = "crate::wire::field")]
    pub code: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub url: String,
}

/// `cloudRunner.state`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CloudState {
    pub fly: Fly,
    pub runner: Option<CloudRunner>,
    /// The emails of this Mac's Claude logins that Cloud would get.
    pub logins: Vec<String>,
    /// Whether they go to it.
    pub sharing: bool,
    /// GitHub's code, once asked for: one for every waiting thread.
    pub github: Option<GitHubCode>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Fly {
    #[default]
    Idle,
    SignIn {
        url: String,
    },
    Choose {
        email: String,
        orgs: Vec<Org>,
    },
    Failed {
        message: String,
    },
}

/// A Fly organization the signed-in account is in.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Org {
    #[serde(deserialize_with = "crate::wire::field")]
    pub id: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub name: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub slug: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub can_pay: bool,
}

impl Org {
    /// With Fly's short name after it: an account can have two called Personal.
    pub fn label(&self) -> String {
        if self.slug.is_empty() || self.slug == self.name {
            self.name.clone()
        } else {
            format!("{} ({})", self.name, self.slug)
        }
    }
}

/// The machine, as the backend has it (convex/cloudHostMachine.ts).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudRunner {
    #[serde(deserialize_with = "crate::wire::field")]
    pub runner_id: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub org: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub region: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub app: String,
    /// creating, booting, ready, removing or failed.
    #[serde(deserialize_with = "crate::wire::field")]
    pub state: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub error: Option<String>,
    /// Fly won't take its key any more: only the owner can delete its app.
    #[serde(deserialize_with = "crate::wire::field")]
    pub refused: bool,
}

impl CloudRunner {
    pub fn being_made(&self) -> bool {
        matches!(self.state.as_str(), "creating" | "booting")
    }

    pub fn is_ready(&self) -> bool {
        self.state == "ready"
    }

    /// Its app on fly.io.
    pub fn app_url(&self) -> String {
        format!("https://fly.io/apps/{}", self.app)
    }
}

impl CloudState {
    /// None when it isn't a state at all.
    pub fn decode(v: &Value) -> Option<CloudState> {
        let fly = v.get("fly").filter(|f| f.is_object())?;
        let text = |key: &str| fly[key].as_str().unwrap_or("").to_owned();
        let fly = match fly["step"].as_str() {
            Some("signIn") => Fly::SignIn { url: text("url") },
            Some("choose") => Fly::Choose {
                email: text("email"),
                orgs: fly["orgs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| crate::wire::read::<Org>(o.clone()))
                    .filter(|o| !o.id.is_empty())
                    .collect(),
            },
            Some("failed") => Fly::Failed {
                message: text("message"),
            },
            _ => Fly::Idle,
        };
        Some(CloudState {
            fly,
            runner: crate::wire::read::<CloudRunner>(v["runner"].clone())
                .filter(|r| !r.runner_id.is_empty()),
            logins: v["logins"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|l| l.as_str().map(str::to_owned))
                .collect(),
            sharing: v["sharing"] == true,
            github: crate::wire::read::<GitHubCode>(v["github"].clone())
                .filter(|g| !g.code.is_empty()),
        })
    }

    pub fn is_ready(&self) -> bool {
        self.runner.as_ref().is_some_and(CloudRunner::is_ready)
    }

    /// What Runs on says after its name, until it can be used as it is.
    pub fn menu_note(&self) -> Option<&'static str> {
        match self.runner.as_ref().map(|r| r.state.as_str()) {
            Some("ready") => None,
            Some("creating" | "booting") => Some("Setting up…"),
            Some("removing") => Some("Deleting…"),
            _ => Some("Set up…"),
        }
    }
}

/// The line under the new-thread box with Cloud picked.
pub fn hint(folder: &str, state: Option<&CloudState>) -> String {
    let after = match state.and_then(CloudState::menu_note) {
        None => "",
        Some("Setting up…") => " It's being set up, and your message goes once it's ready.",
        Some(_) => " You'll set Cloud up after you send.",
    };
    format!("Starts in {folder} on Cloud.{after}")
}

/// What the app knows of `cloudRunner.state`.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Answer {
    #[default]
    Asking,
    /// Refused: the experiment is off, or this isn't the main Mac. Why.
    Off(String),
    Known(CloudState),
}

impl Answer {
    pub fn state(&self) -> Option<&CloudState> {
        match self {
            Answer::Known(state) => Some(state),
            _ => None,
        }
    }
}

/// What Mike has said on the card so far that the runner hasn't been told:
/// one for every waiting thread, as they set up the same Cloud.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Picks {
    /// The organization's row clicked. None is the first that can pay.
    pub org: Option<String>,
    /// Use <name> was clicked: the card is on to the logins.
    pub org_settled: bool,
    /// Fly wouldn't end the sign-in, so it's still in their Fly account.
    pub fly_signed_in: bool,
}

/// What a button does. The app makes the call; none of these is one by itself
/// except as its line says.
#[derive(Clone, Debug, PartialEq)]
pub enum Press {
    /// `cloudRunner.connect`, then its page in the browser.
    Connect,
    /// The Fly page again.
    OpenPage(String),
    /// `cloudRunner.cancel`.
    Cancel,
    /// On to the logins with this organization. No call.
    UseOrg(String),
    /// Back to who pays. No call.
    Back,
    /// `cloudRunner.create`.
    Create {
        org: String,
        share: bool,
    },
    /// `cloudRunner.remove`, asked about first.
    Remove(String),
    /// `cloudRunner.remove` with `gone`.
    Gone(String),
    /// `threads.cloudStart`: here, retry or github.
    Here,
    Retry,
    GitHub,
    /// Copies the code and opens GitHub's page.
    CopyCode {
        code: String,
        url: String,
    },
    /// A page of Fly's in the browser.
    Page(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct CardButton {
    pub label: String,
    pub tip: String,
    pub press: Press,
    pub primary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    Cloud,
    Spinner,
    Trouble,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OrgRow {
    pub id: String,
    pub label: String,
    /// Card on file, or No card yet.
    pub note: &'static str,
    pub can_pay: bool,
    pub picked: bool,
}

/// The card on a waiting thread's composer.
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub mark: Mark,
    pub title: String,
    pub text: String,
    pub orgs: Vec<OrgRow>,
    /// GitHub's one-time code, shown large.
    pub code: Option<String>,
    pub buttons: Vec<CardButton>,
}

fn button(label: impl Into<String>, tip: impl Into<String>, press: Press) -> CardButton {
    CardButton {
        label: label.into(),
        tip: tip.into(),
        press,
        primary: false,
    }
}

fn lead(label: impl Into<String>, tip: impl Into<String>, press: Press) -> CardButton {
    CardButton {
        primary: true,
        ..button(label, tip, press)
    }
}

fn here() -> CardButton {
    button(
        "Run on this Mac",
        "Start this thread here now, and leave Cloud for later",
        Press::Here,
    )
}

fn card(mark: Mark, title: impl Into<String>, text: impl Into<String>) -> Card {
    Card {
        mark,
        title: title.into(),
        text: text.into(),
        orgs: Vec::new(),
        code: None,
        buttons: Vec::new(),
    }
}

impl Card {
    fn with(mut self, buttons: impl IntoIterator<Item = CardButton>) -> Card {
        self.buttons.extend(buttons);
        self
    }
}

/// The words that came with a failure, or plain ones when none did.
fn why(message: Option<&str>) -> String {
    message
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or("It didn't say why.")
        .to_owned()
}

/// The names as a sentence lists them: a, b and c.
fn listed(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [most @ .., last] => format!("{} and {last}", most.join(", ")),
    }
}

/// The card for a thread waiting on Cloud.
pub fn start_card(start: &CloudStart, answer: &Answer, picks: &Picks) -> Card {
    match start.step.as_str() {
        "setup" => setup_card(answer, picks),
        "starting" => starting(),
        "github" => github_card(start, answer.state().and_then(|s| s.github.as_ref())),
        "failed" => card(
            Mark::Trouble,
            "This didn't start on Cloud",
            why(start.message.as_deref()),
        )
        .with([
            lead("Try again", "Try starting it on Cloud again", Press::Retry),
            here(),
        ]),
        _ => card(
            Mark::Cloud,
            "Waiting for Cloud",
            start.message.clone().unwrap_or_default(),
        )
        .with([here()]),
    }
}

fn starting() -> Card {
    card(Mark::Spinner, "Starting on Cloud", "")
}

fn github_card(start: &CloudStart, code: Option<&GitHubCode>) -> Card {
    let repo = start
        .repo
        .as_deref()
        .filter(|r| !r.is_empty())
        .unwrap_or("your repo");
    let title = format!("Cloud needs GitHub to fetch {repo}");
    match code {
        Some(g) => Card {
            code: Some(g.code.clone()),
            ..card(
                Mark::Cloud,
                title,
                "Type this code on GitHub's page. The thread starts by itself once you've approved it.",
            )
        }
        .with([
            lead(
                "Copy code and open GitHub",
                "Copy the code and open GitHub's page for it in your browser",
                Press::CopyCode {
                    code: g.code.clone(),
                    url: g.url.clone(),
                },
            ),
            here(),
        ]),
        None => card(
            Mark::Cloud,
            title,
            // The last code ran out, say.
            start.message.clone().filter(|m| !m.is_empty()).unwrap_or_else(|| {
                "You sign in on github.com once. The sign-in is kept on Cloud's disk, for the agents there to fetch and push with.".to_owned()
            }),
        )
        .with([
            lead("Connect GitHub", "Get a code to sign Cloud in to GitHub with", Press::GitHub),
            here(),
        ]),
    }
}

fn setup_card(answer: &Answer, picks: &Picks) -> Card {
    let state = match answer {
        Answer::Asking => {
            return card(Mark::Spinner, "Checking on Cloud", "").with([here()]);
        }
        Answer::Off(message) => {
            return card(
                Mark::Trouble,
                "Cloud can't be set up right now",
                why(Some(message)),
            )
            .with([here()]);
        }
        Answer::Known(state) => state,
    };
    if let Some(runner) = &state.runner {
        match runner.state.as_str() {
            "ready" => return starting(),
            "creating" | "booting" => return making_card(runner, picks),
            // Once they've asked for another sign-in, the card is about that.
            _ if state.fly == Fly::Idle => return trouble_card(runner),
            _ => {}
        }
    }
    match &state.fly {
        Fly::Idle => card(
            Mark::Cloud,
            "Cloud runs in your own Fly account",
            format!("{COST} Your message goes once it's ready."),
        )
        .with([
            lead(
                "Connect Fly",
                "Sign in to Fly, or make an account, in your browser",
                Press::Connect,
            ),
            here(),
        ]),
        Fly::SignIn { url } => card(
            Mark::Spinner,
            "Waiting for fly.io",
            "Approve Threadbear on the page in your browser, and this carries on.",
        )
        .with([
            button(
                "Open the page again",
                "Open fly.io's sign-in page again",
                Press::OpenPage(url.clone()),
            ),
            button("Cancel", "Stop waiting for fly.io", Press::Cancel),
        ]),
        Fly::Failed { message } => card(Mark::Trouble, "Fly isn't connected", why(Some(message)))
            .with([
                lead(
                    "Try again",
                    "Sign in to Fly again in your browser",
                    Press::Connect,
                ),
                here(),
            ]),
        Fly::Choose { email, orgs } => {
            let picked = orgs
                .iter()
                .filter(|o| o.can_pay)
                .find(|o| picks.org.as_deref() == Some(&o.id))
                .or_else(|| orgs.iter().find(|o| o.can_pay));
            match picked {
                Some(org) if picks.org_settled => logins_card(org, &state.logins),
                _ => payer_card(email, orgs, picked),
            }
        }
    }
}

fn payer_card(email: &str, orgs: &[Org], picked: Option<&Org>) -> Card {
    let who = if email.is_empty() {
        "Signed in to Fly".to_owned()
    } else {
        format!("Signed in to Fly as {email}")
    };
    let cancel = button("Cancel", "Sign out of Fly again", Press::Cancel);
    let mut card = match picked {
        Some(org) => card(Mark::Cloud, "Who pays for Cloud?", who).with([
            lead(
                format!("Use {}", org.name),
                format!("{} pays Fly for Cloud", org.label()),
                Press::UseOrg(org.id.clone()),
            ),
            cancel,
        ]),
        // Nothing to pick: the way on is a card, on Fly's own page.
        None => {
            let slug = orgs.first().map_or("personal", |o| o.slug.as_str());
            card(
                Mark::Cloud,
                "Fly needs a card first",
                format!("{who}. Add a card on fly.io, then check again."),
            )
            .with([
                lead(
                    "Add a card on fly.io",
                    "Open Fly's billing page in your browser",
                    Press::Page(format!("https://fly.io/dashboard/{slug}/billing")),
                ),
                button(
                    "Check again",
                    "Sign in to Fly again to see the card",
                    Press::Connect,
                ),
                cancel,
                here(),
            ])
        }
    };
    card.orgs = orgs
        .iter()
        .map(|o| OrgRow {
            id: o.id.clone(),
            label: o.label(),
            note: if o.can_pay {
                "Card on file"
            } else {
                "No card yet"
            },
            can_pay: o.can_pay,
            picked: picked.is_some_and(|p| p.id == o.id),
        })
        .collect();
    card
}

fn logins_card(org: &Org, logins: &[String]) -> Card {
    let create = |share| Press::Create {
        org: org.id.clone(),
        share,
    };
    let back = button("Back", "Choose who pays again", Press::Back);
    if logins.is_empty() {
        return card(
            Mark::Cloud,
            format!("Create Cloud on {}?", org.label()),
            "It has no Claude login yet. Add one for it in Settings > Runners once it's ready.",
        )
        .with([
            lead(
                "Create Cloud",
                format!(
                    "Make its machine and disk on Fly, paid for by {}",
                    org.label()
                ),
                create(false),
            ),
            back,
        ]);
    }
    card(
        Mark::Cloud,
        "Let Cloud use this Mac's Claude logins?",
        format!(
            "{}. Without them, add a login for it in Settings > Runners, where you can also change this later.",
            listed(logins)
        ),
    )
    .with([
        lead(
            "Allow and create Cloud",
            format!("Make Cloud on Fly, paid for by {}, with these logins", org.label()),
            create(true),
        ),
        button(
            "Create without them",
            format!("Make Cloud on Fly, paid for by {}, with no Claude login yet", org.label()),
            create(false),
        ),
        back,
    ])
}

fn making_card(runner: &CloudRunner, picks: &Picks) -> Card {
    let now = if runner.state == "creating" {
        "Making its machine and disk on Fly."
    } else {
        "Installing Claude Code."
    };
    let mut text =
        format!("{now} You can leave this thread, and your message goes when it's ready.");
    if picks.fly_signed_in {
        text += " ";
        text += STILL_SIGNED_IN;
    }
    card(Mark::Spinner, "Creating Cloud", text).with([button(
        "Cancel and delete it",
        "Stop, and delete what's been made on Fly. It asks first",
        Press::Remove(runner.runner_id.clone()),
    )])
}

/// After `flySignedOut: false`.
pub const STILL_SIGNED_IN: &str =
    "Fly didn't end Threadbear's sign-in, so remove it under Access Tokens in your Fly account.";

/// It never came up, or is being deleted.
fn trouble_card(runner: &CloudRunner) -> Card {
    if runner.refused {
        return card(
            Mark::Trouble,
            "Fly won't let Threadbear delete the last Cloud",
            refused_words(runner),
        )
        .with([
            lead(
                "Open fly.io",
                "Open its app on fly.io, to delete it there",
                Press::Page(runner.app_url()),
            ),
            button(
                "I've deleted it",
                "Forget the old Cloud, so you can set up another",
                Press::Gone(runner.runner_id.clone()),
            ),
            here(),
        ]);
    }
    let again = lead(
        "Try again",
        "Sign in to Fly again and make another",
        Press::Connect,
    );
    let title = match (runner.state.as_str(), &runner.error) {
        ("removing", None) => "Cloud is being deleted",
        _ => "Cloud couldn't be set up",
    };
    let text = match (runner.state.as_str(), &runner.error) {
        ("removing", None) => {
            "You can set up another once it's gone, in a minute or so.".to_owned()
        }
        ("removing", Some(e)) => format!(
            "{} What was made is being deleted, which takes a minute or so.",
            why(Some(e))
        ),
        (_, e) => format!("{} Nothing is left on Fly.", why(e.as_deref())),
    };
    card(Mark::Trouble, title, text).with([again, here()])
}

/// What to do once Fly has turned its key down.
pub fn refused_words(runner: &CloudRunner) -> String {
    format!(
        "Fly doesn't take its key any more, so Threadbear can't delete it. Delete the app {} on fly.io: you pay for it until then.",
        runner.app
    )
}

/// The confirm before deleting it: its title, its words and its button.
pub fn delete_question(runner: Option<&CloudRunner>) -> (&'static str, &'static str, &'static str) {
    if runner.is_some_and(CloudRunner::being_made) {
        (
            "Stop and delete Cloud?",
            "This stops setting Cloud up and deletes what's been made on Fly. Threads waiting for it stay here with their messages.",
            "Stop and Delete",
        )
    } else {
        (
            "Delete Cloud?",
            "This deletes the machine and everything on its disk. Work there that hasn't been pushed is lost.",
            "Delete Cloud",
        )
    }
}

/// How it is, in Settings > Runners.
pub fn state_words(runner: &CloudRunner) -> String {
    match runner.state.as_str() {
        "creating" => "Being made on Fly".to_owned(),
        "booting" => "Starting for the first time".to_owned(),
        "ready" => "Ready".to_owned(),
        "removing" if runner.refused => refused_words(runner),
        "removing" => match &runner.error {
            Some(e) => format!("Being deleted. {e}"),
            None => "Being deleted".to_owned(),
        },
        "failed" => format!(
            "Couldn't be set up. {} Nothing is left on Fly.",
            why(runner.error.as_deref())
        ),
        _ => "On Fly".to_owned(),
    }
}

/// A Fly region's city, with Fly's own code for it.
pub fn region_name(code: &str) -> String {
    let city = match code {
        "ams" => "Amsterdam",
        "arn" => "Stockholm",
        "bom" => "Mumbai",
        "cdg" => "Paris",
        "dfw" => "Dallas",
        "ewr" => "New Jersey",
        "fra" => "Frankfurt",
        "gru" => "São Paulo",
        "iad" => "Virginia",
        "jnb" => "Johannesburg",
        "lax" => "Los Angeles",
        "lhr" => "London",
        "nrt" => "Tokyo",
        "ord" => "Chicago",
        "sin" => "Singapore",
        "sjc" => "San Jose",
        "syd" => "Sydney",
        "yyz" => "Toronto",
        _ => return code.to_owned(),
    };
    format!("{city} ({code})")
}

/// Whether a runner's id is a personal cloud runner's (`cloud-` and eight hex
/// digits, runner/src/cloud-runner.ts): how Settings can tell there's one when
/// the experiment is off and `cloudRunner.state` says nothing.
pub fn is_cloud_runner(id: &str) -> bool {
    id.strip_prefix("cloud-")
        .is_some_and(|rest| rest.len() == 8 && rest.bytes().all(|b| b.is_ascii_hexdigit()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn start(step: &str) -> CloudStart {
        CloudStart {
            step: step.to_owned(),
            ..CloudStart::default()
        }
    }

    fn known(v: Value) -> Answer {
        Answer::Known(CloudState::decode(&v).expect("a state"))
    }

    fn choose(logins: Value) -> Answer {
        known(
            json!({ "fly": { "step": "choose", "email": "sam@example.com", "orgs": [
            { "id": "o0", "name": "Acme", "slug": "acme", "personal": false, "canPay": false },
            { "id": "o1", "name": "Personal", "slug": "sam-lee", "personal": true, "canPay": true },
            { "id": "o2", "name": "Personal", "slug": "sam-old", "personal": true, "canPay": true },
        ] }, "logins": logins, "sharing": false }),
        )
    }

    fn runner(state: Value) -> Answer {
        let mut r = json!({ "runnerId": "cloud-0a1b2c3d", "name": "Cloud", "org": "Personal",
            "region": "lhr", "app": "threadbear-abc", "createdAt": 1, "keyExpiresAt": 2 });
        for (k, v) in state.as_object().expect("an object") {
            r[k] = v.clone();
        }
        known(json!({ "fly": { "step": "idle" }, "runner": r, "logins": [], "sharing": false }))
    }

    fn labels(card: &Card) -> Vec<&str> {
        card.buttons.iter().map(|b| b.label.as_str()).collect()
    }

    fn setup(answer: &Answer, picks: &Picks) -> Card {
        start_card(&start("setup"), answer, picks)
    }

    #[test]
    fn the_first_card_says_the_cost_and_offers_this_mac() {
        let c = setup(
            &known(json!({ "fly": { "step": "idle" } })),
            &Picks::default(),
        );
        assert_eq!(c.title, "Cloud runs in your own Fly account");
        assert_eq!(c.text, format!("{COST} Your message goes once it's ready."));
        assert_eq!(labels(&c), ["Connect Fly", "Run on this Mac"]);
        assert!(c.buttons[0].primary && !c.buttons[1].primary);
    }

    #[test]
    fn a_sign_in_waits_with_its_page() {
        let a = known(json!({ "fly": { "step": "signIn", "url": "https://fly.io/x" } }));
        let c = setup(&a, &Picks::default());
        assert_eq!(
            (c.mark, c.title.as_str()),
            (Mark::Spinner, "Waiting for fly.io")
        );
        assert_eq!(labels(&c), ["Open the page again", "Cancel"]);
        assert_eq!(
            c.buttons[0].press,
            Press::OpenPage("https://fly.io/x".into())
        );
    }

    #[test]
    fn the_first_org_that_can_pay_is_picked() {
        let c = setup(&choose(json!([])), &Picks::default());
        assert_eq!(c.title, "Who pays for Cloud?");
        assert_eq!(c.text, "Signed in to Fly as sam@example.com");
        let rows: Vec<_> = c
            .orgs
            .iter()
            .map(|o| (o.label.as_str(), o.note, o.picked))
            .collect();
        assert_eq!(
            rows,
            [
                ("Acme (acme)", "No card yet", false),
                ("Personal (sam-lee)", "Card on file", true),
                ("Personal (sam-old)", "Card on file", false),
            ]
        );
        assert_eq!(labels(&c), ["Use Personal", "Cancel"]);
        // Another picked, and one that can't pay never is.
        let pick = |id: &str| Picks {
            org: Some(id.into()),
            ..Picks::default()
        };
        let c = setup(&choose(json!([])), &pick("o2"));
        assert_eq!(c.buttons[0].press, Press::UseOrg("o2".into()));
        let c = setup(&choose(json!([])), &pick("o0"));
        assert_eq!(c.buttons[0].press, Press::UseOrg("o1".into()));
    }

    #[test]
    fn no_card_anywhere_leads_to_flys_billing() {
        let a = known(
            json!({ "fly": { "step": "choose", "email": "sam@example.com", "orgs": [
            { "id": "o0", "name": "Acme", "slug": "acme", "canPay": false } ] } }),
        );
        // Even with an org settled before: there's nobody to pay.
        let picks = Picks {
            org: Some("o0".into()),
            org_settled: true,
            ..Picks::default()
        };
        let c = setup(&a, &picks);
        assert_eq!(
            labels(&c),
            [
                "Add a card on fly.io",
                "Check again",
                "Cancel",
                "Run on this Mac"
            ]
        );
        assert_eq!(
            c.buttons[0].press,
            Press::Page("https://fly.io/dashboard/acme/billing".into())
        );
    }

    #[test]
    fn the_logins_are_asked_about_by_name() {
        let picks = Picks {
            org_settled: true,
            ..Picks::default()
        };
        let c = setup(&choose(json!(["a@x.com", "b@x.com", "c@x.com"])), &picks);
        assert_eq!(c.title, "Let Cloud use this Mac's Claude logins?");
        assert!(
            c.text.starts_with("a@x.com, b@x.com and c@x.com."),
            "{}",
            c.text
        );
        assert_eq!(
            labels(&c),
            ["Allow and create Cloud", "Create without them", "Back"]
        );
        let create = |share| Press::Create {
            org: "o1".into(),
            share,
        };
        assert_eq!(c.buttons[0].press, create(true));
        assert_eq!(c.buttons[1].press, create(false));
        let c = setup(&choose(json!([])), &picks);
        assert_eq!(labels(&c), ["Create Cloud", "Back"]);
        assert!(c.text.contains("no Claude login yet") && c.text.contains("Settings > Runners"));
        assert_eq!(c.buttons[0].press, create(false));
    }

    #[test]
    fn being_made_offers_only_to_cancel() {
        for (state, says) in [
            ("creating", "machine"),
            ("booting", "Installing Claude Code"),
        ] {
            let c = setup(&runner(json!({ "state": state })), &Picks::default());
            assert_eq!(
                (c.mark, c.title.as_str()),
                (Mark::Spinner, "Creating Cloud")
            );
            assert!(c.text.contains(says), "{}", c.text);
            assert_eq!(labels(&c), ["Cancel and delete it"]);
        }
        let left = Picks {
            fly_signed_in: true,
            ..Picks::default()
        };
        let c = setup(&runner(json!({ "state": "creating" })), &left);
        assert!(c.text.ends_with(STILL_SIGNED_IN));
    }

    #[test]
    fn what_went_wrong_can_be_tried_again() {
        let c = setup(
            &runner(json!({ "state": "failed", "error": "No room." })),
            &Picks::default(),
        );
        assert_eq!(c.text, "No room. Nothing is left on Fly.");
        assert_eq!(labels(&c), ["Try again", "Run on this Mac"]);
        assert_eq!(c.buttons[0].press, Press::Connect);
        let c = setup(
            &runner(json!({ "state": "removing", "error": "Late." })),
            &Picks::default(),
        );
        assert!(c.text.starts_with("Late. What was made is being deleted"));
        let c = setup(&runner(json!({ "state": "removing" })), &Picks::default());
        assert_eq!(c.title, "Cloud is being deleted");
        let c = setup(
            &runner(json!({ "state": "removing", "refused": true })),
            &Picks::default(),
        );
        assert!(c.text.contains("threadbear-abc"));
        assert_eq!(
            labels(&c),
            ["Open fly.io", "I've deleted it", "Run on this Mac"]
        );
        let a = known(json!({ "fly": { "step": "failed", "message": "Ran out of time." } }));
        let c = setup(&a, &Picks::default());
        assert_eq!(
            (c.text.as_str(), labels(&c)),
            ("Ran out of time.", vec!["Try again", "Run on this Mac"])
        );
    }

    #[test]
    fn a_new_sign_in_takes_over_from_an_old_failure() {
        let Answer::Known(mut s) = runner(json!({ "state": "failed", "error": "No room." })) else {
            unreachable!()
        };
        s.fly = Fly::SignIn {
            url: "https://fly.io/x".into(),
        };
        assert_eq!(
            setup(&Answer::Known(s), &Picks::default()).title,
            "Waiting for fly.io"
        );
    }

    #[test]
    fn once_ready_it_starts() {
        let ready = runner(json!({ "state": "ready" }));
        assert_eq!(setup(&ready, &Picks::default()).title, "Starting on Cloud");
        let c = start_card(&start("starting"), &Answer::Asking, &Picks::default());
        assert_eq!((c.mark, c.buttons.len()), (Mark::Spinner, 0));
    }

    #[test]
    fn github_asks_then_shows_its_code() {
        let mut s = start("github");
        s.repo = Some("acme/website".into());
        let c = start_card(&s, &Answer::Asking, &Picks::default());
        assert_eq!(c.title, "Cloud needs GitHub to fetch acme/website");
        assert_eq!(labels(&c), ["Connect GitHub", "Run on this Mac"]);
        s.message = Some("That code ran out.".into());
        let c = start_card(&s, &Answer::Asking, &Picks::default());
        assert_eq!(c.text, "That code ran out.");
        let code = json!({ "fly": { "step": "idle" }, "github": { "code": "ABCD-1234", "url": "https://github.com/login/device" } });
        let c = start_card(&s, &known(code), &Picks::default());
        assert_eq!(c.code.as_deref(), Some("ABCD-1234"));
        assert_eq!(labels(&c), ["Copy code and open GitHub", "Run on this Mac"]);
    }

    #[test]
    fn a_failed_or_unknown_step_has_a_way_out() {
        let mut s = start("failed");
        s.message = Some("Cloud has no login for sam@example.com.".into());
        let c = start_card(&s, &Answer::Asking, &Picks::default());
        assert_eq!(c.text, "Cloud has no login for sam@example.com.");
        assert_eq!(c.buttons[0].press, Press::Retry);
        for (step, answer) in [
            ("later", Answer::Asking),
            ("setup", Answer::Asking),
            ("setup", Answer::Off("Off.".into())),
        ] {
            let c = start_card(&start(step), &answer, &Picks::default());
            assert_eq!(labels(&c), ["Run on this Mac"]);
        }
    }

    #[test]
    fn the_menu_says_when_it_isnt_ready() {
        let note = |a: Answer| a.state().and_then(CloudState::menu_note);
        assert_eq!(
            note(known(json!({ "fly": { "step": "idle" } }))),
            Some("Set up…")
        );
        assert_eq!(
            note(runner(json!({ "state": "booting" }))),
            Some("Setting up…")
        );
        assert_eq!(note(runner(json!({ "state": "failed" }))), Some("Set up…"));
        assert_eq!(note(runner(json!({ "state": "ready" }))), None);
    }

    #[test]
    fn the_hint_says_what_comes_after_sending() {
        let of = |a: &Answer| hint("website", a.state());
        assert_eq!(
            of(&known(json!({ "fly": { "step": "idle" } }))),
            "Starts in website on Cloud. You'll set Cloud up after you send."
        );
        assert_eq!(
            of(&runner(json!({ "state": "ready" }))),
            "Starts in website on Cloud."
        );
        assert!(of(&runner(json!({ "state": "booting" }))).contains("being set up"));
    }

    #[test]
    fn odd_answers_are_read_leniently() {
        assert_eq!(CloudState::decode(&json!({})), None);
        let s = CloudState::decode(
            &json!({ "fly": { "step": "later" }, "runner": { "name": 4 }, "logins": [1, "a@x.com"] }),
        );
        let s = s.expect("a state");
        assert_eq!(
            (s.fly, s.runner, s.logins),
            (Fly::Idle, None, vec!["a@x.com".to_owned()])
        );
        let s = CloudState::decode(&json!({ "fly": {}, "github": "?" })).expect("a state");
        assert_eq!(s.github, None);
    }

    #[test]
    fn a_cloud_runner_is_known_by_its_id() {
        assert!(is_cloud_runner("cloud-0a1b2c3d"));
        assert!(!is_cloud_runner("cloud-mini") && !is_cloud_runner("0a1b2c3d"));
    }
}
