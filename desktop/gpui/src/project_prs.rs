//! Per-project Pull Requests list (`github.repoPrs`), opening each PR in
//! Threadbear's existing PR dock panel (`pr_view.rs`).
use crate::app::Threadbear;
use crate::projects::project_icon;
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::{call, icons, now_ms};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::projects::Project;
use threadbear_core::pull_requests::{decode_repo_prs, PrState, RepoPr};
use threadbear_core::thread_mentions::KnownPr;

/// GitHub's merged purple (matches `pr_view.rs`).
const MERGED: u32 = 0xa371f7;

/// Freshness window before auto-reloading when switching back to Pull Requests.
const PRS_FRESH_MS: i64 = 45_000;

#[derive(Clone, Debug)]
pub(crate) enum ProjectPrsLoad {
    Loading,
    Ready {
        prs: Vec<RepoPr>,
        repos: Vec<String>,
        loaded_at: i64,
        refreshing: bool,
        error: Option<String>,
    },
    Failed(String),
}

impl Threadbear {
    /// Cached open PR count for a project, once loaded.
    pub(crate) fn project_open_pr_count(&self, project_id: &str) -> Option<usize> {
        let ProjectPrsLoad::Ready { prs, .. } = self.projects.prs.get(project_id)? else {
            return None;
        };
        let open = prs
            .iter()
            .filter(|pr| matches!(pr.state, PrState::Open | PrState::Draft))
            .count();
        Some(open)
    }

    /// The pull requests the # menu can offer in `thread`'s message box:
    /// the pane's, and the lists of any project opened.
    pub(crate) fn known_prs(
        &self,
        thread: Option<&str>,
        linked: &[String],
        cx: &App,
    ) -> Vec<KnownPr> {
        let listed: Vec<&RepoPr> = self
            .projects
            .prs
            .values()
            .filter_map(|load| match load {
                ProjectPrsLoad::Ready { prs, .. } => Some(prs),
                _ => None,
            })
            .flatten()
            .collect();
        self.side.read(cx).known_prs(thread, linked, &listed)
    }

    /// Loads open (or all) PRs across a project's folders via `github.repoPrs`.
    pub(crate) fn load_project_prs(
        &mut self,
        project_id: &str,
        force: bool,
        cx: &mut Context<Self>,
    ) {
        if !self.connected() {
            return;
        }
        let Some(project) = self.project(project_id).cloned() else {
            return;
        };
        if project.folders.is_empty() {
            self.projects.prs.insert(
                project_id.to_owned(),
                ProjectPrsLoad::Ready {
                    prs: Vec::new(),
                    repos: Vec::new(),
                    loaded_at: now_ms(),
                    refreshing: false,
                    error: None,
                },
            );
            cx.notify();
            return;
        }
        let now = now_ms();
        if !force {
            if let Some(ProjectPrsLoad::Ready {
                loaded_at,
                refreshing,
                ..
            }) = self.projects.prs.get(project_id)
            {
                if *refreshing || now - *loaded_at < PRS_FRESH_MS {
                    return;
                }
            }
            if matches!(
                self.projects.prs.get(project_id),
                Some(ProjectPrsLoad::Loading)
            ) {
                return;
            }
        }
        match self.projects.prs.get_mut(project_id) {
            Some(ProjectPrsLoad::Ready { refreshing, .. }) => *refreshing = true,
            _ => {
                self.projects
                    .prs
                    .insert(project_id.to_owned(), ProjectPrsLoad::Loading);
            }
        }
        self.projects.prs_generation += 1;
        let gen = self.projects.prs_generation;
        let pid = project_id.to_owned();
        let show_all = self.projects.prs_all.contains(project_id);
        let state = if show_all { "all" } else { "open" };
        let client = self.client.clone();
        let folders = project.folders;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = call(
                client,
                "github.repoPrs",
                json!({ "folders": folders, "state": state, "force": force }),
            )
            .await;
            this.update(cx, |this, cx| {
                if this.projects.prs_generation != gen {
                    return;
                }
                match res {
                    Ok(v) => {
                        let prs = decode_repo_prs(&v["prs"]);
                        let repos: Vec<String> = v["repos"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|x| x.as_str().map(str::to_owned))
                            .collect();
                        let error = v["error"].as_str().map(str::to_owned);
                        this.projects.prs.insert(
                            pid,
                            ProjectPrsLoad::Ready {
                                prs,
                                repos,
                                loaded_at: now_ms(),
                                refreshing: false,
                                error,
                            },
                        );
                    }
                    Err(err) => {
                        this.projects
                            .prs
                            .insert(pid, ProjectPrsLoad::Failed(err.message));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn set_project_prs_all(
        &mut self,
        project_id: &str,
        all: bool,
        cx: &mut Context<Self>,
    ) {
        let changed = if all {
            self.projects.prs_all.insert(project_id.to_owned())
        } else {
            self.projects.prs_all.remove(project_id)
        };
        if changed {
            self.load_project_prs(project_id, true, cx);
        }
    }

    /// Full-width Pull Requests view for a project.
    pub(crate) fn render_project_prs_view(
        &mut self,
        project: &Project,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let load = self.projects.prs.get(&project.id).cloned();
        if load.is_none() {
            self.load_project_prs(&project.id, false, cx);
        }
        let refreshing = matches!(
            load,
            Some(ProjectPrsLoad::Loading)
                | Some(ProjectPrsLoad::Ready {
                    refreshing: true,
                    ..
                })
        );
        let header = self.render_prs_header(project, refreshing, cx);
        let body = self.render_prs_body(project, load, cx);

        div()
            .id(SharedString::from(format!("project-prs-{}", project.id)))
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.projects.prs_scroll)
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(1040.))
                    .mx_auto()
                    .px(px(28.))
                    .py(px(22.))
                    .gap(px(14.))
                    .child(header)
                    .child(body),
            )
            .into_any_element()
    }

    fn render_prs_header(
        &self,
        project: &Project,
        refreshing: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = cx.theme().foreground;
        let secondary = style::secondary_text(cx);
        let selected_bg = style::primary_opacity(cx, 0.14);
        let hover = style::hover_fill(cx);
        let show_all = self.projects.prs_all.contains(&project.id);
        let pid_open = project.id.clone();
        let pid_all = project.id.clone();
        let pid_refresh = project.id.clone();

        let toggle = h_flex()
            .h(px(26.))
            .p(px(2.))
            .gap(px(2.))
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.055))
            .border_1()
            .border_color(style::hairline(cx))
            .child(
                crate::highlights::tipped(
                    div()
                        .id("project-prs-open")
                        .role(Role::Button)
                        .h_full()
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if !show_all { fg } else { secondary })
                        .when(!show_all, |el| el.bg(selected_bg))
                        .child("Open"),
                    "Show open pull requests",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.set_project_prs_all(&pid_open, false, cx);
                })),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id("project-prs-all")
                        .role(Role::Button)
                        .h_full()
                        .px(px(8.))
                        .flex()
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if show_all { fg } else { secondary })
                        .when(show_all, |el| el.bg(selected_bg))
                        .child("All"),
                    "Show open, merged and closed pull requests",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.set_project_prs_all(&pid_all, true, cx);
                })),
            );

        let refresh_icon: AnyElement = if refreshing {
            Spinner::new()
                .icon(gpui_kit::assets::IconName::LoaderCircle)
                .color(secondary)
                .with_size(px(12.))
                .into_any_element()
        } else {
            icons::symbol("arrow.clockwise")
                .with_size(px(12.))
                .text_color(secondary)
                .into_any_element()
        };

        let refresh_btn = crate::highlights::tipped(
            div()
                .id("project-prs-refresh")
                .role(Role::Button)
                .size(px(26.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .border_1()
                .border_color(style::hairline(cx))
                .bg(style::button_fill(cx))
                .when(!refreshing, |s| {
                    s.cursor_pointer().hover(move |s| s.bg(hover))
                })
                .child(refresh_icon),
            "Refresh pull requests from GitHub",
        )
        .when(!refreshing, |s| {
            s.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.load_project_prs(&pid_refresh, true, cx);
            }))
        });

        h_flex()
            .w_full()
            .items_center()
            .gap(px(10.))
            .pb(px(10.))
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(project_icon(Some(project), "", 22., cx))
            .child(
                div()
                    .text_size(px(18.))
                    .font_semibold()
                    .child(format!("{} · Pull Requests", project.title)),
            )
            .child(div().flex_1())
            .child(toggle)
            .child(refresh_btn)
            .into_any_element()
    }

    fn render_prs_body(
        &self,
        project: &Project,
        load: Option<ProjectPrsLoad>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        match load {
            None | Some(ProjectPrsLoad::Loading) => h_flex()
                .py(px(18.))
                .gap(px(8.))
                .items_center()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child(
                    Spinner::new()
                        .icon(gpui_kit::assets::IconName::LoaderCircle)
                        .color(secondary)
                        .with_size(px(14.)),
                )
                .child("Loading pull requests…")
                .into_any_element(),
            Some(ProjectPrsLoad::Failed(err)) => div()
                .py(px(14.))
                .text_size(px(style::size::LABEL))
                .text_color(style::removed_text(cx))
                .child(err)
                .into_any_element(),
            Some(ProjectPrsLoad::Ready {
                prs, repos, error, ..
            }) => {
                if let Some(err) = error.filter(|_| prs.is_empty()) {
                    return div()
                        .py(px(14.))
                        .text_size(px(style::size::LABEL))
                        .text_color(style::removed_text(cx))
                        .child(err)
                        .into_any_element();
                }
                if repos.is_empty() {
                    return div()
                        .py(px(14.))
                        .text_size(px(style::size::LABEL))
                        .text_color(faint)
                        .child("No GitHub repositories found in this project's folders.")
                        .into_any_element();
                }
                if prs.is_empty() {
                    let msg = if self.projects.prs_all.contains(&project.id) {
                        "No pull requests found."
                    } else {
                        "No open pull requests."
                    };
                    return div()
                        .py(px(14.))
                        .text_size(px(style::size::LABEL))
                        .text_color(faint)
                        .child(msg)
                        .into_any_element();
                }
                let multi_repo = repos.len() > 1;
                let cwd = project.folders.first().cloned();
                let now = now_ms();
                let mut list = v_flex().w_full();
                for (i, pr) in prs.iter().enumerate() {
                    list = list.child(self.render_pr_row(i, pr, multi_repo, cwd.clone(), now, cx));
                }
                list.into_any_element()
            }
        }
    }

    fn render_pr_row(
        &self,
        index: usize,
        pr: &RepoPr,
        multi_repo: bool,
        cwd: Option<String>,
        now: i64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let state_color = match pr.state {
            PrState::Open => style::added_text(cx),
            PrState::Draft => faint,
            PrState::Merged => rgb(MERGED).into(),
            PrState::Closed => style::removed_text(cx),
        };
        let ci_badge = match pr.ci.as_str() {
            "passed" => Some(("CI ✓", style::added_text(cx))),
            "failed" => Some(("CI ✗", style::removed_text(cx))),
            "pending" => Some(("CI …", style::needs_you_text(cx))),
            _ => None,
        };
        let review_badge = match pr.review.as_str() {
            "approved" => Some(("Approved", style::added_text(cx))),
            "changes" => Some(("Changes", style::removed_text(cx))),
            _ => None,
        };
        let url = pr.url.clone();
        let ref_label = if multi_repo {
            format!("{}#{}", pr.repo, pr.number)
        } else {
            format!("#{}", pr.number)
        };
        let branch = if !pr.head.is_empty() && !pr.base.is_empty() {
            format!("{} → {}", pr.head, pr.base)
        } else {
            pr.head.clone()
        };

        crate::highlights::tipped(
            h_flex()
                .id(("project-pr-row", index))
                .role(Role::Button)
                .w_full()
                .gap(px(10.))
                .items_center()
                .px(px(10.))
                .py(px(10.))
                .rounded(px(6.))
                .border_b_1()
                .border_color(style::primary_opacity(cx, 0.04))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(
                    h_flex()
                        .flex_none()
                        .w(px(60.))
                        .gap(px(5.))
                        .items_center()
                        .child(
                            icons::symbol("arrow.triangle.pull")
                                .with_size(px(12.))
                                .text_color(state_color),
                        )
                        .child(
                            div()
                                .text_size(px(style::size::SMALL))
                                .text_color(state_color)
                                .child(pr.state.words()),
                        ),
                )
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .gap(px(3.))
                        .child(
                            h_flex()
                                .gap(px(6.))
                                .items_baseline()
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(style::size::LABEL))
                                        .font_medium()
                                        .child(pr.title.clone()),
                                )
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(px(style::size::SMALL))
                                        .text_color(faint)
                                        .child(ref_label),
                                ),
                        )
                        .child(
                            h_flex()
                                .gap(px(8.))
                                .items_center()
                                .text_size(px(style::size::SMALL))
                                .text_color(faint)
                                .when(!branch.is_empty(), |el| {
                                    el.child(div().min_w_0().truncate().child(branch))
                                })
                                .when(!pr.author.is_empty(), |el| el.child(pr.author.clone())),
                        ),
                )
                .when(pr.additions > 0 || pr.deletions > 0, |el| {
                    el.child(
                        h_flex()
                            .flex_none()
                            .gap(px(4.))
                            .text_size(px(style::size::SMALL))
                            .child(
                                div()
                                    .text_color(style::added_text(cx))
                                    .child(format!("+{}", pr.additions)),
                            )
                            .child(
                                div()
                                    .text_color(style::removed_text(cx))
                                    .child(format!("-{}", pr.deletions)),
                            ),
                    )
                })
                .when_some(review_badge, |el, (text, color)| {
                    el.child(
                        div()
                            .flex_none()
                            .text_size(px(style::size::SMALL))
                            .text_color(color)
                            .child(text),
                    )
                })
                .when_some(ci_badge, |el, (text, color)| {
                    el.child(
                        div()
                            .flex_none()
                            .text_size(px(style::size::SMALL))
                            .text_color(color)
                            .child(text),
                    )
                })
                .when_some(pr.ago(now), |el, ago| {
                    el.child(
                        div()
                            .flex_none()
                            .text_size(px(style::size::SMALL))
                            .text_color(secondary)
                            .child(ago),
                    )
                }),
            format!("Open pull request #{}", pr.number),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.open_pr_panel(&url, cwd.clone(), cx);
        }))
        .into_any_element()
    }
}
