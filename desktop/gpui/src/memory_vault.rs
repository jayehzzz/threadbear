// Memory Vault section inside the Librarian page:
// shows the verified file count, Librarian Dreamer's latest summary, an
// "Open folder" Finder shortcut, "Update memory now", and inline diff cards
// to approve or dismiss pending Tier-1 standing-rule proposals.
//
// Every action shows immediate progress: Update memory now, Approve rule, and
// Dismiss spin and disable until the runner answers.
use crate::app::Threadbear;
use crate::style::px;
use crate::{call, call_action, style};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Disableable as _, Sizable as _, StyledExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::HashSet;
use threadbear_core::chrono::Local;
use threadbear_core::memory_vault::{self as rules, DiffKind, MemoryVaultStatus, VaultProposal};

/// Memory Vault state held on `Threadbear` for the Librarian view and rail dot.
pub(crate) struct MemoryVaultState {
    pub(crate) status: Option<MemoryVaultStatus>,
    pub(crate) busy: HashSet<String>,
}

impl MemoryVaultState {
    pub(crate) fn new() -> Self {
        Self {
            status: None,
            busy: HashSet::new(),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.status.as_ref().is_some_and(|s| s.enabled)
    }

    pub(crate) fn proposal_count(&self) -> usize {
        self.status.as_ref().map_or(0, |s| s.proposals.len())
    }
}

impl Threadbear {
    /// Loads vault status, pending Tier-1 proposals, and Dreamer summary.
    pub(crate) fn load_memory_vault(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(v) = call(client, "memoryVault.status", json!({})).await else {
                return;
            };
            this.update(cx, |this, cx| {
                this.memory_vault.status = Some(MemoryVaultStatus::decode(&v["memoryVault"]));
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn open_memory_vault_folder(&mut self, cx: &mut Context<Self>) {
        let dir = threadbear_client::config::RunnerConfig::from_env()
            .home
            .join("memory-vault");
        crate::open_gate::reveal(
            &dir.to_string_lossy(),
            crate::open_gate::Origin::ThisMac,
            cx,
        );
    }

    fn approve_memory_proposal(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("approve:{id}");
        if !self.memory_vault.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "memoryVault.approveProposal",
            json!({ "id": id }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove(&key);
                match res {
                    Ok(v) => {
                        this.memory_vault.status =
                            Some(MemoryVaultStatus::decode(&v["memoryVault"]));
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn dismiss_memory_proposal(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("dismiss:{id}");
        if !self.memory_vault.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "memoryVault.dismissProposal",
            json!({ "id": id }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove(&key);
                match res {
                    Ok(v) => {
                        this.memory_vault.status =
                            Some(MemoryVaultStatus::decode(&v["memoryVault"]));
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn run_memory_dreamer(&mut self, cx: &mut Context<Self>) {
        if !self.memory_vault.busy.insert("dream".to_owned()) {
            return;
        }
        cx.notify();
        let going = call_action(self.client.clone(), "memoryVault.dream", json!({}));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.memory_vault.busy.remove("dream");
                match res {
                    Ok(v) => {
                        this.memory_vault.status =
                            Some(MemoryVaultStatus::decode(&v["memoryVault"]));
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The `Memory` section shown inside `LibrarianHome` right above Settings
    /// whenever the runner has a vault (`memoryVault.status`'s `enabled`,
    /// false only from a runner from before 21 Dec 2026 with it off).
    pub(crate) fn render_librarian_memory_section(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let Some(status) = self.memory_vault.status.clone() else {
            return div().into_any_element();
        };
        let secondary = style::secondary_text(cx);
        let dreaming = self.memory_vault.busy.contains("dream") || status.dreamer.running;

        let header = h_flex()
            .w_full()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .text_size(px(17.))
                    .line_height(px(21.))
                    .font_semibold()
                    .child("Memory"),
            )
            .child(div().flex_1())
            .child(
                Button::new("librarian-memory-open-folder")
                    .small()
                    .outline()
                    .label("Open folder")
                    .tooltip("Reveal memory-vault in Finder")
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.open_memory_vault_folder(cx);
                    })),
            )
            .child(
                Button::new("librarian-memory-dream-now")
                    .small()
                    .outline()
                    .label(if dreaming {
                        "Updating…"
                    } else {
                        "Update memory now"
                    })
                    .loading(dreaming)
                    .disabled(dreaming)
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.run_memory_dreamer(cx);
                    })),
            );

        let updated_label = if dreaming {
            "Updating…".to_owned()
        } else if let Some(ms) = status.dreamer.last_run_ms {
            let rel = threadbear_core::sidebar::relative_short(ms, &Local::now());
            format!("Updated {rel}")
        } else {
            "Up to date".to_owned()
        };

        let summary_text = if dreaming {
            "Distilling durable lessons from recent threads…".to_owned()
        } else if let Some(ref err) = status.dreamer.last_error {
            format!("Last memory pass paused: {err}")
        } else if let Some(ref summary) = status.dreamer.last_summary {
            summary.clone()
        } else if status.dreamer.pending_threads > 0 {
            format!(
                "{} recent {} queued for the next background pass.",
                status.dreamer.pending_threads,
                if status.dreamer.pending_threads == 1 {
                    "thread"
                } else {
                    "threads"
                }
            )
        } else {
            "Shared memory stays in sync across models and runners in the background.".to_owned()
        };

        let files_count = status.files.len();
        let files_meta = format!(
            "{files_count} verified {}",
            if files_count == 1 { "file" } else { "files" }
        );

        let summary_card = v_flex()
            .w_full()
            .p(px(14.))
            .gap(px(8.))
            .rounded(px(10.))
            .border_1()
            .border_color(cx.theme().border)
            .bg(cx.theme().secondary.opacity(0.30))
            .child(
                h_flex()
                    .w_full()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(style::size::LABEL))
                            .line_height(px(17.))
                            .font_medium()
                            .child(files_meta),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .text_size(px(12.))
                            .line_height(px(16.))
                            .text_color(secondary)
                            .child(updated_label),
                    ),
            )
            .child(
                div()
                    .text_size(px(style::size::LABEL))
                    .line_height(px(18.))
                    .text_color(secondary)
                    .child(summary_text),
            );

        let mut section = v_flex().pt(px(8.)).gap(px(10.)).child(header);
        for prop in status.proposals {
            section = section.child(self.render_librarian_proposal_card(prop, cx));
        }
        section.child(summary_card).into_any_element()
    }

    fn render_librarian_proposal_card(
        &mut self,
        prop: VaultProposal,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let approving = self
            .memory_vault
            .busy
            .contains(&format!("approve:{}", prop.id));
        let dismissing = self
            .memory_vault
            .busy
            .contains(&format!("dismiss:{}", prop.id));
        let busy = approving || dismissing;
        let id_approve = prop.id.clone();
        let id_dismiss = prop.id.clone();

        let diff = rules::line_diff(&prop.current_text, &prop.proposed_text);
        let dark = cx.theme().is_dark();
        let add_bg = if dark {
            hsla(142. / 360., 0.55, 0.25, 0.35)
        } else {
            hsla(142. / 360., 0.65, 0.88, 0.7)
        };
        let del_bg = if dark {
            hsla(0., 0.60, 0.28, 0.35)
        } else {
            hsla(0., 0.70, 0.90, 0.7)
        };

        let mut diff_box = v_flex()
            .w_full()
            .p(px(10.))
            .rounded(px(7.))
            .border_1()
            .border_color(cx.theme().border)
            .bg(cx.theme().secondary.opacity(0.25))
            .font_family(cx.theme().mono_font_family.clone())
            .text_size(px(12.))
            .line_height(px(18.));

        for line in diff {
            let (prefix, bg) = match line.kind {
                DiffKind::Added => ("+ ", Some(add_bg)),
                DiffKind::Removed => ("- ", Some(del_bg)),
                DiffKind::Same => ("  ", None),
            };
            diff_box = diff_box.child(
                div()
                    .w_full()
                    .px(px(5.))
                    .rounded(px(3.))
                    .when_some(bg, |d, c| d.bg(c))
                    .child(format!("{prefix}{}", line.text)),
            );
        }

        v_flex()
            .w_full()
            .p(px(14.))
            .gap(px(10.))
            .rounded(px(10.))
            .border_1()
            .border_color(cx.theme().primary.opacity(0.45))
            .bg(cx.theme().primary.opacity(0.08))
            .child(
                h_flex()
                    .w_full()
                    .items_center()
                    .gap(px(10.))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(13.5))
                                    .line_height(px(18.))
                                    .font_semibold()
                                    .child(prop.target_path),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .line_height(px(16.))
                                    .text_color(secondary)
                                    .child(format!(
                                        "Proposed standing rule change · needs your OK ({})",
                                        rules::format_bytes(prop.bytes)
                                    )),
                            ),
                    )
                    .child(
                        h_flex()
                            .flex_none()
                            .gap(px(6.))
                            .items_center()
                            .child(
                                Button::new(SharedString::from(format!(
                                    "librarian-mem-dismiss-{}",
                                    prop.id
                                )))
                                .small()
                                .outline()
                                .label("Dismiss")
                                .loading(dismissing)
                                .disabled(busy)
                                .on_click(cx.listener(
                                    move |this, _: &ClickEvent, _, cx| {
                                        this.dismiss_memory_proposal(id_dismiss.clone(), cx);
                                    },
                                )),
                            )
                            .child(
                                Button::new(SharedString::from(format!(
                                    "librarian-mem-approve-{}",
                                    prop.id
                                )))
                                .primary()
                                .small()
                                .label("Approve rule")
                                .loading(approving)
                                .disabled(busy)
                                .on_click(cx.listener(
                                    move |this, _: &ClickEvent, _, cx| {
                                        this.approve_memory_proposal(id_approve.clone(), cx);
                                    },
                                )),
                            ),
                    ),
            )
            .child(diff_box)
            .into_any_element()
    }
}
