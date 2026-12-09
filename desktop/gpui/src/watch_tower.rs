//! Watch Tower: cross-project live board (Running, Needs you, Waiting) at the
//! top of Projects Home, with Board and List views.
use crate::app::Threadbear;
use crate::projects::{project_icon, ProjectSubView, WatchTowerView};
use crate::style::{self, px};
use crate::{icons, now_ms};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::collections::HashSet;
use threadbear_core::inbox::{ago, folder_name, parse_ms};
use threadbear_core::project_tasks::{thread_live, ThreadLive};
use threadbear_core::projects::Project;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WatchColumn {
    Running,
    NeedsYou,
    Waiting,
}

impl WatchColumn {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::NeedsYou => "Needs you",
            Self::Waiting => "Waiting",
        }
    }
}

#[derive(Clone)]
pub(crate) enum WatchTarget {
    Thread(String),
    Task { project_id: String, task_id: String },
}

#[derive(Clone)]
pub(crate) struct WatchItem {
    pub(crate) id: String,
    pub(crate) column: WatchColumn,
    pub(crate) title: String,
    pub(crate) ref_label: Option<String>,
    pub(crate) project: Option<Project>,
    pub(crate) branch_or_folder: String,
    pub(crate) provider: Option<String>,
    pub(crate) status_word: &'static str,
    pub(crate) updated_ms: i64,
    pub(crate) target: WatchTarget,
}

impl Threadbear {
    /// Collects active cross-project items for Watch Tower, sorted newest first.
    pub(crate) fn watch_tower_items(&self, query: Option<&str>) -> Vec<WatchItem> {
        let now = now_ms();
        let needle = query.unwrap_or("").trim().to_lowercase();
        let mut items: Vec<WatchItem> = Vec::new();
        let mut needs_thread_ids: HashSet<String> = HashSet::new();

        for thread in self.threads.values() {
            if thread.is_archived() {
                continue;
            }
            let live = thread_live(thread);
            let col = if live == ThreadLive::NeedsYou {
                needs_thread_ids.insert(thread.id.clone());
                Some((WatchColumn::NeedsYou, "Needs you"))
            } else if live == ThreadLive::Running {
                Some((WatchColumn::Running, "Working"))
            } else if thread.waiting_on_work() {
                Some((WatchColumn::Waiting, "Waiting"))
            } else {
                None
            };
            let Some((column, status_word)) = col else {
                continue;
            };
            let project = thread
                .projects
                .as_deref()
                .and_then(|list| list.first())
                .and_then(|m| self.project(&m.id))
                .cloned();
            let linked_task = project.as_ref().and_then(|p| {
                self.tasks_for(&p.id)
                    .iter()
                    .find(|t| !t.state.closed() && t.thread_ids.iter().any(|id| id == &thread.id))
            });
            let branch_or_folder = thread
                .worktree
                .as_ref()
                .and_then(|w| w["branch"].as_str())
                .filter(|b| !b.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| folder_name(&thread.cwd));
            let title = if thread.title.is_empty() {
                "Untitled".to_owned()
            } else {
                thread.title.clone()
            };
            let updated_ms = thread
                .updated_at
                .as_deref()
                .and_then(parse_ms)
                .unwrap_or(now);
            items.push(WatchItem {
                id: format!("wt-thread-{}", thread.id),
                column,
                title,
                ref_label: linked_task.map(|t| format!("#{}", t.number)),
                project,
                branch_or_folder,
                provider: Some(thread.provider.clone()),
                status_word,
                updated_ms,
                target: WatchTarget::Thread(thread.id.clone()),
            });
        }

        // Include standalone open project questions that aren't already represented
        // by a Needs-you thread.
        if self.project_tasks_on() {
            for project in &self.projects.list {
                if project.archived {
                    continue;
                }
                for task in self.tasks_for(&project.id) {
                    if !task.is_question() || task.state.closed() {
                        continue;
                    }
                    if task
                        .thread_ids
                        .iter()
                        .any(|id| needs_thread_ids.contains(id))
                    {
                        continue;
                    }
                    let updated_ms = task.created_at.as_deref().and_then(parse_ms).unwrap_or(now);
                    items.push(WatchItem {
                        id: format!("wt-task-{}", task.id),
                        column: WatchColumn::NeedsYou,
                        title: task.title.clone(),
                        ref_label: Some(format!("#{}", task.number)),
                        project: Some(project.clone()),
                        branch_or_folder: task
                            .list
                            .clone()
                            .unwrap_or_else(|| "Question".to_owned()),
                        provider: None,
                        status_word: "Question",
                        updated_ms,
                        target: WatchTarget::Task {
                            project_id: project.id.clone(),
                            task_id: task.id.clone(),
                        },
                    });
                }
            }
        }

        if !needle.is_empty() {
            items.retain(|item| {
                item.title.to_lowercase().contains(&needle)
                    || item.branch_or_folder.to_lowercase().contains(&needle)
                    || item
                        .project
                        .as_ref()
                        .is_some_and(|p| p.title.to_lowercase().contains(&needle))
                    || item
                        .ref_label
                        .as_deref()
                        .is_some_and(|r| r.to_lowercase().contains(&needle))
            });
        }

        items.sort_by_key(|a| std::cmp::Reverse(a.updated_ms));
        items
    }

    /// Active count (Running + Needs you) shown on the Watch Tower sidebar row.
    pub(crate) fn watch_tower_active_count(&self) -> usize {
        self.watch_tower_items(None)
            .into_iter()
            .filter(|i| matches!(i.column, WatchColumn::Running | WatchColumn::NeedsYou))
            .count()
    }

    /// Dump for automation specs (`watchTower`).
    #[cfg(feature = "automation")]
    pub(crate) fn watch_tower_dump(&self) -> serde_json::Value {
        let items = self.watch_tower_items(None);
        let titles = |col: WatchColumn| -> Vec<String> {
            items
                .iter()
                .filter(|i| i.column == col)
                .map(|i| i.title.clone())
                .collect()
        };
        serde_json::json!({
            "mode": match self.projects.home_mode {
                crate::projects::ProjectsHomeMode::WatchTower => "watchTower",
                crate::projects::ProjectsHomeMode::Cards => "cards",
            },
            "view": match self.projects.watch_tower_view {
                WatchTowerView::Board => "board",
                WatchTowerView::List => "list",
            },
            "running": titles(WatchColumn::Running),
            "needsYou": titles(WatchColumn::NeedsYou),
            "waiting": titles(WatchColumn::Waiting),
        })
    }

    /// Renders the Watch Tower view inside Projects Home.
    pub(crate) fn render_watch_tower(
        &mut self,
        query: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let items = self.watch_tower_items(query);
        let now = now_ms();
        let view = self.projects.watch_tower_view;
        let subbar = self.render_watch_tower_bar(items.len(), view, cx);

        if items.is_empty() {
            let msg = if query.is_some() {
                "No active runs match that."
            } else {
                "All quiet across your projects."
            };
            return v_flex()
                .w_full()
                .gap(px(14.))
                .child(subbar)
                .child(
                    div()
                        .py(px(28.))
                        .text_size(px(style::size::LABEL))
                        .text_color(style::secondary_text(cx))
                        .child(msg),
                )
                .into_any_element();
        }

        let content = match view {
            WatchTowerView::Board => self.render_watch_board(&items, now, cx),
            WatchTowerView::List => self.render_watch_list(&items, now, cx),
        };

        v_flex()
            .w_full()
            .gap(px(14.))
            .child(subbar)
            .child(content)
            .into_any_element()
    }

    fn render_watch_tower_bar(
        &self,
        total: usize,
        view: WatchTowerView,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = cx.theme().foreground;
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let selected_bg = style::primary_opacity(cx, 0.14);

        let toggle = h_flex()
            .h(px(24.))
            .p(px(2.))
            .gap(px(2.))
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.055))
            .border_1()
            .border_color(style::hairline(cx))
            .child(
                crate::highlights::tipped(
                    h_flex()
                        .id("wt-view-board")
                        .role(Role::Button)
                        .h_full()
                        .px(px(7.))
                        .gap(px(4.))
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if view == WatchTowerView::Board {
                            fg
                        } else {
                            secondary
                        })
                        .when(view == WatchTowerView::Board, |el| el.bg(selected_bg))
                        .child(icons::symbol("square.grid.2x2").with_size(px(11.)))
                        .child("Board"),
                    "Show Watch Tower as columns",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.projects.watch_tower_view = WatchTowerView::Board;
                    cx.notify();
                })),
            )
            .child(
                crate::highlights::tipped(
                    h_flex()
                        .id("wt-view-list")
                        .role(Role::Button)
                        .h_full()
                        .px(px(7.))
                        .gap(px(4.))
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if view == WatchTowerView::List {
                            fg
                        } else {
                            secondary
                        })
                        .when(view == WatchTowerView::List, |el| el.bg(selected_bg))
                        .child(icons::symbol("list.bullet").with_size(px(11.)))
                        .child("List"),
                    "Show Watch Tower as a list",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.projects.watch_tower_view = WatchTowerView::List;
                    cx.notify();
                })),
            );

        h_flex()
            .w_full()
            .items_center()
            .gap(px(10.))
            .child(
                div()
                    .text_size(px(style::size::SMALL))
                    .text_color(faint)
                    .child(format!(
                        "{total} active {}",
                        if total == 1 { "item" } else { "items" }
                    )),
            )
            .child(div().flex_1())
            .child(toggle)
            .into_any_element()
    }

    fn render_watch_board(
        &self,
        items: &[WatchItem],
        now: i64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut grid = h_flex().w_full().items_start().gap(px(14.));
        for col in [
            WatchColumn::Running,
            WatchColumn::NeedsYou,
            WatchColumn::Waiting,
        ] {
            let col_items: Vec<&WatchItem> = items.iter().filter(|i| i.column == col).collect();
            let dot_color = column_color(col, cx);
            let mut column = v_flex()
                .flex_1()
                .min_w(px(220.))
                .gap(px(9.))
                .p(px(10.))
                .rounded(px(10.))
                .bg(style::primary_opacity(cx, 0.025))
                .border_1()
                .border_color(style::hairline(cx))
                .child(
                    h_flex()
                        .gap(px(7.))
                        .items_center()
                        .pb(px(4.))
                        .border_b_1()
                        .border_color(style::hairline(cx))
                        .child(div().size(px(7.)).rounded_full().bg(dot_color))
                        .child(
                            div()
                                .text_size(px(style::size::LABEL))
                                .font_semibold()
                                .child(col.title()),
                        )
                        .child(
                            div()
                                .text_size(px(style::size::SMALL))
                                .text_color(style::faint_text(cx))
                                .child(col_items.len().to_string()),
                        ),
                );
            for item in col_items {
                column = column.child(self.render_watch_card(item, now, cx));
            }
            grid = grid.child(column);
        }
        div()
            .id("watch-tower-board-scroll")
            .w_full()
            .overflow_x_scroll()
            .child(grid)
            .into_any_element()
    }

    fn render_watch_card(&self, item: &WatchItem, now: i64, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let status_color = column_color(item.column, cx);
        let target = item.target.clone();
        let proj_title = item
            .project
            .as_ref()
            .map(|p| p.title.clone())
            .unwrap_or_else(|| "Unfiled".to_owned());

        crate::highlights::tipped(
            v_flex()
                .id(SharedString::from(item.id.clone()))
                .role(Role::Button)
                .w_full()
                .gap(px(7.))
                .p(px(11.))
                .rounded(px(8.))
                .bg(style::card_background(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(
                    h_flex()
                        .w_full()
                        .gap(px(6.))
                        .items_center()
                        .when_some(item.ref_label.clone(), |el, r| {
                            el.child(
                                div()
                                    .flex_none()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(faint)
                                    .child(r),
                            )
                        })
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(style::size::LABEL))
                                .font_medium()
                                .child(item.title.clone()),
                        )
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(style::size::SMALL))
                                .text_color(status_color)
                                .child(item.status_word),
                        ),
                )
                .child(
                    h_flex()
                        .w_full()
                        .gap(px(7.))
                        .items_center()
                        .text_size(px(style::size::SMALL))
                        .text_color(secondary)
                        .when_some(item.project.as_ref(), |el, p| {
                            el.child(project_icon(Some(p), "", 13., cx))
                        })
                        .child(div().min_w_0().truncate().child(proj_title))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_color(faint)
                                .child(item.branch_or_folder.clone()),
                        )
                        .child(div().flex_1())
                        .when_some(item.provider.as_deref(), |el, prov| {
                            el.child(
                                icons::provider_mark(prov)
                                    .with_size(px(11.))
                                    .text_color(faint),
                            )
                        })
                        .child(
                            div()
                                .flex_none()
                                .text_color(faint)
                                .child(ago(item.updated_ms, now)),
                        ),
                ),
            format!("Open {}", item.title),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open_watch_target(&target, window, cx);
        }))
        .into_any_element()
    }

    fn render_watch_list(
        &self,
        items: &[WatchItem],
        now: i64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let mut list = v_flex().w_full().gap(px(14.));
        for col in [
            WatchColumn::NeedsYou,
            WatchColumn::Running,
            WatchColumn::Waiting,
        ] {
            let group: Vec<&WatchItem> = items.iter().filter(|i| i.column == col).collect();
            if group.is_empty() {
                continue;
            }
            let dot_color = column_color(col, cx);
            let mut section = v_flex().w_full().child(
                h_flex()
                    .gap(px(6.))
                    .items_center()
                    .pb(px(6.))
                    .border_b_1()
                    .border_color(style::hairline(cx))
                    .child(div().size(px(7.)).rounded_full().bg(dot_color))
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .font_semibold()
                            .text_color(secondary)
                            .child(col.title()),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .text_color(faint)
                            .child(group.len().to_string()),
                    ),
            );
            for item in group {
                let target = item.target.clone();
                let proj_title = item
                    .project
                    .as_ref()
                    .map(|p| p.title.clone())
                    .unwrap_or_else(|| "Unfiled".to_owned());
                section = section.child(
                    crate::highlights::tipped(
                        h_flex()
                            .id(SharedString::from(format!("wt-list-{}", item.id)))
                            .role(Role::Button)
                            .w_full()
                            .gap(px(10.))
                            .items_center()
                            .px(px(8.))
                            .py(px(8.))
                            .rounded(px(5.))
                            .border_b_1()
                            .border_color(style::primary_opacity(cx, 0.035))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .child(
                                h_flex()
                                    .flex_none()
                                    .w(px(130.))
                                    .gap(px(6.))
                                    .items_center()
                                    .when_some(item.project.as_ref(), |el, p| {
                                        el.child(project_icon(Some(p), "", 14., cx))
                                    })
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(style::size::SMALL))
                                            .text_color(secondary)
                                            .child(proj_title),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(style::size::LABEL))
                                    .child(item.title.clone()),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .max_w(px(150.))
                                    .truncate()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(faint)
                                    .child(item.branch_or_folder.clone()),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(dot_color)
                                    .child(item.status_word),
                            )
                            .child(
                                div()
                                    .flex_none()
                                    .w(px(44.))
                                    .text_right()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(faint)
                                    .child(ago(item.updated_ms, now)),
                            ),
                        format!("Open {}", item.title),
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.open_watch_target(&target, window, cx);
                        },
                    )),
                );
            }
            list = list.child(section);
        }
        list.into_any_element()
    }

    fn open_watch_target(
        &mut self,
        target: &WatchTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match target {
            WatchTarget::Thread(id) => self.open_thread_from_page(id.clone(), window, cx),
            WatchTarget::Task {
                project_id,
                task_id,
            } => {
                self.open_project_subview(project_id, ProjectSubView::Tasks(None), cx);
                self.select_project_task(project_id, Some(task_id.clone()), cx);
            }
        }
    }
}

fn column_color(col: WatchColumn, cx: &App) -> Hsla {
    match col {
        WatchColumn::Running => style::status_progress(cx),
        WatchColumn::NeedsYou => style::needs_you(cx),
        WatchColumn::Waiting => style::secondary_text(cx),
    }
}
