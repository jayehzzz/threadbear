// Manual Restart to Update. Automatic updates already wait for these
// terminals, and for any open dialog (windows_now).
use crate::app::Threadbear;
use crate::highlights::tipped_as;
use crate::style::{self, px};
use crate::terminal::{self, BusyTerminal};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::dialog::DialogEntrance;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::terminal::TerminalKey;

impl Threadbear {
    pub(crate) fn restart_to_update(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Dismissing the warning must not restore focus to a closed popover.
        if self.updates_panel.popover {
            self.updates_panel.popover = false;
            window.focus(&self.root_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            cx.notify();
        }
        // Updates may be torn out of the dock. Navigation belongs to the
        // main window, which also owns the dialog and its focus chain.
        let main = self.main_window;
        if main.window_id() == window.window_handle().window_id() {
            self.check_restart_terminals(&[], window, cx);
        } else {
            let app = cx.entity().downgrade();
            cx.defer(move |cx| {
                let _ = main.update(cx, |_, window, cx| {
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |app, cx| app.check_restart_terminals(&[], window, cx));
                    }
                });
            });
        }
    }

    fn check_restart_terminals(
        &mut self,
        approved: &[terminal::TerminalWork],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.updater.restarting
            || self.updater.staged.is_none()
            || self.updater.running.is_none()
            || window.has_active_dialog(cx)
        {
            return;
        }
        let busy = terminal::busy_terminals(cx);
        // Check again on confirmation. Another shell might have become busy
        // while the dialog was open. Never stop one that wasn't listed.
        if busy.iter().all(|s| approved.contains(&s.work)) {
            // Scripted apps can exercise the dialog but must never quit.
            if !self.updater.preview {
                self.updater.approved_terminals = Some(busy.iter().map(|s| s.work).collect());
                self.restart_for_update(false, cx);
            }
            return;
        }
        let mut rows: Vec<_> = busy
            .into_iter()
            .map(|session| {
                let title = match &session.target.key {
                    TerminalKey::Home => "Home".to_owned(),
                    TerminalKey::Thread(id) => self.thread_title(id),
                };
                (title, session)
            })
            .collect();
        rows.sort_by(|a, b| (&a.0, &a.1.target.cwd).cmp(&(&b.0, &b.1.target.cwd)));
        let app = cx.entity().downgrade();
        if !self.updater.preview && !window.is_window_active() {
            window.activate_window();
        }
        window.open_dialog(cx, move |dialog, _, cx| {
            let heading = match rows.len() {
                1 => "1 terminal is busy".to_owned(),
                n => format!("{n} terminals are busy"),
            };
            let list = v_flex().id("busy-terminals").max_h(px(240.)).overflow_y_scroll()
                .children(rows.iter().enumerate().map(|(i, (title, session))| {
                    terminal_row(i, title, session.clone(), app.clone(), cx)
                }));
            let confirm = app.clone();
            let ids: Vec<_> = rows.iter().map(|(_, s)| s.work).collect();
            let cancel = tipped_as(div().id("cancel-restart"), "Cancel the restart and keep working", Role::GenericContainer)
                .child(Button::new("restart-cancel-button").primary().label("Cancel")
                    .on_click(|_, window, cx| window.close_dialog(cx)));
            let stop = tipped_as(div().id("stop-and-restart"), "Stop terminal sessions and restart Threadbear. Agent threads keep running.", Role::GenericContainer)
                .child(Button::new("restart-stop-button").danger().label("Stop and Restart")
                    .bg(cx.theme().danger.opacity(0.2)).text_color(cx.theme().danger)
                    .on_click(move |_, window, cx| {
                        window.close_dialog(cx);
                        if let Some(app) = confirm.upgrade() {
                            app.update(cx, |app, cx| app.check_restart_terminals(&ids, window, cx));
                        }
                    }));
            let body = v_flex().gap(px(12.)).text_color(style::label_text(cx))
                .child(div().text_size(px(17.)).font_weight(FontWeight::SEMIBOLD).child(heading))
                .child(div().text_size(px(13.)).text_color(style::secondary_text(cx))
                    .child("Restarting stops running programs and clears unfinished commands. Select a terminal to check it first."))
                .child(list)
                .child(h_flex().justify_end().gap(px(9.)).child(cancel).child(stop));
            // Keep each click target still from the first frame. A sliding
            // dialog can move a different terminal under a quick click.
            dialog.centered().entrance(DialogEntrance::None).w(px(395.)).p(px(20.)).bg(cx.theme().popover)
                .rounded(px(14.)).close_button(false).overlay_closable(false)
                // Return without a focused button dismisses, just like Escape.
                .on_ok(|_, window, cx| {
                    window.close_dialog(cx);
                    false
                })
                .child(body)
        });
        crate::web_panels::keyboard_to_app(window);
    }
}

fn terminal_row(
    index: usize,
    title: &str,
    session: BusyTerminal,
    app: WeakEntity<Threadbear>,
    cx: &App,
) -> impl IntoElement {
    let folder = threadbear_core::new_thread::abbreviate_home(
        &session.target.cwd,
        &crate::files::home_dir(),
    );
    let secondary = style::secondary_text(cx);
    let tip = format!("Check the terminal for {title}\n{folder}");
    let content = h_flex()
        .w_full()
        .gap(px(10.))
        .child(
            crate::icons::symbol("terminal")
                .size(px(16.))
                .text_color(secondary),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .child(div().truncate().text_size(px(13.)).child(title.to_owned()))
                .child(
                    div()
                        .truncate()
                        .text_size(px(12.))
                        .text_color(secondary)
                        .child(folder),
                ),
        )
        .child(
            crate::icons::symbol("chevron.right")
                .size(px(12.))
                .text_color(secondary),
        );
    let button = Button::new(("restart-check", index))
        .ghost()
        .w_full()
        .h(px(49.))
        .accessibility_label(tip.clone())
        .child(content)
        .on_click(move |_, window, cx| {
            window.close_dialog(cx);
            if let Some(app) = app.upgrade() {
                app.update(cx, |app, cx| {
                    terminal::inspect_terminal(app, &session, window, cx)
                });
            }
        });
    tipped_as(
        div()
            .id(("restart-terminal", index))
            .flex_none()
            .w_full()
            .border_b_1()
            .border_color(cx.theme().border),
        tip,
        Role::GenericContainer,
    )
    .child(button)
}
