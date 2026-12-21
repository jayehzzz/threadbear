// Settings > Code review > Pull requests' two boxes: the repos, besides your
// own, where a pull request a thread opens is fixed by itself, and the ones
// where it never is (the runner's `prAutoFixAlso` and `prAutoFixNever`;
// Mike, 11 Dec 2026, after it turned itself on for a work repo's PR). Each
// is a line of owners (`acme`), repos (`acme/api`) or `*`, with commas
// between, saved on Return or a click away, as a pool's name is.
use super::*;
use threadbear_core::runner_settings::{parse_repo_list, repo_list_text};

pub(super) const ALSO_TIP: &str = "Repos besides your own where a pull request a thread opens is fixed by itself: an owner (acme) or a repo (acme/api), with commas between, or * for every repo. It saves when you press Return or click away.";
pub(super) const NEVER_TIP: &str = "Repos where a pull request a thread opens is never fixed by itself, your own among them: an owner (acme) or a repo (acme/api), with commas between. It saves when you press Return or click away.";

#[derive(Default)]
pub(crate) struct PrReposDraft {
    /// The boxes, made once there's a window to make them in.
    also: Option<Entity<InputState>>,
    never: Option<Entity<InputState>>,
    /// The runner's lists the boxes were last filled with, to follow its
    /// changes without overwriting what's being typed.
    shown: Option<(Vec<String>, Vec<String>)>,
}

impl SettingsWindow {
    /// Makes the boxes on first need and fills them when the runner's lists
    /// change. Nothing for a runner from before the lists.
    pub(super) fn follow_pr_repos(
        &mut self,
        settings: Option<&RunnerSettings>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(lists) = settings
            .and_then(|s| Some((s.pr_auto_fix_also.clone()?, s.pr_auto_fix_never.clone()?)))
        else {
            return;
        };
        if self.pr_repos.also.is_none() {
            self.pr_repos.also = Some(self.pr_repo_box("None", window, cx));
            self.pr_repos.never = Some(self.pr_repo_box("None", window, cx));
        }
        if self.pr_repos.shown.as_ref() == Some(&lists) {
            return;
        }
        // Only the box whose list changed: the other may be being typed in.
        let shown = self.pr_repos.shown.take();
        for (input, list, was) in [
            (
                self.pr_repos.also.clone(),
                &lists.0,
                shown.as_ref().map(|s| &s.0),
            ),
            (
                self.pr_repos.never.clone(),
                &lists.1,
                shown.as_ref().map(|s| &s.1),
            ),
        ] {
            if was == Some(list) {
                continue;
            }
            if let Some(input) = input {
                input.update(cx, |s, cx| s.set_value(repo_list_text(list), window, cx));
                crate::unsent::saved(&input, cx);
            }
        }
        self.pr_repos.shown = Some(lists);
    }

    fn pr_repo_box(
        &mut self,
        placeholder: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        // Typed and not yet saved: an update's restart waits for it.
        crate::unsent::watch(&input, "the pull request repos in Settings", cx);
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, _, cx| {
            if matches!(ev, InputEvent::PressEnter { .. } | InputEvent::Blur) {
                this.commit_pr_repos(cx);
            }
        });
        self._subs.push(sub);
        input
    }

    /// What's typed, sent to the runner if it differs from its lists. A box
    /// it saved is filled again from what it kept (tidied); one it refused
    /// an entry of stays as typed, with its reason under the form.
    pub(super) fn commit_pr_repos(&mut self, cx: &mut Context<Self>) {
        let (Some(also), Some(never), Some(shown)) = (
            self.pr_repos.also.clone(),
            self.pr_repos.never.clone(),
            self.pr_repos.shown.clone(),
        ) else {
            return;
        };
        let typed = (
            parse_repo_list(also.read(cx).value().as_str()),
            parse_repo_list(never.read(cx).value().as_str()),
        );
        let mut change = serde_json::Map::new();
        // The same repos typed another way (a space, a comma more) are saved
        // as they are: nothing left for an update's restart to wait for.
        if typed.0 != shown.0 {
            change.insert("prAutoFixAlso".into(), json!(typed.0));
        } else {
            crate::unsent::saved(&also, cx);
        }
        if typed.1 != shown.1 {
            change.insert("prAutoFixNever".into(), json!(typed.1));
        } else {
            crate::unsent::saved(&never, cx);
        }
        if !change.is_empty() {
            self.update(Value::Object(change), cx);
        }
    }

    /// The two rows under the switch; none before the boxes are made.
    pub(super) fn pr_repo_rows(&self, cx: &App) -> Vec<AnyElement> {
        let (Some(also), Some(never)) = (self.pr_repos.also.clone(), self.pr_repos.never.clone())
        else {
            return vec![];
        };
        let boxed = |id: &'static str, input: Entity<InputState>, tip: &'static str| {
            crate::highlights::tipped(div().id(id).w(px(260.)), tip)
                .child(Input::new(&input).small())
                .into_any_element()
        };
        vec![
            row(
                "Also in these repos",
                boxed("settings-pr-also-holder", also, ALSO_TIP),
                cx,
            ),
            row(
                "Never in these repos",
                boxed("settings-pr-never-holder", never, NEVER_TIP),
                cx,
            ),
        ]
    }

    /// A script's typing into the boxes, then Return (`settings` with
    /// `prAutoFixAlso` or `prAutoFixNever`).
    #[cfg(feature = "automation")]
    pub(super) fn type_pr_repos(
        &mut self,
        also: Option<&str>,
        never: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        for (input, text) in [
            (self.pr_repos.also.clone(), also),
            (self.pr_repos.never.clone(), never),
        ] {
            let Some(text) = text else { continue };
            let input = input.ok_or("Settings has no pull request repo boxes yet")?;
            input.update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
        }
        self.commit_pr_repos(cx);
        Ok(())
    }
}
