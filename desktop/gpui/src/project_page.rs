// A project's page, in the main panel in place of a thread (a port of the
// Swift app's ProjectPage): its icon and title, who made it and when, New
// Thread; then its parts, goals, state, task board, notes, folders, threads
// and the patches its folders give them. The title is edited in place; goals,
// state and notes with Edit, in a box with Save and Cancel. Archive, parts,
// merge and delete are in the bar's ... menu.
use crate::app::Threadbear;
use crate::projects::{project_icon, ProjectAction, ProjectSubView};
use crate::sidebar::{MenuAction, MenuRow};
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::{icons, now_ms};
use gpui_kit::component::input::{Input, Textarea};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::highlights::patches::{gives, source_name};
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::new_thread::abbreviate_home;
use threadbear_core::projects::{self as rules, Project, TextField};
use threadbear_core::sidebar::local_now;

/// The page's column (`ProjectPage`'s maxWidth).
const PAGE_WIDTH: f32 = 720.;

impl Threadbear {
    /// The open project's page, or nothing if it's gone.
    pub(crate) fn render_project_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(project) = self.open_project().cloned() else {
            return div().into_any_element();
        };
        match self.projects.subview {
            ProjectSubView::PullRequests => return self.render_project_prs_view(&project, cx),
            ProjectSubView::Tasks(_) if self.project_tasks_on() => {
                return self.render_project_tasks_workspace(&project.id, window, cx);
            }
            ProjectSubView::Threads => {
                let threads: Vec<ThreadSummary> =
                    rules::threads_in(&project.id, self.threads.values().map(|t| &**t))
                        .into_iter()
                        .cloned()
                        .collect();
                return self.render_project_threads_view(&project, &threads, cx);
            }
            ProjectSubView::Home => {
                if let Some(coordinator) = self.coordinator_for_project(&project.id).cloned() {
                    return self.render_coordinator_home(&project, &coordinator, window, cx);
                }
            }
            ProjectSubView::Brief | ProjectSubView::Tasks(_) => {}
        }
        let threads: Vec<ThreadSummary> =
            rules::threads_in(&project.id, self.threads.values().map(|t| &**t))
                .into_iter()
                .cloned()
                .collect();
        let header = self.render_page_header(&project, threads.len(), window, cx);
        let mut column = v_flex().w_full().gap(px(30.)).child(header);
        if let Some(add) = self.render_add_coordinator(&project, window, cx) {
            column = column.child(add);
        }
        column = column
            .child(self.render_text_section(&project, TextField::Goals, window, cx))
            .child(self.render_text_section(&project, TextField::State, window, cx));
        if self.project_tasks_on() {
            column = column.child(self.render_project_tasks_section(&project.id, window, cx));
        }
        column = column
            .child(self.render_text_section(&project, TextField::Notes, window, cx))
            .child(self.render_folders_section(&project, cx))
            .child(self.render_threads_section(&project, &threads, cx))
            .child(self.render_patches_section(&project, &threads, cx));
        let scroller = self.project_page_scroller(&project, column);
        if !self.project_tasks_on() {
            return scroller;
        }
        let key_pid = project.id.clone();
        div()
            .id(SharedString::from(format!("project-stage-{}", project.id)))
            .size_full()
            .overflow_hidden()
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, _, cx| {
                this.handle_project_task_key(&key_pid, ev, cx);
            }))
            .child(scroller)
            .into_any_element()
    }

    /// Categorized full-width Threads view opened from a project's sidebar tree:
    /// Needs you, Running, Inbox, Hibernating, and folded Archived (25 at a time).
    fn render_project_threads_view(
        &mut self,
        project: &Project,
        threads: &[ThreadSummary],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let now = now_ms();
        let clock = local_now();
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let mut needs_you: Vec<&ThreadSummary> = Vec::new();
        let mut running: Vec<&ThreadSummary> = Vec::new();
        let mut inbox: Vec<&ThreadSummary> = Vec::new();
        let mut hibernating: Vec<&ThreadSummary> = Vec::new();
        let mut archived: Vec<&ThreadSummary> = Vec::new();

        for t in threads {
            if t.is_archived() {
                archived.push(t);
            } else if t.on_card() || t.waiting_on_mike() || t.review_waiting() {
                needs_you.push(t);
            } else if t.busy() || t.working_in_background() {
                running.push(t);
            } else if t.snoozed(now) {
                hibernating.push(t);
            } else {
                inbox.push(t);
            }
        }
        let open_count = threads.len().saturating_sub(archived.len());
        let new_id = project.id.clone();
        let header = h_flex()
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
                    .child(format!("{} · Threads", project.title)),
            )
            .child(
                div()
                    .text_size(px(style::size::SMALL))
                    .text_color(faint)
                    .child(format!("{open_count} open")),
            )
            .child(div().flex_1())
            .child(quiet_button(
                "project-threads-new",
                "New thread…",
                "Start a thread in this project",
                true,
                cx,
                cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.new_thread_in_project(&new_id, cx)
                }),
            ));

        let mut body = v_flex().w_full().gap(px(18.));
        let open_groups: [(&'static str, Hsla, &[&ThreadSummary]); 4] = [
            ("Needs you", style::needs_you(cx), &needs_you),
            ("Running", style::status_progress(cx), &running),
            ("Inbox", secondary, &inbox),
            ("Hibernating", faint, &hibernating),
        ];
        for (heading, dot, list) in open_groups {
            if list.is_empty() {
                continue;
            }
            let mut section = v_flex().w_full().child(
                h_flex()
                    .gap(px(7.))
                    .items_center()
                    .pb(px(6.))
                    .border_b_1()
                    .border_color(style::hairline(cx))
                    .child(div().size(px(7.)).rounded_full().bg(dot))
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .font_semibold()
                            .text_color(secondary)
                            .child(heading),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .text_color(faint)
                            .child(list.len().to_string()),
                    ),
            );
            for t in list {
                section = section.child(self.render_project_thread_row(project, t, &clock, cx));
            }
            body = body.child(section);
        }

        if open_count == 0 && archived.is_empty() {
            body = body.child(
                div()
                    .py(px(14.))
                    .text_size(px(style::size::LABEL))
                    .text_color(faint)
                    .child("No threads in this project yet."),
            );
        }

        if !archived.is_empty() {
            body = body.child(self.render_project_threads_archived(project, &archived, &clock, cx));
        }

        div()
            .id(SharedString::from(format!(
                "project-threads-{}",
                project.id
            )))
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.projects.threads_scroll)
            .child(
                v_flex()
                    .w_full()
                    .max_w(px(960.))
                    .mx_auto()
                    .px(px(28.))
                    .py(px(22.))
                    .gap(px(16.))
                    .child(header)
                    .child(body),
            )
            .into_any_element()
    }

    fn render_project_threads_archived(
        &self,
        project: &Project,
        archived: &[&ThreadSummary],
        clock: &threadbear_core::chrono::DateTime<threadbear_core::chrono::Local>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let shown = self
            .projects
            .threads_archived_shown
            .get(&project.id)
            .copied()
            .unwrap_or(0);
        let pid_toggle = project.id.clone();
        let pid_more = project.id.clone();
        let archived_len = archived.len();
        let mut arch_sec = v_flex().w_full().child(
            crate::highlights::tipped(
                h_flex()
                    .id(SharedString::from(format!(
                        "project-threads-archived-{}",
                        project.id
                    )))
                    .role(Role::Button)
                    .gap(px(7.))
                    .items_center()
                    .pb(px(6.))
                    .border_b_1()
                    .border_color(style::hairline(cx))
                    .cursor_pointer()
                    .child(
                        icons::symbol("archivebox")
                            .with_size(px(11.))
                            .text_color(faint),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .font_semibold()
                            .text_color(secondary)
                            .child("Archived"),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .text_color(faint)
                            .child(archived_len.to_string()),
                    )
                    .child(
                        icons::symbol(if shown > 0 {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(10.))
                        .text_color(faint),
                    ),
                if shown > 0 {
                    "Hide archived threads"
                } else {
                    "Show archived threads"
                },
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                let cur = this
                    .projects
                    .threads_archived_shown
                    .get(&pid_toggle)
                    .copied()
                    .unwrap_or(0);
                if cur > 0 {
                    this.projects.threads_archived_shown.remove(&pid_toggle);
                } else {
                    this.projects
                        .threads_archived_shown
                        .insert(pid_toggle.clone(), 25);
                }
                cx.notify();
            })),
        );
        for t in archived.iter().take(shown) {
            arch_sec = arch_sec.child(self.render_project_thread_row(project, t, clock, cx));
        }
        if shown > 0 && archived_len > shown {
            let more = 25usize.min(archived_len - shown);
            arch_sec = arch_sec.child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!(
                            "project-threads-more-{}",
                            project.id
                        )))
                        .role(Role::Button)
                        .mt(px(4.))
                        .px(px(8.))
                        .py(px(5.))
                        .rounded(px(5.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::SMALL))
                        .text_color(secondary)
                        .child(format!("Show {more} more")),
                    "Show more archived threads",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    let entry = this
                        .projects
                        .threads_archived_shown
                        .entry(pid_more.clone())
                        .or_insert(25);
                    *entry += 25;
                    cx.notify();
                })),
            );
        }
        arch_sec.into_any_element()
    }

    fn render_project_thread_row(
        &self,
        project: &Project,
        t: &ThreadSummary,
        clock: &threadbear_core::chrono::DateTime<threadbear_core::chrono::Local>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (faint, secondary) = (style::faint_text(cx), style::secondary_text(cx));
        let key = format!("thread:{}", t.id);
        let hovering = self.projects.hovered.as_deref() == Some(key.as_str());
        let membership = t
            .projects
            .iter()
            .flatten()
            .find(|m| m.id == project.id)
            .cloned();
        let tip = membership.as_ref().map(rules::put_here_by).unwrap_or("");
        let (open_id, menu_thread) = (t.id.clone(), t.id.clone());
        let (project_id, project_title, pinned) = (
            project.id.clone(),
            project.title.clone(),
            membership.as_ref().is_some_and(|m| m.pinned),
        );
        crate::highlights::tipped(
            h_flex()
                .id(SharedString::from(format!("project-thread-{}", t.id)))
                .w_full()
                .items_baseline()
                .gap(px(8.))
                .px(px(8.))
                .mx(px(-8.))
                .py(px(6.))
                .rounded(px(6.))
                .cursor_pointer()
                .when(hovering, |s| s.bg(style::sidebar_hover(cx))),
            tip,
        )
        .on_hover(self.page_hover(key, cx))
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open_thread_from_page(open_id.clone(), window, cx)
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                let thread = menu_thread.clone();
                let mut rows = vec![MenuRow::item(
                    "Open",
                    "arrow.right.circle",
                    MenuAction::Project(ProjectAction::OpenThread(thread.clone())),
                )];
                if !pinned {
                    rows.push(MenuRow::item(
                        format!("Keep it in {project_title}"),
                        "pin",
                        MenuAction::ThreadProject {
                            thread: thread.clone(),
                            add: Some(project_id.clone()),
                            remove: None,
                        },
                    ));
                }
                rows.push(MenuRow::item(
                    format!("Take it out of {project_title}"),
                    "minus.circle",
                    MenuAction::ThreadProject {
                        thread: thread.clone(),
                        add: None,
                        remove: Some(project_id.clone()),
                    },
                ));
                this.open_menu(Some(thread), rows, ev.position, false, window, cx);
            }),
        )
        .child(
            div()
                .flex_shrink(1.)
                .min_w_0()
                .truncate()
                .text_size(px(style::size::LABEL))
                .line_height(px(16.))
                .text_color(if t.is_archived() {
                    secondary
                } else {
                    cx.theme().foreground
                })
                .child(if t.title.is_empty() {
                    "Untitled".to_owned()
                } else {
                    t.title.clone()
                }),
        )
        .child(
            div()
                .flex_shrink(1.)
                .min_w_0()
                .truncate()
                .text_size(px(style::size::DETAIL))
                .line_height(px(15.))
                .text_color(faint)
                .child(threadbear_core::inbox::folder_name(&t.cwd)),
        )
        .child(div().flex_1())
        .child(
            div()
                .flex_none()
                .text_size(px(style::size::DETAIL))
                .line_height(px(15.))
                .text_color(faint)
                .child(rules::thread_meta(t, clock)),
        )
        .into_any_element()
    }

    /// The page's column in its scroll view, centred.
    fn project_page_scroller(&self, project: &Project, column: Div) -> AnyElement {
        let col_width = if self.project_tasks_on() {
            920.
        } else {
            PAGE_WIDTH
        };
        div()
            .id(SharedString::from(format!("project-page-{}", project.id)))
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.projects.page_scroll)
            .child(
                h_flex().w_full().justify_center().child(
                    v_flex()
                        .w_full()
                        .max_w(px(col_width + 64.))
                        .px(px(32.))
                        .pt(px(28.))
                        .pb(px(48.))
                        .child(column),
                ),
            )
            .into_any_element()
    }

    /// The icon (a menu to choose another), the title, who made it and
    /// whose part it is, and New Thread.
    fn render_page_header(
        &mut self,
        project: &Project,
        threads: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let title = self.project_title_field(project, window, cx);
        let made = rules::made_by(project, threads, &local_now());
        let byline = h_flex()
            .gap(px(6.))
            .items_center()
            .text_size(px(style::size::LABEL))
            .line_height(px(16.))
            .child(div().text_color(faint).child(made));
        let id = project.id.clone();
        // As tall as the Swift field (27), so who made it sits where it does,
        // and 2 up: AppKit's field puts its text that much nearer its top.
        let title_box = div()
            .w_full()
            .mt(px(-2.))
            .text_size(px(24.))
            .line_height(px(27.))
            .font_semibold()
            // Escape puts it back as it was.
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" {
                    this.revert_project_title(window, cx);
                    cx.stop_propagation();
                }
            }))
            .child(
                crate::highlights::tipped_as(
                    div().id("project-title"),
                    "The project's name",
                    gpui_kit::Role::GenericContainer,
                )
                .child(
                    Input::new(&title)
                        .appearance(false)
                        .pl(px(0.))
                        .h(px(27.))
                        .text_size(px(24.))
                        .font_semibold(),
                ),
            );
        h_flex()
            .w_full()
            .items_center()
            .gap(px(14.))
            .child(self.render_page_icon(project, cx))
            .child(v_flex().flex_1().min_w_0().gap(px(4.)).child(title_box).child(byline))
            .child(large_push_button("project-new-thread", "square.and.pencil", "New Thread", "Start a thread in this project, in its folder, with its goals from the first message", cx, cx.listener(move |this, _: &ClickEvent, _, cx| this.new_thread_in_project(&id, cx))))
            .into_any_element()
    }

    /// `IconButton`: the project's icon, big, with a menu to choose another or
    /// go back to the librarian's. Its tooltip says where it came from; it
    /// spins while a new one's on its way.
    fn render_page_icon(&mut self, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let id = project.id.clone();
        let busy = self.projects.busy.contains(&format!("icon:{id}"));
        let tip = rules::icon_help(project, &crate::files::home_dir());
        let mut rows = vec![MenuRow::item(
            "Choose a Picture…",
            "photo",
            MenuAction::Project(ProjectAction::ChooseIcon(id.clone())),
        )];
        if project.icon.as_ref().is_some_and(|i| i.is_chosen()) {
            rows.push(MenuRow::item(
                "Use the Librarian's Icon",
                "books.vertical",
                MenuAction::Project(ProjectAction::AutomaticIcon(id.clone())),
            ));
        }
        if project.icon.as_ref().is_some_and(|i| i.from.is_some()) {
            rows.push(MenuRow::separator());
            rows.push(MenuRow::item(
                "Show Original in Finder",
                "folder",
                MenuAction::Project(ProjectAction::RevealIcon(id)),
            ));
        }
        let face: AnyElement = if busy {
            div()
                .size(px(44.))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    Spinner::new()
                        .icon(gpui_kit::assets::IconName::LoaderCircle)
                        .color(style::secondary_text(cx))
                        .with_size(px(16.)),
                )
                .into_any_element()
        } else {
            project_icon(Some(project), "", 44., cx)
        };
        crate::highlights::tipped(
            div()
                .id("project-icon")
                .flex_none()
                .cursor_pointer()
                .hover(|s| s.opacity(0.8)),
            tip,
        )
        .when(!busy, |s| {
            s.on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let at = ev.position();
                this.open_menu(
                    None,
                    rows.clone(),
                    point(at.x, at.y + px(14.)),
                    false,
                    window,
                    cx,
                );
            }))
        })
        .child(face)
        .into_any_element()
    }

    /// Notes the pointer over one of the page's rows.
    fn page_hover(
        &self,
        key: String,
        cx: &mut Context<Self>,
    ) -> Box<dyn Fn(&bool, &mut Window, &mut App) + 'static> {
        Box::new(cx.listener(move |this, hovered: &bool, _, cx| {
            if *hovered {
                this.projects.hovered = Some(key.clone());
            } else if this.projects.hovered.as_deref() == Some(key.as_str()) {
                this.projects.hovered = None;
            }
            cx.notify();
        }))
    }

    /// `TextSection`: goals, state or notes, with Edit; while editing, the
    /// box with Cancel and Save. Empty, it says what it's for, and a double
    /// click starts editing.
    pub(crate) fn render_text_section(
        &mut self,
        project: &Project,
        field: TextField,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let editing = self
            .projects
            .editing
            .as_ref()
            .filter(|e| e.project == project.id && e.field == field)
            .map(|e| (e.input.clone(), e.saving, e.baseline.clone()));
        let key = format!("text:{}", field.title());
        let hovering = self.projects.hovered.as_deref() == Some(key.as_str());
        let detail = field.detail(project, &local_now());
        let id = project.id.clone();
        let edit = editing.is_none().then(|| {
            let id = id.clone();
            quiet_button(
                SharedString::from(format!("edit-{}", field.title())),
                "Edit",
                &format!(
                    "Edit the {} (or double-click it)",
                    field.title().to_lowercase()
                ),
                hovering,
                cx,
                cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.start_editing_project(&id, field, window, cx)
                }),
            )
        });
        let mut section = v_flex()
            .w_full()
            .id(SharedString::from(format!("section-{}", field.title())))
            .on_hover(self.page_hover(key, cx))
            .child(page_heading(field.title(), detail, edit, cx));
        let text = field.text(project).to_owned();
        if let Some((input, saving, baseline)) = editing {
            let changed = text != baseline;
            let min = if field == TextField::Notes { 220. } else { 90. };
            let _ = window;
            section = section.child(
                v_flex()
                    .w_full()
                    .gap(px(8.))
                    .items_end()
                    .child(
                        div()
                            .w_full()
                            .min_h(px(min))
                            .px(px(6.))
                            .py(px(6.))
                            .rounded(px(6.))
                            .bg(style::primary_opacity(cx, 0.035))
                            .border(gpui_kit::px(0.5))
                            .border_color(cx.theme().border)
                            // Escape cancels, as the Swift box's Cancel shortcut does.
                            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                                if ev.keystroke.key == "escape" {
                                    this.finish_editing_project(false, window, cx);
                                    cx.stop_propagation();
                                }
                            }))
                            .child(
                                crate::composer::bare_textarea(Textarea::new(&input))
                                    .text_size(px(style::size::LABEL))
                                    .line_height(px(19.)),
                            ),
                    )
                    .when(changed && !saving, |s| {
                        s.child(self.render_project_text_review(project, field, text.clone(), cx))
                    })
                    .child(
                        h_flex()
                            .gap(px(8.))
                            .when(saving, |s| {
                                s.child(Spinner::new().with_size(px(12.))).child("Saving…")
                            })
                            .when(!saving, |s| {
                                s.child(small_push_button(
                                    "edit-cancel",
                                    "Cancel",
                                    "Put it back as it was (Esc)",
                                    cx,
                                    cx.listener(|this, _: &ClickEvent, window, cx| {
                                        this.finish_editing_project(false, window, cx)
                                    }),
                                ))
                                .when(!changed, |s| {
                                    s.child(small_push_button(
                                        "edit-save",
                                        "Save",
                                        "Save (⌘Return)",
                                        cx,
                                        cx.listener(|this, _: &ClickEvent, window, cx| {
                                            this.finish_editing_project(true, window, cx)
                                        }),
                                    ))
                                })
                            }),
                    ),
            );
        } else if text.trim().is_empty() {
            section = section.child(
                div()
                    .id(SharedString::from(format!("empty-{}", field.title())))
                    .role(Role::Button)
                    .text_size(px(style::size::LABEL))
                    .line_height(px(16.))
                    .text_color(style::faint_text(cx))
                    .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                        if ev.click_count() == 2 {
                            this.start_editing_project(&id, field, window, cx);
                        }
                    }))
                    .child(field.empty()),
            );
        } else {
            // Bold, code and links, with the line breaks kept, through the
            // open gate like every link in the app.
            let base = project.folders.first().cloned().unwrap_or_default();
            let markdown = if field == TextField::Notes
                && self.coordinator_for_project(&project.id).is_some()
            {
                text
            } else {
                keep_breaks(&text)
            };
            let view = crate::open_gate::reading_markdown_view(
                SharedString::from(format!("project-{}-{}", project.id, field.title())),
                markdown,
                crate::open_gate::Origin::ThisMac,
                &base,
            )
            .style(page_text_style(cx));
            // 19 a line (13 pt and the Swift text's 3 between lines), with
            // the first line's glyphs at its top as SwiftUI puts them, so a
            // point and a half up.
            section = section.child(
                div()
                    .w_full()
                    .mt(px(-1.5))
                    .text_size(px(style::size::LABEL))
                    .line_height(px(19.))
                    .child(view),
            );
        }
        section.into_any_element()
    }

    fn render_project_text_review(
        &self,
        project: &Project,
        field: TextField,
        current: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = project.id.clone();
        let text = if current.is_empty() {
            "(empty)".to_owned()
        } else {
            current.clone()
        };
        let saved = div()
            .id(SharedString::from(format!("review-{}", field.title())))
            .w_full()
            .max_h(px(220.))
            .overflow_y_scroll()
            .text_size(px(13.))
            .line_height(px(19.))
            .child(gpui_kit::base::SelectableText::new(
                "saved-project-version",
                text,
            ));
        let acknowledge = small_push_button(
            "review-project-text",
            "I've reviewed this version",
            "Keep my draft and compare its next save against this saved version",
            cx,
            cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.review_project_text(&id, field, current.clone(), window, cx)
            }),
        );
        v_flex()
            .w_full()
            .gap(px(10.))
            .p(px(12.))
            .rounded(px(6.))
            .border_1()
            .border_color(cx.theme().border)
            .child(div().text_size(px(13.)).font_semibold().child("Current saved version"))
            .child(div().text_size(px(12.)).line_height(px(18.)).text_color(style::secondary_text(cx)).child("The saved text changed. Keep your draft above, and include any changes you want before saving."))
            .child(saved)
            .child(acknowledge)
            .into_any_element()
    }

    /// `FoldersSection`: patches load from each of its folders. A folder shows
    /// in Finder; the minus, under the pointer, takes it out.
    fn render_folders_section(&mut self, project: &Project, cx: &mut Context<Self>) -> AnyElement {
        let id = project.id.clone();
        let add = quiet_button(
            "folders-add",
            "Add folder…",
            "Add a folder: the project's threads get the patches in it",
            true,
            cx,
            cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.add_project_folder(&id, window, cx)
            }),
        );
        let mut section =
            v_flex()
                .w_full()
                .gap(px(2.))
                .child(page_heading("Folders", None, Some(add), cx));
        let home = crate::files::home_dir();
        for (n, folder) in project.folders.iter().enumerate() {
            let key = format!("folder:{folder}");
            let hovering = self.projects.hovered.as_deref() == Some(key.as_str());
            let (show, remove, id) = (folder.clone(), folder.clone(), project.id.clone());
            section = section.child(
                h_flex()
                    .id(("project-folder", n))
                    .w_full()
                    .gap(px(8.))
                    .items_center()
                    .py(px(3.))
                    .on_hover(self.page_hover(key, cx))
                    .child(
                        div().w(px(16.)).flex().justify_center().child(
                            icons::symbol("folder")
                                .with_size(px(12.))
                                .text_color(style::secondary_text(cx)),
                        ),
                    )
                    .child(
                        crate::highlights::tipped(
                            div()
                                .id(("folder-link", n))
                                .min_w_0()
                                .truncate()
                                .cursor_pointer()
                                .text_size(px(style::size::LABEL))
                                .line_height(px(16.))
                                .hover(|s| s.underline()),
                            "Show in Finder",
                        )
                        .on_click(move |_, _, cx| {
                            crate::open_gate::reveal(&show, crate::open_gate::Origin::ThisMac, cx)
                        })
                        .child(abbreviate_home(folder, &home)),
                    )
                    .child(div().flex_1())
                    .child(div().when(!hovering, |d| d.invisible()).child(icon_button(
                        SharedString::from(format!("folder-remove-{n}")),
                        "minus.circle",
                        "Take this folder out of the project",
                        cx,
                        cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.remove_project_folder(&id, &remove, cx)
                        }),
                    ))),
            );
        }
        if project.folders.is_empty() {
            section = section.child(div().text_size(px(style::size::LABEL)).line_height(px(16.)).text_color(style::faint_text(cx)).child("None yet. A thread in the project gets the patches in each of its folders."));
        }
        section.into_any_element()
    }

    /// `ThreadsSection`: its threads, put away ones too, newest first. A row
    /// opens its thread; its menu keeps it in the project or takes it out.
    pub(crate) fn render_threads_section(
        &mut self,
        project: &Project,
        threads: &[ThreadSummary],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = project.id.clone();
        let new = quiet_button(
            "threads-new",
            "New thread…",
            "Start a thread in this project",
            true,
            cx,
            cx.listener(move |this, _: &ClickEvent, _, cx| this.new_thread_in_project(&id, cx)),
        );
        let mut section = v_flex().w_full().child(page_heading(
            "Threads",
            (!threads.is_empty()).then(|| threads.len().to_string()),
            Some(new),
            cx,
        ));
        let clock = local_now();
        let (faint, secondary) = (style::faint_text(cx), style::secondary_text(cx));
        for t in threads {
            let key = format!("thread:{}", t.id);
            let hovering = self.projects.hovered.as_deref() == Some(key.as_str());
            let membership = t
                .projects
                .iter()
                .flatten()
                .find(|m| m.id == project.id)
                .cloned();
            let tip = membership.as_ref().map(rules::put_here_by).unwrap_or("");
            let (open_id, menu_thread) = (t.id.clone(), t.id.clone());
            let (project_id, project_title, pinned) = (
                project.id.clone(),
                project.title.clone(),
                membership.as_ref().is_some_and(|m| m.pinned),
            );
            section = section.child(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!("project-thread-{}", t.id)))
                        .w_full()
                        .items_baseline()
                        .gap(px(8.))
                        .px(px(8.))
                        .mx(px(-8.))
                        .py(px(6.))
                        .rounded(px(6.))
                        .cursor_pointer()
                        .when(hovering, |s| s.bg(style::sidebar_hover(cx))),
                    tip,
                )
                .on_hover(self.page_hover(key, cx))
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.open_thread_from_page(open_id.clone(), window, cx)
                }))
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        let thread = menu_thread.clone();
                        let mut rows = vec![MenuRow::item(
                            "Open",
                            "arrow.right.circle",
                            MenuAction::Project(ProjectAction::OpenThread(thread.clone())),
                        )];
                        if !pinned {
                            rows.push(MenuRow::item(
                                format!("Keep it in {project_title}"),
                                "pin",
                                MenuAction::ThreadProject {
                                    thread: thread.clone(),
                                    add: Some(project_id.clone()),
                                    remove: None,
                                },
                            ));
                        }
                        rows.push(MenuRow::item(
                            format!("Take it out of {project_title}"),
                            "minus.circle",
                            MenuAction::ThreadProject {
                                thread: thread.clone(),
                                add: None,
                                remove: Some(project_id.clone()),
                            },
                        ));
                        this.open_menu(Some(thread), rows, ev.position, false, window, cx);
                    }),
                )
                .child(
                    div()
                        .flex_shrink(1.)
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::LABEL))
                        .line_height(px(16.))
                        .text_color(if t.is_archived() {
                            secondary
                        } else {
                            cx.theme().foreground
                        })
                        .child(if t.title.is_empty() {
                            "Untitled".to_owned()
                        } else {
                            t.title.clone()
                        }),
                )
                .child(
                    div()
                        .flex_shrink(1.)
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(15.))
                        .text_color(faint)
                        .child(threadbear_core::inbox::folder_name(&t.cwd)),
                )
                .child(div().flex_1())
                .child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(15.))
                        .text_color(faint)
                        .child(rules::thread_meta(t, &clock)),
                ),
            );
        }
        if threads.is_empty() {
            section = section.child(div().text_size(px(style::size::LABEL)).line_height(px(16.)).text_color(faint).child("No threads in it yet. Start one with New Thread, add one from a thread's ... menu, or the librarian puts threads here as they work in its folders."));
        }
        section.into_any_element()
    }

    /// `PatchesSection`: what its folders give its threads, as their summaries
    /// say, each patch once, and where each came from.
    fn render_patches_section(
        &mut self,
        project: &Project,
        threads: &[ThreadSummary],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let refs: Vec<&ThreadSummary> = threads.iter().collect();
        let found = rules::patches_across(project, &refs);
        let mut section = v_flex().w_full().gap(px(12.)).child(page_heading(
            "Patches",
            (!found.is_empty()).then(|| found.len().to_string()),
            None,
            cx,
        ));
        let home = crate::files::home_dir();
        let (faint, secondary) = (style::faint_text(cx), style::secondary_text(cx));
        for (n, (patch, thread)) in found.iter().enumerate() {
            let mut block = v_flex().gap(px(3.)).child(
                h_flex()
                    .gap(px(6.))
                    .items_center()
                    .child(
                        icons::symbol("square.dashed")
                            .with_size(px(11.))
                            .text_color(secondary),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::LABEL))
                            .line_height(px(16.))
                            .font_medium()
                            .child(patch.id.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .line_height(px(14.))
                            .text_color(faint)
                            .child(source_name(&patch.source)),
                    ),
            );
            if let Some(error) = &patch.error {
                block = block.child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(15.))
                        .text_color(style::failed(cx))
                        .child(error.clone()),
                );
            } else {
                let says = gives(
                    &patch.id,
                    &thread.actions(),
                    &thread.panels(),
                    &thread.hooks(),
                );
                if !says.is_empty() {
                    block = block.child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .line_height(px(15.))
                            .text_color(secondary)
                            .child(says),
                    );
                }
            }
            if patch.file.is_none() && thread.is_remote() {
                // Another Mac's folder: nothing here to show it in.
                if let Some(folder) = &patch.folder {
                    block = block.child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .line_height(px(14.))
                            .text_color(faint)
                            .child(abbreviate_home(folder, &home)),
                    );
                }
            } else if let Some(from) = patch.file.clone().or_else(|| patch.folder.clone()) {
                let file = patch.file.clone();
                let (thread_cwd, remote) = (thread.cwd.clone(), thread.is_remote());
                let shown = abbreviate_home(&from, &home);
                block = block.child(
                    crate::highlights::tipped(
                        div()
                            .id(("patch-from", n))
                            .cursor_pointer()
                            .text_size(px(style::size::SMALL))
                            .line_height(px(14.))
                            .text_color(faint)
                            .hover(|s| s.underline()),
                        if file.is_none() {
                            "Show the folder in Finder"
                        } else {
                            "Open the file"
                        },
                    )
                    .on_click(move |_, _, cx| {
                        let origin = if remote {
                            crate::open_gate::Origin::OtherMac
                        } else {
                            crate::open_gate::Origin::ThisMac
                        };
                        match &file {
                            Some(file) => crate::open_gate::open_link(
                                &threadbear_core::open_policy::file_url(file),
                                origin,
                                &thread_cwd,
                                cx,
                            ),
                            None => crate::open_gate::reveal(&from, origin, cx),
                        }
                    })
                    .child(shown),
                );
            }
            section = section.child(block);
        }
        if found.is_empty() {
            section = section.child(div().text_size(px(style::size::LABEL)).line_height(px(16.)).text_color(faint).child("None from its folders yet. A patch in .threadbear/patches in one of them shows here, and on every thread in the project."));
        }
        section.into_any_element()
    }
}

impl Threadbear {
    /// `ProjectHeaderTitle`, in the main panel's bar over a project's page:
    /// Projects (which goes back to them), then its icon and title, and
    /// Archived after.
    pub(crate) fn render_project_header_title(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let project = self.open_project()?.clone();
        let (faint, secondary) = (style::faint_text(cx), style::secondary_text(cx));
        let fg = cx.theme().foreground;
        Some(
            h_flex()
                .min_w_0()
                // Where the thread's title line sits (header.rs).
                .pl(px(7.))
                .relative()
                .top(px(1.))
                .gap(px(5.))
                .items_center()
                .text_size(px(style::size::HEADER))
                .child(
                    crate::highlights::tipped(
                        div()
                            .id("header-projects")
                            .flex_none()
                            .cursor_pointer()
                            .text_color(secondary)
                            .hover(move |s| s.text_color(fg)),
                        "Show the Projects view",
                    )
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.set_mode(crate::shell::SidebarMode::Projects, cx)
                    }))
                    .child("Projects"),
                )
                .child(div().flex_none().text_color(faint).child("/"))
                // A project with a coordinator rings its icon, as the
                // Projects list and the coordinator's sidebar row do.
                .child(match self.coordinator_for_project(&project.id) {
                    Some(c) => div()
                        .flex_none()
                        .px(px(2.))
                        .child(crate::projects::coordinator_ringed(
                            project_icon(Some(&project), "", 14., cx),
                            14.,
                            1.5,
                            c.state == threadbear_core::coordinators::State::Paused,
                            cx,
                        ))
                        .into_any_element(),
                    None => project_icon(Some(&project), "", 14., cx),
                })
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_semibold()
                        .child(project.title.clone()),
                )
                .children(self.render_coordinator_bar_status(&project.id, cx))
                .when(project.archived, |s| {
                    s.child(div().flex_none().text_color(faint).child("·  Archived"))
                })
                .into_any_element(),
        )
    }

    /// The bar's ... over a project's page: the project's menu (`ProjectMenu`).
    pub(crate) fn render_project_more_button(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let id = self.open_project()?.id.clone();
        let secondary = style::secondary_text(cx);
        let hover = style::sidebar_hover(cx);
        Some(
            crate::highlights::tipped(
                div()
                    .id("header-more")
                    .w(px(26.))
                    .h(px(26.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(6.))
                    .hover(move |s| s.bg(hover)),
                "More",
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let at = ev.position();
                this.open_project_menu(&id, point(at.x, at.y + px(14.)), window, cx);
            }))
            .child(
                icons::symbol("ellipsis")
                    .with_size(px(style::size::LABEL))
                    .text_color(secondary),
            )
            .into_any_element(),
        )
    }
}

/// `PageHeading`: a section's title, a detail beside it and what acts on the
/// section at the right, over a hairline.
pub(crate) fn page_heading(
    title: &str,
    detail: Option<String>,
    trailing: Option<AnyElement>,
    cx: &App,
) -> AnyElement {
    v_flex()
        .w_full()
        .pb(px(8.))
        .child(
            h_flex()
                .w_full()
                .items_baseline()
                .gap(px(8.))
                .pb(px(6.))
                .border_b(gpui_kit::px(0.5))
                .border_color(style::hairline(cx))
                .child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::LABEL))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(style::secondary_text(cx))
                        .child(title.to_owned()),
                )
                .when_some(detail, |s, d| {
                    s.child(
                        div()
                            .flex_none()
                            .text_size(px(style::size::SMALL))
                            .line_height(px(14.))
                            .text_color(style::faint_text(cx))
                            .child(d),
                    )
                })
                .child(div().flex_1())
                .children(trailing),
        )
        .into_any_element()
}

/// A borderless button in words (SwiftUI `.borderless` at 12 pt): the
/// secondary colour, as AppKit draws one (#999 on the dark page), faded
/// unless the section's under the pointer.
fn quiet_button(
    id: impl Into<SharedString>,
    label: &str,
    tip: &str,
    lit: bool,
    cx: &App,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let color = style::secondary_text(cx);
    crate::highlights::tipped(
        div()
            .id(ElementId::Name(id.into()))
            .flex_none()
            .cursor_pointer()
            .text_size(px(style::size::DETAIL))
            .line_height(px(15.))
            .text_color(color)
            .opacity(if lit { 1. } else { 0.6 })
            .hover(|s| s.opacity(1.)),
        tip.to_owned(),
    )
    .on_click(on_click)
    .child(label.to_owned())
    .into_any_element()
}

/// A borderless symbol button (the board's refresh and open, a folder's minus).
fn icon_button(
    id: impl Into<SharedString>,
    symbol: &str,
    tip: &str,
    cx: &App,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let color = style::secondary_text(cx);
    let fg = cx.theme().foreground;
    crate::highlights::tipped(
        div()
            .id(ElementId::Name(id.into()))
            .flex_none()
            .size(px(18.))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.))
            .cursor_pointer()
            .text_color(color)
            .hover(move |s| s.text_color(fg)),
        tip.to_owned(),
    )
    .on_click(on_click)
    .child(icons::symbol(symbol).with_size(px(12.)))
    .into_any_element()
}

/// A small push button (`.controlSize(.small)`), for Save and Cancel.
fn small_push_button(
    id: impl Into<ElementId>,
    label: &'static str,
    tip: impl Into<SharedString>,
    cx: &App,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let color = style::label_text(cx);
    let ink = if cx.theme().is_dark() { 1. } else { 0. };
    crate::highlights::tipped(
        div()
            .id(id)
            .role(Role::Button)
            .flex_none()
            .h(px(19.))
            .px(px(9.))
            .rounded(px(4.))
            .flex()
            .items_center()
            .text_size(px(11.))
            .line_height(px(14.))
            .text_color(color)
            .bg(hsla(0., 0., ink, 0.08))
            .active(move |s| s.bg(hsla(0., 0., ink, 0.16)))
            .on_click(on_click)
            .child(label),
        tip,
    )
    .into_any_element()
}

/// A large push button with a symbol (`.controlSize(.large)`), as New Thread
/// is: a capsule 28 tall.
fn large_push_button(
    id: &'static str,
    symbol: &'static str,
    label: &'static str,
    tip: &'static str,
    cx: &App,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let color = style::label_text(cx);
    let ink = if cx.theme().is_dark() { 1. } else { 0. };
    crate::highlights::tipped(
        div()
            .id(id)
            .role(Role::Button)
            .flex_none()
            .h(px(28.))
            .px(px(14.))
            .rounded_full()
            .flex()
            .items_center()
            .gap(px(7.))
            .text_size(px(13.))
            .line_height(px(16.))
            .whitespace_nowrap()
            .text_color(color)
            .bg(hsla(0., 0., ink, 0.08))
            .active(move |s| s.bg(hsla(0., 0., ink, 0.16)))
            .on_click(on_click)
            .child(icons::symbol(symbol).with_size(px(13.)).text_color(color))
            .child(label),
        tip,
    )
    .into_any_element()
}

/// The Swift page reads only bold, code and links in these, with every line
/// kept as it was (`inlineOnlyPreservingWhitespace`): a heading or a list is
/// its plain line, and an empty line is an empty line. So it goes to the
/// markdown view as one paragraph of hard-broken lines, an empty one holding a
/// no-break space, and anything at a line's start that would make a block of
/// its own escaped.
fn keep_breaks(text: &str) -> String {
    text.lines()
        .map(|line| {
            if line.trim().is_empty() {
                "\u{a0}".to_owned()
            } else {
                escape_block_start(line)
            }
        })
        .collect::<Vec<_>>()
        .join("  \n")
}

/// `line` with a backslash before what would start a block: a heading, a
/// quote, a fence, a table or HTML, a list item ("- ", "1. "), or a rule. The
/// marker alone, so "*bold* text" and "`code`" stay what they are.
fn escape_block_start(line: &str) -> String {
    let trimmed = line.trim_start();
    let indent = &line[..line.len() - trimmed.len()];
    let digits = trimmed.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 && matches!(trimmed[digits..].chars().next(), Some('.') | Some(')')) {
        return format!("{indent}{}\\{}", &trimmed[..digits], &trimmed[digits..]);
    }
    let Some(first) = trimmed.chars().next() else {
        return line.to_owned();
    };
    let rest = &trimmed[first.len_utf8()..];
    let block = matches!(first, '#' | '>' | '<' | '|')
        || trimmed.starts_with("```")
        || trimmed.starts_with("~~~")
        || (matches!(first, '-' | '+' | '*' | '=')
            && (rest.is_empty()
                || rest.starts_with(' ')
                || rest.chars().all(|c| c == first || c == ' ')));
    if block {
        format!("{indent}\\{trimmed}")
    } else {
        line.to_owned()
    }
}

/// The page's text at 13 pt, in the reading column's colours.
fn page_text_style(cx: &App) -> gpui_kit::base::TextViewStyle {
    crate::rows::reading_style(cx)
}
