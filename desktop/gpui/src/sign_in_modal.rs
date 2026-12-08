// Dedicated approval modal for `threadbear://sign-in[?page=<slug>[&owner=1]]`.
//
// Any webpage or local app can trigger a `threadbear://` link, so this modal
// never auto-approves, never binds Return (Enter) to approve, and never lets
// the deep link choose a host or receive a token. Approving calls the existing
// `devices.pair` (kind: "browser") RPC and opens this Mac's own configured
// Threadbear site in the local default browser via `open_gate::open_web`, or
// copies the one-use 10-minute link to the clipboard for another browser.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::style::{self, size};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::dialog::DialogEntrance;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Disableable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::devices as device_rules;
use threadbear_core::thread_link::{self, SignInLink};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SignInAction {
    Approve,
    CopyLink,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SignInPhase {
    Ready,
    Working(SignInAction),
    Approved,
    Copied,
    Failed(String),
}

impl SignInPhase {
    fn working(&self) -> Option<SignInAction> {
        match self {
            Self::Working(action) => Some(*action),
            Self::Ready | Self::Approved | Self::Copied | Self::Failed(_) => None,
        }
    }

    fn is_busy(&self) -> bool {
        self.working().is_some()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SignInModalState {
    pub(crate) id: u64,
    pub(crate) target: SignInLink,
    pub(crate) browser_name: String,
    pub(crate) phase: SignInPhase,
    pub(crate) show_info: bool,
    pub(crate) close_dialog: bool,
}

impl Threadbear {
    /// Shows the browser sign-in approval modal for a `threadbear://sign-in`
    /// deep link. Reuses an already-open modal rather than stacking dialogs.
    pub(crate) fn open_sign_in_modal(
        &mut self,
        target: SignInLink,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let browser_name = crate::open_gate::default_browser()
            .map_or_else(|| "Browser".to_owned(), |b| device_rules::browser_name(&b));
        if let Some(existing) = self.sign_in_modal.as_mut() {
            // Even if a deferred close was queued from a just-finished Approve,
            // reuse the still-mounted dialog and cancel its close so a second
            // dialog can never stack on top of an orphaned one.
            if !existing.phase.is_busy() {
                existing.target = target;
                existing.browser_name = browser_name;
                existing.phase = SignInPhase::Ready;
                existing.close_dialog = false;
                cx.notify();
            }
            return;
        }
        let next_id = self
            .sign_in_modal
            .as_ref()
            .map_or(1, |m| m.id.wrapping_add(1));
        self.sign_in_modal = Some(SignInModalState {
            id: next_id,
            target,
            browser_name,
            phase: SignInPhase::Ready,
            show_info: false,
            close_dialog: false,
        });
        let app = cx.entity();
        let view = cx.new(|cx| SignInModalSheet {
            id: next_id,
            app: app.downgrade(),
            focus_handle: cx.focus_handle(),
            focused_once: false,
            closing: false,
            _changes: cx.observe(&app, |_, _, cx| cx.notify()),
        });
        let app_for_busy = app.downgrade();
        let app_for_close = app.downgrade();
        cx.notify();
        window.open_dialog(cx, move |dialog, _, cx| {
            let busy = app_for_busy.upgrade().is_some_and(|a| {
                a.read(cx)
                    .sign_in_modal
                    .as_ref()
                    .is_some_and(|m| m.id == next_id && m.phase.is_busy())
            });
            let close_app = app_for_close.clone();
            dialog
                .w(px(372.))
                .centered()
                .entrance(DialogEntrance::FadeSlide)
                .p(px(22.))
                .bg(cx.theme().popover)
                .border_1()
                .border_color(style::card_border(cx))
                .rounded(px(14.))
                .close_button(false)
                .overlay_closable(!busy)
                .keyboard(!busy)
                .child(view.clone())
                .on_close(move |_, _, cx| {
                    if let Some(app) = close_app.upgrade() {
                        app.update(cx, |this, cx| this.clear_sign_in_modal(next_id, cx));
                    }
                })
        });
        crate::web_panels::keyboard_to_app(window);
    }

    fn clear_sign_in_modal(&mut self, id: u64, cx: &mut Context<Self>) {
        if self.sign_in_modal.as_ref().is_some_and(|m| m.id == id) {
            self.sign_in_modal = None;
            cx.notify();
        }
    }

    fn toggle_sign_in_info(&mut self, id: u64, cx: &mut Context<Self>) {
        if let Some(modal) = self.sign_in_modal.as_mut().filter(|m| m.id == id) {
            modal.show_info = !modal.show_info;
            cx.notify();
        }
    }

    fn run_sign_in_action(&mut self, id: u64, action: SignInAction, cx: &mut Context<Self>) {
        let (target, browser_name) = {
            let Some(modal) = self.sign_in_modal.as_mut().filter(|m| m.id == id) else {
                return;
            };
            if modal.phase.is_busy() {
                return;
            }
            modal.phase = SignInPhase::Working(action);
            (modal.target.clone(), modal.browser_name.clone())
        };
        cx.notify();

        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = crate::call(
                client,
                "devices.pair",
                json!({ "kind": "browser", "name": browser_name }),
            )
            .await;
            this.update(cx, |this, cx| {
                let Some(modal) = this.sign_in_modal.as_mut().filter(|m| m.id == id) else {
                    return;
                };
                match res {
                    Ok(v) => match v["signInLink"].as_str() {
                        Some(link) => {
                            let url = thread_link::attach_sign_in_next(link, &target);
                            match action {
                                SignInAction::Approve => {
                                    crate::open_gate::open_web(&url, cx);
                                    modal.phase = SignInPhase::Approved;
                                    modal.close_dialog = true;
                                }
                                SignInAction::CopyLink => {
                                    cx.write_to_clipboard(ClipboardItem::new_string(url));
                                    modal.phase = SignInPhase::Copied;
                                }
                            }
                        }
                        None => {
                            modal.phase =
                                SignInPhase::Failed("The runner gave no sign-in link back.".into());
                        }
                    },
                    Err(e) => {
                        modal.phase = SignInPhase::Failed(e.message);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

struct SignInModalSheet {
    id: u64,
    app: WeakEntity<Threadbear>,
    focus_handle: FocusHandle,
    focused_once: bool,
    closing: bool,
    _changes: Subscription,
}

impl Render for SignInModalSheet {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.focused_once {
            self.focused_once = true;
            self.focus_handle.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
        }
        let Some(app_entity) = self.app.upgrade() else {
            return div().into_any_element();
        };
        let state = app_entity
            .read(cx)
            .sign_in_modal
            .as_ref()
            .filter(|m| m.id == self.id)
            .cloned();
        let Some(state) = state else {
            return div().into_any_element();
        };
        // Only auto-close while this dialog owns focus (i.e. is the topmost
        // dialog). If another dialog opened above it while `devices.pair` was
        // in flight, stay mounted cleanly and close once focus returns here.
        if state.close_dialog {
            if !self.closing && self.focus_handle.contains_focused(window, cx) {
                self.closing = true;
                let id = self.id;
                let app = self.app.clone();
                let focus_handle = self.focus_handle.clone();
                let sheet = cx.entity().downgrade();
                window.defer(cx, move |window, cx| {
                    let still_wants_close = app.upgrade().is_some_and(|a| {
                        a.read(cx)
                            .sign_in_modal
                            .as_ref()
                            .is_some_and(|m| m.id == id && m.close_dialog)
                    });
                    if still_wants_close && focus_handle.contains_focused(window, cx) {
                        if let Some(app) = app.upgrade() {
                            app.update(cx, |this, cx| this.clear_sign_in_modal(id, cx));
                        }
                        window.close_dialog(cx);
                    } else if let Some(sheet) = sheet.upgrade() {
                        sheet.update(cx, |this, _| this.closing = false);
                    }
                });
            }
        } else {
            self.closing = false;
        }

        v_flex()
            .id("sign-in-approval-modal")
            .track_focus(&self.focus_handle)
            .w_full()
            .gap(px(14.))
            .child(render_header(self.id, &self.app, &state, cx))
            .when(state.show_info, |el| el.child(render_security_note(cx)))
            .child(render_details(&state, cx))
            .when_some(render_status(&state, cx), |el, status| el.child(status))
            .child(self.render_actions(&state, cx))
            .into_any_element()
    }
}

impl SignInModalSheet {
    fn render_actions(&self, state: &SignInModalState, cx: &mut Context<Self>) -> AnyElement {
        let working = state.phase.working();
        let busy = working.is_some();
        let copy_tip = "Copy a one-use sign-in link to paste in another browser or profile";
        let cancel_tip = "Cancel without signing in a browser";
        let approve_tip = "Sign in your browser and open the page";

        let id = self.id;
        let app_for_copy = self.app.clone();
        let app_for_cancel = self.app.clone();
        let app_for_approve = self.app.clone();

        h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(px(8.))
            .pt(px(2.))
            .child(
                div()
                    .id("sign-in-modal-copy")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(copy_tip)
                    .child(
                        Button::new("sign-in-modal-copy-button")
                            .label("Copy link")
                            .ghost()
                            .loading(working == Some(SignInAction::CopyLink))
                            .disabled(busy)
                            .tooltip(copy_tip)
                            .on_click(move |_, _, cx| {
                                if let Some(app) = app_for_copy.upgrade() {
                                    app.update(cx, |this, cx| {
                                        this.run_sign_in_action(id, SignInAction::CopyLink, cx);
                                    });
                                }
                            }),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        div()
                            .id("sign-in-modal-cancel")
                            .test_support()
                            .a11y_role(Role::GenericContainer)
                            .aria_label(cancel_tip)
                            .child(
                                Button::new("sign-in-modal-cancel-button")
                                    .label("Cancel")
                                    .outline()
                                    .disabled(busy)
                                    .tooltip(cancel_tip)
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.closing = true;
                                        if let Some(app) = app_for_cancel.upgrade() {
                                            app.update(cx, |this, cx| {
                                                this.clear_sign_in_modal(id, cx);
                                            });
                                        }
                                        window.close_dialog(cx);
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .id("sign-in-modal-approve")
                            .test_support()
                            .a11y_role(Role::GenericContainer)
                            .aria_label(approve_tip)
                            .child(
                                Button::new("sign-in-modal-approve-button")
                                    .label("Approve")
                                    .primary()
                                    .loading(working == Some(SignInAction::Approve))
                                    .disabled(busy)
                                    .tooltip(approve_tip)
                                    .on_click(move |_, _, cx| {
                                        if let Some(app) = app_for_approve.upgrade() {
                                            app.update(cx, |this, cx| {
                                                this.run_sign_in_action(
                                                    id,
                                                    SignInAction::Approve,
                                                    cx,
                                                );
                                            });
                                        }
                                    }),
                            ),
                    ),
            )
            .into_any_element()
    }
}

fn render_header(
    id: u64,
    app: &WeakEntity<Threadbear>,
    state: &SignInModalState,
    cx: &App,
) -> AnyElement {
    let subtitle = if state.target.page.is_some() {
        "Opens this private page signed in on your Mac."
    } else {
        "Opens Threadbear on the web signed in on your Mac."
    };
    let info_tip = "How browser sign-in stays safe";
    let app_for_info = app.clone();

    v_flex()
        .w_full()
        .gap(px(4.))
        .child(
            h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(16.))
                        .line_height(px(21.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(cx.theme().foreground)
                        .child("Sign in your browser?"),
                )
                .child(
                    div()
                        .id("sign-in-modal-info")
                        .test_support()
                        .role(Role::Button)
                        .aria_label(info_tip)
                        .size(px(22.))
                        .rounded_full()
                        .border_1()
                        .border_color(style::card_border(cx))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(12.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::secondary_text(cx))
                        .cursor_pointer()
                        .hover(|s| s.text_color(cx.theme().foreground))
                        .tip(info_tip)
                        .on_click(move |_, _, cx| {
                            if let Some(app) = app_for_info.upgrade() {
                                app.update(cx, |this, cx| {
                                    this.toggle_sign_in_info(id, cx);
                                });
                            }
                        })
                        .child("?"),
                ),
        )
        .child(
            div()
                .text_size(px(size::LABEL))
                .line_height(px(18.))
                .text_color(style::secondary_text(cx))
                .child(subtitle),
        )
        .into_any_element()
}

fn render_security_note(cx: &App) -> AnyElement {
    div()
        .text_size(px(size::DETAIL))
        .line_height(px(17.))
        .text_color(style::secondary_text(cx))
        .pt(px(2.))
        .border_t_1()
        .border_color(style::hairline(cx))
        .child("Only opens your own Threadbear site in your own browser. No other site or device receives the code.")
        .into_any_element()
}

fn render_details(state: &SignInModalState, cx: &App) -> AnyElement {
    let mut rows = v_flex()
        .w_full()
        .gap(px(5.))
        .px(px(12.))
        .py(px(10.))
        .rounded(px(10.))
        .bg(style::card_background(cx))
        .border_1()
        .border_color(style::card_border(cx))
        .child(detail_row("Browser", &state.browser_name, cx));
    if let Some(page) = state.target.display_page() {
        rows = rows.child(detail_row("Page", &page, cx));
    }
    rows.into_any_element()
}

fn render_status(state: &SignInModalState, cx: &App) -> Option<AnyElement> {
    let (color, text) = match &state.phase {
        SignInPhase::Approved => (
            style::tick_green(cx),
            format!("Opened in {}.", state.browser_name),
        ),
        SignInPhase::Copied => (
            style::tick_green(cx),
            "Copied one-use link. Paste it in any browser.".to_owned(),
        ),
        SignInPhase::Failed(msg) => (style::failed(cx), msg.clone()),
        SignInPhase::Ready | SignInPhase::Working(_) => return None,
    };
    Some(
        div()
            .text_size(px(size::DETAIL))
            .line_height(px(17.))
            .text_color(color)
            .child(text)
            .into_any_element(),
    )
}

fn detail_row(label: &'static str, value: &str, cx: &App) -> AnyElement {
    h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap(px(12.))
        .text_size(px(size::LABEL))
        .line_height(px(18.))
        .child(div().text_color(style::secondary_text(cx)).child(label))
        .child(
            div()
                .font_weight(FontWeight::MEDIUM)
                .text_color(cx.theme().foreground)
                .truncate()
                .child(value.to_owned()),
        )
        .into_any_element()
}
