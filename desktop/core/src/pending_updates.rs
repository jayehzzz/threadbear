//! Explicit state machine for optimistic thread-summary updates (`threads.update`,
//! `threads.hibernateWhen`).
//!
//! Clicking Archive, Unarchive, Star, Snooze, Wake, Rename, or a composer chip
//! changes the thread's summary immediately, then waits on the runner's reply
//! (which for another runner's thread crosses Convex and takes a second or more).
//! Without a lifecycle per `(thread_id, field)`, any incoming `remoteThreads.updated`,
//! `thread.updated`, `threads.list`, or `remoteThreads.list` arriving while the
//! call is in flight — or before the remote runner's `ThreadIndex` flushes —
//! overwrites the optimistic state and flickers the thread back into the inbox.
//!
//! Each `(thread_id, field)` moves through three states in one place (`State::next`):
//! - `Idle` (absent): the runner's summary is shown as-is.
//! - `Pending`: the RPC is in flight; stale summaries never overwrite the field.
//!   Only non-matching incoming summaries update `rollback_seen` (so a relay's
//!   own synthetic `pending` overlay can never poison failure rollback).
//! - `Settling`: the RPC succeeded; shields the confirmed value until an
//!   authoritative summary reflects it (or the grace window expires).

use std::collections::HashMap;

use serde_json::Value;

use crate::inbox::{parse_ms, OutsideMark, Project, QuietlyArchived, ThreadSummary};

/// How long a confirmed update shields against stale snapshots on Desktop
/// while the remote runner's `ThreadIndex` (1 s batch) catches up or a local
/// runner restarts. The relay holds a longer 60 s shield against raw Convex
/// rows (`relay-overrides.ts`); keeping Desktop's settling window short ensures
/// fast external wakes (e.g. Librarian or short snoozes) are never pinned for
/// a minute even if Convex already flushed before the RPC reply arrived.
pub const SETTLE_MS: i64 = 5_000;

/// How long a rapid flip back to the wire's existing value (e.g. Archive then
/// Undo before the archive reached the index) shields against the earlier
/// change's delayed snapshot.
pub const FLIP_GRACE_MS: i64 = 5_000;

/// Sentinel timestamp used for "until runner restarts" and `hibernateWhen`
/// placeholders (matches `sidebar.rs` and `relay-overrides.ts`).
pub const UNTIL_RESTART: &str = "9999-12-31T00:00:00.000Z";

/// One logical field (or tightly coupled field group) of `ThreadSummary` that
/// `threads.update` / `threads.hibernateWhen` can change optimistically.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Field {
    Archived,
    Starred,
    Snooze,
    Title,
    Detached,
    PermissionMode,
    Outside,
    Model,
    Effort,
    Account,
    Provider,
    Cwd,
    CarryOnAtReset,
    WaitingForRoom,
    Projects,
    Share,
}

impl Field {
    pub const ALL: [Field; 16] = [
        Field::Archived,
        Field::Starred,
        Field::Snooze,
        Field::Title,
        Field::Detached,
        Field::PermissionMode,
        Field::Outside,
        Field::Model,
        Field::Effort,
        Field::Account,
        Field::Provider,
        Field::Cwd,
        Field::CarryOnAtReset,
        Field::WaitingForRoom,
        Field::Projects,
        Field::Share,
    ];

    /// Whether changing this field can move the thread's sidebar section or
    /// `wait_state`, so a stale `wait_state` from before the change must be
    /// dropped while the override is active.
    pub fn affects_wait_state(self) -> bool {
        matches!(
            self,
            Field::Archived | Field::Snooze | Field::WaitingForRoom
        )
    }

    pub fn is_setting(self) -> bool {
        matches!(self, Field::Account | Field::Model | Field::Effort)
    }

    pub fn read(self, t: &ThreadSummary) -> FieldValue {
        match self {
            Field::Archived => FieldValue::Archived {
                archived_at: t.archived_at.clone(),
                quietly_archived: t.quietly_archived.clone(),
            },
            Field::Starred => FieldValue::Starred(t.starred_at.clone()),
            Field::Snooze => FieldValue::Snooze {
                snoozed_until: t.snoozed_until.clone(),
                snoozed_until_restart: t.snoozed_until_restart,
                wake_when: t.wake_when.clone(),
                waiting_on: t.waiting_on.clone(),
                awaiting_app_restart: t.awaiting_app_restart,
                awaiting_runs: t.awaiting_runs,
            },
            Field::Title => FieldValue::Title(t.title.clone()),
            Field::Detached => FieldValue::Detached(t.detached),
            Field::PermissionMode => FieldValue::PermissionMode(t.permission_mode.clone()),
            Field::Outside => FieldValue::Outside(t.outside.clone()),
            Field::Model => FieldValue::Model {
                model: t.model.clone(),
                in_use: None,
            },
            Field::Effort => FieldValue::Effort {
                effort: t.effort.clone(),
                in_use: None,
            },
            Field::Account => FieldValue::Account {
                account_id: t.account_id.clone(),
                pool_id: t.pool_id.clone(),
            },
            Field::Provider => FieldValue::Provider(t.provider.clone()),
            Field::Cwd => FieldValue::Cwd(t.cwd.clone()),
            Field::CarryOnAtReset => FieldValue::CarryOnAtReset(t.carry_on_at_reset),
            Field::WaitingForRoom => FieldValue::WaitingForRoom(t.waiting_for_room.clone()),
            Field::Projects => FieldValue::Projects(t.projects.clone()),
            Field::Share => FieldValue::Share(t.share.clone()),
        }
    }

    fn diff(
        self,
        before: &ThreadSummary,
        after: &ThreadSummary,
    ) -> Option<(FieldValue, FieldValue)> {
        match self {
            Field::Model => {
                let clear_in_use = before.model_in_use.is_some() && after.model_in_use.is_none();
                if before.model == after.model && !clear_in_use {
                    return None;
                }
                Some((
                    FieldValue::Model {
                        model: before.model.clone(),
                        in_use: clear_in_use.then(|| before.model_in_use.clone()),
                    },
                    FieldValue::Model {
                        model: after.model.clone(),
                        in_use: clear_in_use.then_some(None),
                    },
                ))
            }
            Field::Effort => {
                let clear_in_use = before.effort_in_use.is_some() && after.effort_in_use.is_none();
                if before.effort == after.effort && !clear_in_use {
                    return None;
                }
                Some((
                    FieldValue::Effort {
                        effort: before.effort.clone(),
                        in_use: clear_in_use.then(|| before.effort_in_use.clone()),
                    },
                    FieldValue::Effort {
                        effort: after.effort.clone(),
                        in_use: clear_in_use.then_some(None),
                    },
                ))
            }
            _ => {
                let b = self.read(before);
                let a = self.read(after);
                (b != a).then_some((b, a))
            }
        }
    }
}

/// Typed snapshot of one `Field` for overlaying, applying confirmed replies,
/// or rolling back.
#[derive(Clone, Debug, PartialEq)]
pub enum FieldValue {
    Archived {
        archived_at: Option<String>,
        quietly_archived: Option<QuietlyArchived>,
    },
    Starred(Option<String>),
    Snooze {
        snoozed_until: Option<String>,
        snoozed_until_restart: Option<bool>,
        wake_when: Option<Value>,
        waiting_on: Option<Vec<Value>>,
        awaiting_app_restart: Option<bool>,
        awaiting_runs: Option<bool>,
    },
    Title(String),
    Detached(Option<bool>),
    PermissionMode(String),
    Outside(Option<OutsideMark>),
    Model {
        model: Option<String>,
        /// `None` leaves `model_in_use` untouched; `Some(v)` sets it (used to
        /// clear stale `model_in_use` on provider switch and restore it on fail).
        in_use: Option<Option<String>>,
    },
    Effort {
        effort: Option<String>,
        /// `None` leaves `effort_in_use` untouched; `Some(v)` sets it.
        in_use: Option<Option<String>>,
    },
    Account {
        account_id: String,
        pool_id: Option<String>,
    },
    Provider(String),
    Cwd(String),
    CarryOnAtReset(bool),
    WaitingForRoom(Option<Value>),
    Projects(Option<Vec<Project>>),
    Share(Option<Value>),
}

impl FieldValue {
    pub fn field(&self) -> Field {
        match self {
            FieldValue::Archived { .. } => Field::Archived,
            FieldValue::Starred(_) => Field::Starred,
            FieldValue::Snooze { .. } => Field::Snooze,
            FieldValue::Title(_) => Field::Title,
            FieldValue::Detached(_) => Field::Detached,
            FieldValue::PermissionMode(_) => Field::PermissionMode,
            FieldValue::Outside(_) => Field::Outside,
            FieldValue::Model { .. } => Field::Model,
            FieldValue::Effort { .. } => Field::Effort,
            FieldValue::Account { .. } => Field::Account,
            FieldValue::Provider(_) => Field::Provider,
            FieldValue::Cwd(_) => Field::Cwd,
            FieldValue::CarryOnAtReset(_) => Field::CarryOnAtReset,
            FieldValue::WaitingForRoom(_) => Field::WaitingForRoom,
            FieldValue::Projects(_) => Field::Projects,
            FieldValue::Share(_) => Field::Share,
        }
    }

    pub fn apply(&self, t: &mut ThreadSummary) {
        match self {
            FieldValue::Archived {
                archived_at,
                quietly_archived,
            } => {
                t.archived_at = archived_at.clone();
                t.quietly_archived = quietly_archived.clone();
            }
            FieldValue::Starred(v) => t.starred_at = v.clone(),
            FieldValue::Snooze {
                snoozed_until,
                snoozed_until_restart,
                wake_when,
                waiting_on,
                awaiting_app_restart,
                awaiting_runs,
            } => {
                t.snoozed_until = snoozed_until.clone();
                t.snoozed_until_restart = *snoozed_until_restart;
                t.wake_when = wake_when.clone();
                t.waiting_on = waiting_on.clone();
                t.awaiting_app_restart = *awaiting_app_restart;
                t.awaiting_runs = *awaiting_runs;
            }
            FieldValue::Title(v) => t.title = v.clone(),
            FieldValue::Detached(v) => t.detached = *v,
            FieldValue::PermissionMode(v) => t.permission_mode = v.clone(),
            FieldValue::Outside(v) => t.outside = v.clone(),
            FieldValue::Model { model, in_use } => {
                t.model = model.clone();
                if let Some(v) = in_use {
                    t.model_in_use = v.clone();
                }
            }
            FieldValue::Effort { effort, in_use } => {
                t.effort = effort.clone();
                if let Some(v) = in_use {
                    t.effort_in_use = v.clone();
                }
            }
            FieldValue::Account {
                account_id,
                pool_id,
            } => {
                t.account_id = account_id.clone();
                t.pool_id = pool_id.clone();
            }
            FieldValue::Provider(v) => t.provider = v.clone(),
            FieldValue::Cwd(v) => t.cwd = v.clone(),
            FieldValue::CarryOnAtReset(v) => t.carry_on_at_reset = *v,
            FieldValue::WaitingForRoom(v) => t.waiting_for_room = v.clone(),
            FieldValue::Projects(v) => t.projects = v.clone(),
            FieldValue::Share(v) => t.share = v.clone(),
        }
    }

    fn snoozed_until(&self) -> Option<&str> {
        match self {
            FieldValue::Snooze { snoozed_until, .. } => snoozed_until.as_deref(),
            _ => None,
        }
    }

    fn is_put_away_placeholder(&self, remote: bool) -> bool {
        match self {
            FieldValue::Snooze {
                snoozed_until,
                wake_when,
                ..
            } => {
                let pending = wake_when
                    .as_ref()
                    .and_then(|w| w.get("pending"))
                    .and_then(Value::as_bool)
                    == Some(true);
                // Local topic-only wakes resolve with `snoozed_until = UNTIL_RESTART`
                // and a non-pending `wake_when: { said, topic }`; only pending
                // "Thinking…" or a remote relay's bare `UNTIL_RESTART` fallback
                // (no `wake_when`) is still a placeholder.
                pending
                    || (remote
                        && snoozed_until.as_deref() == Some(UNTIL_RESTART)
                        && wake_when.is_none())
            }
            _ => false,
        }
    }

    /// Merges a server-confirmed `reply` value with the optimistic `pending`
    /// value, preserving:
    /// - `in_use: Some(None)` when a provider switch cleared `model_in_use` / `effort_in_use`
    /// - `pending.provider` on remote cross-provider account switches (the
    ///   relay's `done.result` omits `provider`, so `reply.provider` is still
    ///   the stale `ThreadIndex` value until the remote runner flushes)
    fn merge_confirmed(
        pending: FieldValue,
        fallback: &FieldValue,
        confirmed: Option<FieldValue>,
        remote: bool,
    ) -> FieldValue {
        let Some(confirmed) = confirmed else {
            return pending;
        };
        match (pending, confirmed) {
            (
                FieldValue::Model {
                    in_use: Some(None), ..
                },
                FieldValue::Model { model, .. },
            ) => FieldValue::Model {
                model,
                in_use: Some(None),
            },
            (
                FieldValue::Effort {
                    in_use: Some(None), ..
                },
                FieldValue::Effort { effort, .. },
            ) => FieldValue::Effort {
                effort,
                in_use: Some(None),
            },
            (FieldValue::Provider(p_prov), FieldValue::Provider(c_prov)) => {
                let fb_prov = match fallback {
                    FieldValue::Provider(p) => Some(p.as_str()),
                    _ => None,
                };
                if remote && fb_prov.is_some_and(|fb| fb != p_prov && fb == c_prov) {
                    FieldValue::Provider(p_prov)
                } else {
                    FieldValue::Provider(c_prov)
                }
            }
            (_, c) => c,
        }
    }
}

fn normalized_projects(list: Option<&[Project]>) -> Vec<(&str, bool)> {
    let mut v: Vec<(&str, bool)> = list
        .unwrap_or(&[])
        .iter()
        .map(|p| (p.id.as_str(), p.pinned))
        .collect();
    v.sort();
    v
}

/// Whether an authoritative incoming field value reflects `target`.
/// Archive and Star compare presence (local vs remote timestamps differ);
/// Snooze compares parsed epoch ms plus auxiliary snooze/wait flags (or any
/// real non-placeholder new snooze timestamp for `put_away`).
pub fn matches_value(
    incoming: &FieldValue,
    target: &FieldValue,
    put_away: bool,
    was_snoozed: Option<&str>,
) -> bool {
    match (incoming, target) {
        (
            FieldValue::Archived {
                archived_at: inc,
                quietly_archived: inc_q,
            },
            FieldValue::Archived {
                archived_at: tgt,
                quietly_archived: tgt_q,
            },
        ) => inc.is_some() == tgt.is_some() && (tgt_q.is_some() || inc_q.is_none()),
        (FieldValue::Starred(inc), FieldValue::Starred(tgt)) => inc.is_some() == tgt.is_some(),
        (
            FieldValue::Snooze {
                snoozed_until: inc,
                snoozed_until_restart: inc_restart,
                wake_when: inc_wake,
                waiting_on: inc_wait,
                awaiting_app_restart: inc_app_restart,
                awaiting_runs: inc_runs,
            },
            FieldValue::Snooze {
                snoozed_until: tgt,
                snoozed_until_restart: tgt_restart,
                wake_when: tgt_wake,
                waiting_on: tgt_wait,
                awaiting_app_restart: tgt_app_restart,
                awaiting_runs: tgt_runs,
            },
        ) => {
            if put_away {
                let pending = inc_wake
                    .as_ref()
                    .and_then(|w| w.get("pending"))
                    .and_then(Value::as_bool)
                    == Some(true);
                inc.is_some() && !pending && inc.as_deref() != was_snoozed
            } else {
                let time_eq = match (inc.as_deref(), tgt.as_deref()) {
                    (None, None) => true,
                    (Some(a), Some(b)) => match (parse_ms(a), parse_ms(b)) {
                        (Some(ma), Some(mb)) => ma == mb,
                        _ => a == b,
                    },
                    _ => false,
                };
                time_eq
                    && inc_restart == tgt_restart
                    && inc_wake.is_some() == tgt_wake.is_some()
                    && inc_wait.is_some() == tgt_wait.is_some()
                    && inc_app_restart == tgt_app_restart
                    && inc_runs == tgt_runs
            }
        }
        (FieldValue::Title(a), FieldValue::Title(b)) => a == b,
        (FieldValue::Detached(a), FieldValue::Detached(b)) => a == b,
        (FieldValue::PermissionMode(a), FieldValue::PermissionMode(b)) => a == b,
        (FieldValue::Outside(a), FieldValue::Outside(b)) => a == b,
        (FieldValue::Model { model: a, .. }, FieldValue::Model { model: b, .. }) => a == b,
        (FieldValue::Effort { effort: a, .. }, FieldValue::Effort { effort: b, .. }) => a == b,
        (
            FieldValue::Account {
                account_id: a_id,
                pool_id: a_pool,
            },
            FieldValue::Account {
                account_id: b_id,
                pool_id: b_pool,
            },
        ) => a_id == b_id && a_pool == b_pool,
        (FieldValue::Provider(a), FieldValue::Provider(b)) => a == b,
        (FieldValue::Cwd(a), FieldValue::Cwd(b)) => a == b,
        (FieldValue::CarryOnAtReset(a), FieldValue::CarryOnAtReset(b)) => a == b,
        (FieldValue::WaitingForRoom(a), FieldValue::WaitingForRoom(b)) => {
            a.is_some() == b.is_some()
        }
        (FieldValue::Projects(a), FieldValue::Projects(b)) => {
            normalized_projects(a.as_deref()) == normalized_projects(b.as_deref())
        }
        (FieldValue::Share(a), FieldValue::Share(b)) => a == b,
        _ => false,
    }
}

/// Lifecycle state of one optimistic field change on one thread.
#[derive(Clone, Debug, PartialEq)]
pub enum State {
    /// Request is in flight (`threads.update` / `threads.hibernateWhen`).
    Pending {
        token: u64,
        value: FieldValue,
        /// Authoritative baseline restored if this request fails and no newer
        /// non-matching authoritative summary arrived meanwhile.
        fallback: FieldValue,
        /// Highest superseded token whose confirmation updated `fallback`, so
        /// out-of-order confirmations on 3+ rapid toggles never regress `fallback`.
        fallback_token: u64,
        /// Expiry deadline of the earlier confirmed `fallback` (if any), so
        /// failing this superseding command restores `fallback` back into
        /// `Settling` while it is still live.
        fallback_expires_at: Option<i64>,
        /// Latest *non-matching* authoritative value observed while in flight.
        /// Ignoring values that match `value` prevents a relay's own synthetic
        /// `pending` overlay from poisoning failure rollback.
        rollback_seen: Option<FieldValue>,
        /// True if an incoming summary matching `value` arrived while in flight.
        /// Used on local threads (no Convex lag) to converge straight to `Idle`
        /// on confirm; ignored on remote threads where it may be a relay overlay.
        saw_matching_update: bool,
        /// Whether the thread runs on another runner (relayed through Convex).
        remote: bool,
        /// True when this request superseded an already-active override on the
        /// same field (e.g. Archive -> Undo).
        prior_in_flight: bool,
        /// True for `threads.hibernateWhen` while awaiting a real wake time.
        put_away: bool,
    },
    /// Request succeeded; shielding the confirmed value until the authoritative
    /// stream reflects it or `expires_at` passes.
    Settling {
        token: u64,
        value: FieldValue,
        expires_at: i64,
        /// True once an authoritative summary has differed from `value`.
        saw_different: bool,
        put_away: bool,
        was_snoozed: Option<String>,
        /// Latest differing authoritative value suppressed during `Settling`,
        /// restored on `Tick` expiry so an external update is never lost.
        suppressed: Option<FieldValue>,
    },
}

/// Events that move one field's state machine.
pub enum Step<'a> {
    Start {
        token: u64,
        value: FieldValue,
        current_authoritative: FieldValue,
        remote: bool,
        put_away: bool,
    },
    Confirm {
        token: u64,
        confirmed: Option<FieldValue>,
        now_ms: i64,
    },
    Fail {
        token: u64,
        now_ms: i64,
    },
    Observe {
        incoming: &'a FieldValue,
        now_ms: i64,
    },
    Tick {
        now_ms: i64,
    },
}

/// Side effect of one state transition.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    None,
    /// Overlay the active value onto the summary.
    Overlay,
    /// Authoritative incoming summary wins (override converged or expired).
    KeepIncoming,
    /// This `token` was the active one and confirmed with `FieldValue`.
    Confirmed(FieldValue),
    /// This `token` had already been superseded by a newer mutation.
    Superseded,
    /// Request failed; restore this authoritative value on the thread summary.
    Rollback(FieldValue),
    /// Settling TTL expired on a tick; if a differing authoritative value was
    /// suppressed during settling, restore it onto `self.threads`.
    Expired(Option<FieldValue>),
}

impl State {
    pub fn token(&self) -> u64 {
        match self {
            State::Pending { token, .. } | State::Settling { token, .. } => *token,
        }
    }

    pub fn value(&self) -> &FieldValue {
        match self {
            State::Pending { value, .. } | State::Settling { value, .. } => value,
        }
    }

    /// The single transition function for one `(thread_id, field)` lifecycle.
    pub fn next(current: Option<State>, step: Step<'_>) -> (Option<State>, Effect) {
        match step {
            Step::Start {
                token,
                value,
                current_authoritative,
                remote,
                put_away,
            } => Self::on_start(
                current,
                token,
                value,
                current_authoritative,
                remote,
                put_away,
            ),
            Step::Confirm {
                token,
                confirmed,
                now_ms,
            } => Self::on_confirm(current, token, confirmed, now_ms),
            Step::Fail { token, now_ms } => Self::on_fail(current, token, now_ms),
            Step::Observe { incoming, now_ms } => Self::on_observe(current, incoming, now_ms),
            Step::Tick { now_ms } => match current {
                Some(State::Settling {
                    expires_at,
                    suppressed,
                    ..
                }) if now_ms >= expires_at => (None, Effect::Expired(suppressed)),
                cur => (cur, Effect::None),
            },
        }
    }

    fn on_start(
        current: Option<State>,
        token: u64,
        value: FieldValue,
        current_authoritative: FieldValue,
        remote: bool,
        put_away: bool,
    ) -> (Option<State>, Effect) {
        let (fallback, fallback_token, fallback_expires_at, prior_in_flight) = match current {
            None => (current_authoritative, 0, None, false),
            Some(State::Pending {
                fallback,
                fallback_token,
                fallback_expires_at,
                rollback_seen,
                ..
            }) => (
                rollback_seen.unwrap_or(fallback),
                fallback_token,
                fallback_expires_at,
                true,
            ),
            Some(State::Settling {
                token: prev_token,
                value: prev_confirmed,
                expires_at,
                ..
            }) => (prev_confirmed, prev_token, Some(expires_at), true),
        };
        (
            Some(State::Pending {
                token,
                value,
                fallback,
                fallback_token,
                fallback_expires_at,
                rollback_seen: None,
                saw_matching_update: false,
                remote,
                prior_in_flight,
                put_away,
            }),
            Effect::Overlay,
        )
    }

    fn on_confirm(
        current: Option<State>,
        token: u64,
        confirmed: Option<FieldValue>,
        now_ms: i64,
    ) -> (Option<State>, Effect) {
        let Some(State::Pending {
            token: cur,
            value,
            fallback,
            fallback_token,
            fallback_expires_at,
            rollback_seen,
            saw_matching_update,
            remote,
            prior_in_flight,
            put_away,
        }) = current
        else {
            return (current, Effect::Superseded);
        };
        if token != cur {
            let (new_fallback, new_fb_tok, new_fb_exp, new_rb_seen) = if token > fallback_token {
                (
                    confirmed.unwrap_or(fallback),
                    token,
                    Some(now_ms + SETTLE_MS),
                    None,
                )
            } else {
                (fallback, fallback_token, fallback_expires_at, rollback_seen)
            };
            return (
                Some(State::Pending {
                    token: cur,
                    value,
                    fallback: new_fallback,
                    fallback_token: new_fb_tok,
                    fallback_expires_at: new_fb_exp,
                    rollback_seen: new_rb_seen,
                    saw_matching_update,
                    remote,
                    prior_in_flight,
                    put_away,
                }),
                Effect::Superseded,
            );
        }
        let final_value = FieldValue::merge_confirmed(value, &fallback, confirmed, remote);
        let still_put_away = put_away && final_value.is_put_away_placeholder(remote);
        let was_snoozed = fallback.snoozed_until().map(str::to_owned);
        let already_caught_up = !remote && !prior_in_flight && saw_matching_update;
        let noop_from_fallback = !prior_in_flight
            && rollback_seen.is_none()
            && !still_put_away
            && matches_value(&fallback, &final_value, false, was_snoozed.as_deref());
        if already_caught_up || noop_from_fallback {
            return (None, Effect::Confirmed(final_value));
        }
        let saw_different = if prior_in_flight {
            rollback_seen.as_ref().is_some_and(|seen| {
                !matches_value(seen, &final_value, still_put_away, was_snoozed.as_deref())
            })
        } else {
            true
        };
        let ttl = if saw_different {
            SETTLE_MS
        } else {
            FLIP_GRACE_MS
        };
        (
            Some(State::Settling {
                token,
                value: final_value.clone(),
                expires_at: now_ms + ttl,
                saw_different,
                put_away: still_put_away,
                was_snoozed,
                suppressed: None,
            }),
            Effect::Confirmed(final_value),
        )
    }

    fn on_fail(current: Option<State>, token: u64, now_ms: i64) -> (Option<State>, Effect) {
        match current {
            Some(State::Pending {
                token: cur,
                fallback,
                fallback_token,
                fallback_expires_at,
                rollback_seen,
                ..
            }) if token == cur => {
                // If an earlier confirmed update is still within its settling
                // window, restore its Settling shield alongside the rollback so
                // a reconnect/stale snapshot cannot flicker back past it.
                if fallback_token > 0 && fallback_expires_at.is_some_and(|exp| now_ms < exp) {
                    let exp = fallback_expires_at.unwrap_or(now_ms);
                    return (
                        Some(State::Settling {
                            token: fallback_token,
                            value: fallback.clone(),
                            expires_at: exp,
                            saw_different: true,
                            put_away: false,
                            was_snoozed: None,
                            suppressed: None,
                        }),
                        Effect::Rollback(fallback),
                    );
                }
                (None, Effect::Rollback(rollback_seen.unwrap_or(fallback)))
            }
            other => (other, Effect::Superseded),
        }
    }

    fn on_observe(
        current: Option<State>,
        incoming: &FieldValue,
        now_ms: i64,
    ) -> (Option<State>, Effect) {
        match current {
            None => (None, Effect::KeepIncoming),
            Some(State::Pending {
                token,
                value,
                fallback,
                fallback_token,
                fallback_expires_at,
                rollback_seen,
                saw_matching_update,
                remote,
                prior_in_flight,
                put_away,
            }) => {
                let matches = matches_value(incoming, &value, put_away, fallback.snoozed_until());
                // Only record `rollback_seen` when:
                // - incoming differs from our optimistic `value` (so a relay's
                //   own synthetic `pending` overlay can never poison rollback), AND
                // - `fallback_token == 0` (when an earlier RPC already confirmed
                //   `fallback`, stale pre-`fallback` snapshots from Convex must
                //   not overwrite that confirmed baseline).
                let new_rb_seen = if matches || fallback_token > 0 {
                    rollback_seen
                } else {
                    Some(incoming.clone())
                };
                (
                    Some(State::Pending {
                        token,
                        value,
                        fallback,
                        fallback_token,
                        fallback_expires_at,
                        rollback_seen: new_rb_seen,
                        saw_matching_update: saw_matching_update || matches,
                        remote,
                        prior_in_flight,
                        put_away,
                    }),
                    Effect::Overlay,
                )
            }
            Some(State::Settling {
                token,
                value,
                expires_at,
                saw_different,
                put_away,
                was_snoozed,
                suppressed,
            }) => {
                if now_ms >= expires_at {
                    return (None, Effect::KeepIncoming);
                }
                let caught_up = matches_value(incoming, &value, put_away, was_snoozed.as_deref());
                if caught_up {
                    if saw_different {
                        return (None, Effect::KeepIncoming);
                    }
                    return (
                        Some(State::Settling {
                            token,
                            value,
                            expires_at,
                            saw_different: false,
                            put_away,
                            was_snoozed,
                            suppressed,
                        }),
                        Effect::Overlay,
                    );
                }
                (
                    Some(State::Settling {
                        token,
                        value,
                        expires_at,
                        saw_different: true,
                        put_away,
                        was_snoozed,
                        suppressed: Some(incoming.clone()),
                    }),
                    Effect::Overlay,
                )
            }
        }
    }
}

/// Applies field values (confirmed or rolled-back) to `summary`, clearing
/// stale `wait_state` if any applied field affects section/wait_state.
pub fn apply_fields(summary: &mut ThreadSummary, values: &[FieldValue]) {
    let mut clears_wait = false;
    for value in values {
        if value.field().affects_wait_state() {
            clears_wait = true;
        }
        value.apply(summary);
    }
    if clears_wait {
        summary.wait_state = None;
    }
}

/// Result of confirming one RPC token against `PendingUpdates`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConfirmOutcome {
    /// True if `token` was still the active token for at least one field.
    pub was_current: bool,
    /// Confirmed field values belonging to `token` (plus coupled settings
    /// fields from `reply` not owned by another active token).
    pub applied: Vec<FieldValue>,
}

/// Tracks active optimistic thread-summary updates across all threads.
#[derive(Clone, Debug, Default)]
pub struct PendingUpdates {
    by_thread: HashMap<String, HashMap<Field, State>>,
    next_token: u64,
}

impl PendingUpdates {
    /// Records every field that changed between `before` and `after` as
    /// `Pending` under one fresh token. Returns `None` if nothing changed.
    pub fn begin(
        &mut self,
        before: &ThreadSummary,
        after: &ThreadSummary,
        put_away: bool,
    ) -> Option<u64> {
        let mut diffs = Vec::new();
        for field in Field::ALL {
            if let Some((old_val, new_val)) = field.diff(before, after) {
                diffs.push((field, old_val, new_val));
            }
        }
        if diffs.is_empty() {
            return None;
        }
        self.next_token += 1;
        let token = self.next_token;
        let remote = after.is_remote();
        let fields = self.by_thread.entry(after.id.clone()).or_default();
        for (field, old_val, new_val) in diffs {
            let cur = fields.remove(&field);
            let (next, _) = State::next(
                cur,
                Step::Start {
                    token,
                    value: new_val,
                    current_authoritative: old_val,
                    remote,
                    put_away: put_away && field == Field::Snooze,
                },
            );
            if let Some(st) = next {
                fields.insert(field, st);
            }
        }
        if fields.is_empty() {
            self.by_thread.remove(&after.id);
        }
        Some(token)
    }

    /// Confirms the request identified by `token`, returning only the field
    /// values belonging to `token` (plus any server-adjusted coupled settings
    /// not owned by another token, which are also shielded in `Settling` on
    /// remote threads).
    pub fn confirm(
        &mut self,
        thread_id: &str,
        token: u64,
        current: Option<&ThreadSummary>,
        reply: Option<&ThreadSummary>,
        now_ms: i64,
    ) -> ConfirmOutcome {
        let Some(fields) = self.by_thread.get_mut(thread_id) else {
            return ConfirmOutcome::default();
        };
        let keys: Vec<Field> = fields.keys().copied().collect();
        let mut outcome = ConfirmOutcome::default();
        let mut confirmed_setting = false;
        let mut confirmed_fields = Vec::new();
        for field in keys {
            let cur = fields.remove(&field);
            let confirmed = reply.map(|r| field.read(r));
            let (next, effect) = State::next(
                cur,
                Step::Confirm {
                    token,
                    confirmed,
                    now_ms,
                },
            );
            if let Effect::Confirmed(val) = effect {
                outcome.was_current = true;
                if field.is_setting() {
                    confirmed_setting = true;
                }
                confirmed_fields.push(field);
                outcome.applied.push(val);
            }
            if let Some(st) = next {
                fields.insert(field, st);
            }
        }
        // When a login/model/effort change confirms, the server may have also
        // adjusted a coupled setting (e.g. dropping an unsupported effort or
        // substituting a login's default model): apply and shield coupled
        // settings from `reply` that differ from `current` and aren't owned by
        // another active override.
        if confirmed_setting {
            if let Some(r) = reply {
                let remote = current.is_some_and(ThreadSummary::is_remote) || r.is_remote();
                for coupled in [Field::Account, Field::Model, Field::Effort] {
                    if confirmed_fields.contains(&coupled) {
                        continue;
                    }
                    // Skip only if a NEWER command owns this coupled field; if
                    // an OLDER still-pending/settling command owns it, supersede
                    // it so the older command's late reply can't overwrite this.
                    if fields.get(&coupled).is_some_and(|st| st.token() > token) {
                        continue;
                    }
                    let val = coupled.read(r);
                    let had_older = fields.remove(&coupled).is_some();
                    if !had_older && current.is_some_and(|c| coupled.read(c) == val) {
                        continue;
                    }
                    if remote || had_older {
                        fields.insert(
                            coupled,
                            State::Settling {
                                token,
                                value: val.clone(),
                                expires_at: now_ms + SETTLE_MS,
                                saw_different: true,
                                put_away: false,
                                was_snoozed: None,
                                suppressed: None,
                            },
                        );
                    }
                    outcome.applied.push(val);
                }
            }
        }
        if fields.is_empty() {
            self.by_thread.remove(thread_id);
        }
        outcome
    }

    /// Applies settings fields from a non-optimistic `threads.update` reply
    /// (where `begin` returned `None`, e.g. `header.rs:switch_account`) without
    /// touching `Provider` (which remote replies leave stale) or unrelated
    /// fields like `Archived` or `Starred`.
    pub fn confirm_untracked_settings(
        &mut self,
        current: &ThreadSummary,
        reply: &ThreadSummary,
        now_ms: i64,
    ) -> Vec<FieldValue> {
        self.next_token += 1;
        let token = self.next_token;
        let remote = current.is_remote() || reply.is_remote();
        let fields = self.by_thread.entry(current.id.clone()).or_default();
        let mut applied = Vec::new();
        for field in [
            Field::Account,
            Field::Model,
            Field::Effort,
            Field::WaitingForRoom,
            Field::Cwd,
        ] {
            if fields.contains_key(&field) {
                continue;
            }
            let val = field.read(reply);
            if field.read(current) == val {
                continue;
            }
            if remote {
                fields.insert(
                    field,
                    State::Settling {
                        token,
                        value: val.clone(),
                        expires_at: now_ms + SETTLE_MS,
                        saw_different: true,
                        put_away: false,
                        was_snoozed: None,
                        suppressed: None,
                    },
                );
            }
            applied.push(val);
        }
        if fields.is_empty() {
            self.by_thread.remove(&current.id);
        }
        applied
    }

    /// Applies ONLY `Field::Share` from a `threads.share` reply (shielding it
    /// in `Settling` on both local and remote threads so neither an in-flight
    /// `threads.list` nor a stale `thread.updated` can revert it) without
    /// overwriting unrelated already-settled fields.
    pub fn confirm_untracked_share(
        &mut self,
        current: &ThreadSummary,
        reply: &ThreadSummary,
        now_ms: i64,
    ) -> Option<FieldValue> {
        let val = Field::Share.read(reply);
        if Field::Share.read(current) == val {
            return None;
        }
        self.next_token += 1;
        let token = self.next_token;
        self.by_thread
            .entry(current.id.clone())
            .or_default()
            .insert(
                Field::Share,
                State::Settling {
                    token,
                    value: val.clone(),
                    expires_at: now_ms + SETTLE_MS,
                    saw_different: true,
                    put_away: false,
                    was_snoozed: None,
                    suppressed: None,
                },
            );
        Some(val)
    }

    /// Applies ONLY `Field::Projects` from a non-optimistic `threads.setProjects`
    /// reply (`begin` returned `None`), refusing to overwrite any active newer
    /// override on `Field::Projects` and shielding the change in `Settling`.
    pub fn confirm_untracked_projects(
        &mut self,
        current: &ThreadSummary,
        reply: &ThreadSummary,
        now_ms: i64,
    ) -> Option<FieldValue> {
        if self
            .by_thread
            .get(&current.id)
            .is_some_and(|f| f.contains_key(&Field::Projects))
        {
            return None;
        }
        let val = Field::Projects.read(reply);
        if matches_value(&Field::Projects.read(current), &val, false, None) {
            return None;
        }
        self.next_token += 1;
        let token = self.next_token;
        self.by_thread
            .entry(current.id.clone())
            .or_default()
            .insert(
                Field::Projects,
                State::Settling {
                    token,
                    value: val.clone(),
                    expires_at: now_ms + SETTLE_MS,
                    saw_different: true,
                    put_away: false,
                    was_snoozed: None,
                    suppressed: None,
                },
            );
        Some(val)
    }

    /// Fails the request identified by `token`, returning every field value
    /// that must be rolled back on `self.threads[thread_id]`.
    pub fn fail(&mut self, thread_id: &str, token: u64, now_ms: i64) -> Vec<FieldValue> {
        let Some(fields) = self.by_thread.get_mut(thread_id) else {
            return Vec::new();
        };
        let keys: Vec<Field> = fields.keys().copied().collect();
        let mut rollback = Vec::new();
        for field in keys {
            let cur = fields.remove(&field);
            let (next, effect) = State::next(cur, Step::Fail { token, now_ms });
            if let Effect::Rollback(val) = effect {
                rollback.push(val);
            }
            if let Some(st) = next {
                fields.insert(field, st);
            }
        }
        if fields.is_empty() {
            self.by_thread.remove(thread_id);
        }
        rollback
    }

    /// Read-only overlay used when re-applying a cached `remote.index` after a
    /// local `threads.list` or `thread.deleted`, so cached rows never advance
    /// `Step::Observe` and prematurely clear `Settling`.
    pub fn overlay_only(&self, summary: &mut ThreadSummary, now_ms: i64) {
        let Some(fields) = self.by_thread.get(&summary.id) else {
            return;
        };
        let mut clears_wait = false;
        for (&field, state) in fields {
            if let State::Settling { expires_at, .. } = state {
                if now_ms >= *expires_at {
                    continue;
                }
            }
            state.value().apply(summary);
            if field.affects_wait_state() {
                clears_wait = true;
            }
        }
        if clears_wait {
            summary.wait_state = None;
        }
    }

    /// Expires settled overrides past their deadline, returning any suppressed
    /// authoritative field values that should now be restored onto `self.threads`.
    pub fn expire(&mut self, now_ms: i64) -> Vec<(String, Vec<FieldValue>)> {
        let mut restored = Vec::new();
        self.by_thread.retain(|id, fields| {
            let keys: Vec<Field> = fields.keys().copied().collect();
            let mut vals = Vec::new();
            for field in keys {
                let cur = fields.remove(&field);
                let (next, effect) = State::next(cur, Step::Tick { now_ms });
                if let Effect::Expired(Some(val)) = effect {
                    vals.push(val);
                }
                if let Some(st) = next {
                    fields.insert(field, st);
                }
            }
            if !vals.is_empty() {
                restored.push((id.clone(), vals));
            }
            !fields.is_empty()
        });
        restored
    }

    /// Nothing pending, settling or held for any thread.
    pub fn is_empty(&self) -> bool {
        self.by_thread.is_empty()
    }

    pub fn has_settling(&self) -> bool {
        self.by_thread
            .values()
            .any(|fields| fields.values().any(|s| matches!(s, State::Settling { .. })))
    }

    /// Reconciles an incoming authoritative summary (`thread.updated`,
    /// `threads.list`, or another call's reply) against active overrides,
    /// overlaying any still-pending or settling fields and dropping stale
    /// `wait_state`.
    pub fn dress(&mut self, summary: &mut ThreadSummary, now_ms: i64) {
        self.dress_with(summary, now_ms, false);
    }

    /// Reconciles a fresh `remoteThreads.list` / `remoteThreads.updated` row:
    /// `ThreadIndex` never carries `share` (`keep_local_marks` copies `old.share`),
    /// so `Field::Share` is overlaid read-only without advancing `Observe` and
    /// prematurely disarming its `Settling` shield.
    pub fn dress_remote_index(&mut self, summary: &mut ThreadSummary, now_ms: i64) {
        self.dress_with(summary, now_ms, true);
    }

    fn dress_with(&mut self, summary: &mut ThreadSummary, now_ms: i64, omit_share_observe: bool) {
        let Some(fields) = self.by_thread.get_mut(&summary.id) else {
            return;
        };
        let keys: Vec<Field> = fields.keys().copied().collect();
        let mut clears_wait = false;
        for field in keys {
            if omit_share_observe && field == Field::Share {
                if let Some(st) = fields.get(&field) {
                    let expired =
                        matches!(st, State::Settling { expires_at, .. } if now_ms >= *expires_at);
                    if !expired {
                        st.value().apply(summary);
                    }
                }
                continue;
            }
            let cur = fields.remove(&field);
            let incoming = field.read(summary);
            let (next, effect) = State::next(
                cur,
                Step::Observe {
                    incoming: &incoming,
                    now_ms,
                },
            );
            if effect == Effect::Overlay {
                if let Some(ref st) = next {
                    st.value().apply(summary);
                    if field.affects_wait_state() {
                        clears_wait = true;
                    }
                }
            }
            if let Some(st) = next {
                fields.insert(field, st);
            }
        }
        if clears_wait {
            summary.wait_state = None;
        }
        if fields.is_empty() {
            self.by_thread.remove(&summary.id);
        }
    }

    pub fn forget(&mut self, thread_id: &str) {
        self.by_thread.remove(thread_id);
    }

    pub fn threads(&self) -> Vec<String> {
        self.by_thread.keys().cloned().collect()
    }

    pub fn has(&self, thread_id: &str) -> bool {
        self.by_thread.contains_key(thread_id)
    }

    pub fn clears_wait_state(&self, thread_id: &str) -> bool {
        self.by_thread
            .get(thread_id)
            .is_some_and(|fields| fields.keys().any(|f| f.affects_wait_state()))
    }

    pub fn state_of(&self, thread_id: &str, field: Field) -> Option<&State> {
        self.by_thread.get(thread_id)?.get(&field)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn thread(id: &str) -> ThreadSummary {
        let mut t: ThreadSummary = serde_json::from_value(json!({
            "id": id,
            "title": "Investigate runner update failure",
            "cwd": "/home/mike",
            "accountId": "codex-main",
            "provider": "codex",
            "status": "idle",
            "needsYou": false,
            "waitState": "done",
            "lastActivityAt": "2026-11-30T01:00:00Z",
            "preview": "old preview",
            "lastSeq": 10,
            "lastSeenSeq": 10
        }))
        .unwrap();
        t.runner_id = Some("hetzner".into());
        t
    }

    fn local_thread(id: &str) -> ThreadSummary {
        let mut t = thread(id);
        t.runner_id = None;
        t
    }

    #[test]
    fn archiving_a_remote_thread_never_flickers_across_stale_snapshots() {
        let mut p = PendingUpdates::default();
        let before = thread("t1");
        let mut after = before.clone();
        after.archived_at = Some("2026-11-30T01:58:00Z".into());

        // 1. Click Archive -> Pending
        let tok = p.begin(&before, &after, false).unwrap();
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Pending { token, .. }) if *token == tok
        ));

        // 2. Stale remoteThreads.updated arrives WHILE RPC is in flight
        let mut stale = thread("t1");
        stale.preview = "fresh preview".into();
        p.dress(&mut stale, 1_000);
        assert_eq!(stale.archived_at.as_deref(), Some("2026-11-30T01:58:00Z"));
        assert_eq!(stale.wait_state, None, "stale waitState dropped");
        assert_eq!(stale.preview, "fresh preview", "other fields stay fresh");

        // 3. Relay's own publishSummary thread.updated arrives before RPC reply:
        // on remote threads it must NOT bypass Desktop's Settling shield.
        let mut relay_push = thread("t1");
        relay_push.archived_at = Some("2026-11-30T01:58:01Z".into());
        p.dress(&mut relay_push, 1_900);

        // 4. RPC confirms with { thread } -> enters Settling (not Idle)
        let mut reply = thread("t1");
        reply.archived_at = Some("2026-11-30T01:58:01Z".into());
        reply.wait_state = None;
        let out = p.confirm("t1", tok, Some(&after), Some(&reply), 2_000);
        assert!(out.was_current);
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Settling {
                saw_different: true,
                ..
            })
        ));

        // 5. Another stale remoteThreads.updated arrives before remote ThreadIndex flushes
        let mut stale2 = thread("t1");
        p.dress(&mut stale2, 2_500);
        assert_eq!(stale2.archived_at.as_deref(), Some("2026-11-30T01:58:01Z"));
        assert_eq!(stale2.wait_state, None);

        // 6. Remote ThreadIndex finally flushes archivedAt -> converges to Idle
        let mut synced = thread("t1");
        synced.archived_at = Some("2026-11-30T01:58:02Z".into());
        synced.wait_state = Some("archived".into());
        p.dress(&mut synced, 3_500);
        assert_eq!(synced.archived_at.as_deref(), Some("2026-11-30T01:58:02Z"));
        assert_eq!(synced.wait_state.as_deref(), Some("archived"));
        assert!(!p.has("t1"));

        // 7. Later unarchive from phone takes effect immediately
        let mut phone_unarchived = thread("t1");
        p.dress(&mut phone_unarchived, 4_000);
        assert_eq!(phone_unarchived.archived_at, None);
    }

    #[test]
    fn relay_synthetic_pending_overlay_cannot_poison_failure_rollback() {
        let mut p = PendingUpdates::default();
        let before = thread("t1");
        let mut after = before.clone();
        after.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok = p.begin(&before, &after, false).unwrap();

        // While RPC is in flight, remoteThreads.updated arrives with Relay's own
        // synthetic `pending` archivedAt overlay.
        let mut relay_overlaid = thread("t1");
        relay_overlaid.archived_at = Some("2026-11-30T01:58:00Z".into());
        relay_overlaid.preview = "new preview".into();
        p.dress(&mut relay_overlaid, 1_000);

        // RPC fails (e.g. timeout/disconnect): rollback MUST restore unarchived!
        let rollback = p.fail("t1", tok, 1_500);
        apply_fields(&mut relay_overlaid, &rollback);
        assert!(!relay_overlaid.is_archived());
        assert_eq!(relay_overlaid.preview, "new preview");
    }

    #[test]
    fn failed_archive_rolls_back_only_archived_without_clobbering_concurrent_updates() {
        let mut p = PendingUpdates::default();
        let before = thread("t1");
        let mut after = before.clone();
        after.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok = p.begin(&before, &after, false).unwrap();

        // While archive is in flight, a fresh summary arrives with a new preview and running status.
        let mut current = thread("t1");
        current.preview = "new reply arrived".into();
        current.status = "running".into();
        p.dress(&mut current, 1_000);
        assert!(current.is_archived());
        assert_eq!(current.preview, "new reply arrived");

        // Archive fails -> rollback restores archived_at = None while keeping preview & status!
        let rollback = p.fail("t1", tok, 1_500);
        assert_eq!(rollback.len(), 1);
        apply_fields(&mut current, &rollback);
        assert!(!current.is_archived());
        assert_eq!(current.preview, "new reply arrived");
        assert_eq!(current.status, "running");
        assert!(!p.has("t1"));
    }

    #[test]
    fn rapid_archive_then_undo_handles_late_archive_reply_and_delayed_archive_snapshot() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        // 1. Archive (token 1)
        let mut t_archived = t0.clone();
        t_archived.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok1 = p.begin(&t0, &t_archived, false).unwrap();

        // 2. Undo (token 2) while Archive is still in flight
        let mut t_undone = t_archived.clone();
        t_undone.archived_at = None;
        let tok2 = p.begin(&t_archived, &t_undone, false).unwrap();

        // 3. Archive (token 1) succeeds late -> ignored for active state, updates fallback
        let mut reply1 = t0.clone();
        reply1.archived_at = Some("2026-11-30T01:58:00Z".into());
        assert!(
            !p.confirm("t1", tok1, Some(&t_undone), Some(&reply1), 1_500)
                .was_current
        );

        // 4. Undo (token 2) succeeds -> enters Settling with saw_different = false
        let reply2 = t0.clone();
        assert!(
            p.confirm("t1", tok2, Some(&t_undone), Some(&reply2), 2_000)
                .was_current
        );
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Settling {
                saw_different: false,
                ..
            })
        ));

        // Pre-Archive unarchived snapshot does NOT prematurely clear Settling
        let mut pre_archive = t0.clone();
        p.dress(&mut pre_archive, 2_200);
        assert_eq!(pre_archive.archived_at, None);
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Settling {
                saw_different: false,
                ..
            })
        ));

        // 5. Delayed Archive flush from token 1 arrives -> overlaid as unarchived (NO flicker!)
        let mut delayed_archive = t0.clone();
        delayed_archive.archived_at = Some("2026-11-30T01:58:00Z".into());
        p.dress(&mut delayed_archive, 2_800);
        assert_eq!(delayed_archive.archived_at, None);
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Settling {
                saw_different: true,
                ..
            })
        ));

        // 6. Final Undo flush from token 2 arrives -> converges to Idle
        let mut final_undo = t0.clone();
        p.dress(&mut final_undo, 3_800);
        assert_eq!(final_undo.archived_at, None);
        assert!(!p.has("t1"));
    }

    #[test]
    fn rapid_archive_succeeds_after_stale_snapshot_then_undo_fails_rolls_back_to_archived() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        let mut t_archived = t0.clone();
        t_archived.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok1 = p.begin(&t0, &t_archived, false).unwrap();

        let mut t_undone = t_archived.clone();
        t_undone.archived_at = None;
        let tok2 = p.begin(&t_archived, &t_undone, false).unwrap();

        // Stale pre-Archive snapshot arrives while both are in flight.
        let mut stale = t0.clone();
        p.dress(&mut stale, 1_200);

        // Archive (token 1) actually succeeded on the server: clears stale rollback_seen!
        assert!(
            !p.confirm("t1", tok1, Some(&t_undone), Some(&t_archived), 1_500)
                .was_current
        );

        // Undo (token 2) failed -> rollback MUST restore the confirmed archived state
        // AND keep Settling armed so a stale reconnect list can't flicker it back!
        let rollback = p.fail("t1", tok2, 1_600);
        let mut current = t_undone.clone();
        apply_fields(&mut current, &rollback);
        assert_eq!(current.archived_at.as_deref(), Some("2026-11-30T01:58:00Z"));
        assert!(
            matches!(
                p.state_of("t1", Field::Archived),
                Some(State::Settling { .. })
            ),
            "confirmed archive fallback stays shielded in Settling after Undo fails"
        );
    }

    #[test]
    fn out_of_order_three_toggle_confirms_keep_highest_confirmed_fallback() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        let mut t1 = t0.clone();
        t1.title = "First".into();
        let tok1 = p.begin(&t0, &t1, false).unwrap();

        let mut t2 = t1.clone();
        t2.title = "Second".into();
        let tok2 = p.begin(&t1, &t2, false).unwrap();

        let mut t3 = t2.clone();
        t3.title = "Third".into();
        let tok3 = p.begin(&t2, &t3, false).unwrap();

        // tok2 confirms before tok1, then tok1 confirms late: tok2's fallback must win!
        assert!(
            !p.confirm("t1", tok2, Some(&t3), Some(&t2), 1_000)
                .was_current
        );
        assert!(
            !p.confirm("t1", tok1, Some(&t3), Some(&t1), 1_100)
                .was_current
        );

        let rollback = p.fail("t1", tok3, 1_200);
        let mut current = t3.clone();
        apply_fields(&mut current, &rollback);
        assert_eq!(current.title, "Second");
    }

    #[test]
    fn late_star_reply_cannot_clobber_already_settled_archive() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        let mut t_star = t0.clone();
        t_star.starred_at = Some("2026-11-30T01:58:00Z".into());
        let tok_star = p.begin(&t0, &t_star, false).unwrap();

        let mut t_both = t_star.clone();
        t_both.archived_at = Some("2026-11-30T01:58:01Z".into());
        let tok_arch = p.begin(&t_star, &t_both, false).unwrap();

        // Archive confirms and settles to Idle first.
        let mut current = t_both.clone();
        assert!(
            p.confirm("t1", tok_arch, Some(&current), Some(&current), 2_000)
                .was_current
        );
        p.dress(&mut current, 2_500);
        assert!(p.state_of("t1", Field::Archived).is_none());

        // Star's older reply arrives (missing archived_at): ConfirmOutcome only applies Starred!
        let out = p.confirm("t1", tok_star, Some(&current), Some(&t_star), 3_000);
        assert!(out.was_current);
        apply_fields(&mut current, &out.applied);
        assert_eq!(current.starred_at.as_deref(), Some("2026-11-30T01:58:00Z"));
        assert_eq!(
            current.archived_at.as_deref(),
            Some("2026-11-30T01:58:01Z"),
            "already-settled archive must stay archived"
        );
    }

    #[test]
    fn hibernate_when_remote_put_away_clears_thinking_and_waits_for_snoozed_row() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        let mut t_hib = t0.clone();
        t_hib.snoozed_until = Some(UNTIL_RESTART.into());
        t_hib.wake_when = Some(json!({ "said": "tomorrow", "pending": true }));
        let tok = p.begin(&t0, &t_hib, true).unwrap();

        // Stale awake snapshot while LLM runs cannot wake it.
        let mut stale = t0.clone();
        p.dress(&mut stale, 1_000);
        assert_eq!(stale.snoozed_until.as_deref(), Some(UNTIL_RESTART));

        // Relay returned PUT_AWAY (UNTIL_RESTART, snoozed_until_restart: true, no wake_when):
        // clears "Thinking…" so topic-only wakes aren't stuck in Thinking…, while keeping Settling.
        let mut put_away_reply = t0.clone();
        put_away_reply.snoozed_until = Some(UNTIL_RESTART.into());
        put_away_reply.snoozed_until_restart = Some(true);
        let out = p.confirm("t1", tok, Some(&t_hib), Some(&put_away_reply), 2_000);
        assert!(out.was_current);
        let mut current = t_hib.clone();
        apply_fields(&mut current, &out.applied);
        assert_eq!(current.wake_when, None);
        assert!(matches!(
            p.state_of("t1", Field::Snooze),
            Some(State::Settling { .. })
        ));

        // Stale awake snapshot during Settling stays hibernated!
        let mut stale_awake = t0.clone();
        p.dress(&mut stale_awake, 2_200);
        assert_eq!(stale_awake.snoozed_until.as_deref(), Some(UNTIL_RESTART));

        // Real snooze timestamp arrives -> converges to Idle and shows real time!
        let mut real = t0.clone();
        real.snoozed_until = Some("2026-12-01T09:00:00Z".into());
        p.dress(&mut real, 3_000);
        assert_eq!(real.snoozed_until.as_deref(), Some("2026-12-01T09:00:00Z"));
        assert!(!p.has("t1"));
    }

    #[test]
    fn local_topic_only_hibernate_when_resolves_topic_and_converges_immediately() {
        let mut p = PendingUpdates::default();
        let t0 = local_thread("t1");

        let mut t_hib = t0.clone();
        t_hib.snoozed_until = Some(UNTIL_RESTART.into());
        t_hib.wake_when = Some(json!({ "said": "when I mention billing", "pending": true }));
        let tok = p.begin(&t0, &t_hib, true).unwrap();

        // Local runner resolves topic-only wake (UNTIL_RESTART + resolved wakeWhen without pending).
        let mut resolved = t0.clone();
        resolved.snoozed_until = Some(UNTIL_RESTART.into());
        resolved.wake_when = Some(json!({ "said": "when I mention billing", "topic": "billing" }));
        p.dress(&mut resolved.clone(), 1_500);

        let out = p.confirm("t1", tok, Some(&t_hib), Some(&resolved), 1_600);
        let mut current = t_hib.clone();
        apply_fields(&mut current, &out.applied);
        assert_eq!(
            current.wake_when.as_ref().and_then(|w| w["topic"].as_str()),
            Some("billing")
        );
        assert!(
            !p.has("t1"),
            "local topic-only wake must not stay stuck in Settling"
        );

        // Librarian wakes it 2 seconds later: takes effect immediately!
        let mut woken = t0.clone();
        p.dress(&mut woken, 3_600);
        assert_eq!(woken.snoozed_until, None);
    }

    #[test]
    fn snooze_matches_value_tracks_auxiliary_wait_fields() {
        let mut p = PendingUpdates::default();
        let mut t0 = thread("t1");
        t0.snoozed_until = Some(UNTIL_RESTART.into());
        t0.awaiting_app_restart = Some(true);

        // User explicitly clicks "Hibernate until runner restarts", clearing awaiting_app_restart.
        let mut after = t0.clone();
        after.snoozed_until_restart = Some(true);
        after.awaiting_app_restart = None;
        let tok = p.begin(&t0, &after, false).unwrap();

        // Confirming MUST enter Settling (not treat as noop_from_fallback)!
        assert!(
            p.confirm("t1", tok, Some(&after), Some(&after), 1_000)
                .was_current
        );
        assert!(matches!(
            p.state_of("t1", Field::Snooze),
            Some(State::Settling { .. })
        ));
    }

    #[test]
    fn remote_cross_provider_switch_keeps_new_provider_and_restores_in_use_on_failure() {
        let mut p = PendingUpdates::default();
        let mut t0 = thread("t1"); // codex-main / codex
        t0.model = Some("gpt-6.2-sol".into());
        t0.model_in_use = Some("gpt-6.2-sol".into());

        let mut after = t0.clone();
        after.provider = "claude".into();
        after.account_id = "claude-1".into();
        after.model = Some("claude-opus-5-5".into());
        after.model_in_use = None;
        let tok = p.begin(&t0, &after, false).unwrap();

        // Relay reply has the new accountId + model, but stale provider ("codex")
        // and stale watched-row model_in_use ("gpt-6.2-sol") because sync.ts
        // doesn't return provider and ThreadIndex hasn't flushed yet.
        let mut reply = after.clone();
        reply.provider = "codex".into();
        reply.model_in_use = Some("gpt-6.2-sol".into());
        let out = p.confirm("t1", tok, Some(&after), Some(&reply), 1_000);
        let mut current = after.clone();
        apply_fields(&mut current, &out.applied);
        assert_eq!(
            current.provider, "claude",
            "must keep optimistic new provider"
        );
        assert_eq!(
            current.model_in_use, None,
            "stale model_in_use stays cleared"
        );

        // When Convex flushes real provider: "claude", Settling converges to Idle!
        let mut synced = after.clone();
        p.dress(&mut synced, 2_000);
        assert_eq!(synced.provider, "claude");
        assert!(!p.has("t1"));

        // Failure of a provider switch restores model_in_use as well.
        let tok_fail = p.begin(&t0, &after, false).unwrap();
        let rollback = p.fail("t1", tok_fail, 2_500);
        let mut rolled = after.clone();
        apply_fields(&mut rolled, &rollback);
        assert_eq!(rolled.provider, "codex");
        assert_eq!(rolled.model_in_use.as_deref(), Some("gpt-6.2-sol"));
    }

    #[test]
    fn stale_pre_tok1_snapshot_after_tok1_confirmed_cannot_poison_tok2_rollback() {
        let mut p = PendingUpdates::default();
        let mut t0 = thread("t1");
        t0.title = "Orig".into();

        // Rename Orig -> A (tok1) and confirm into Settling.
        let mut ta = t0.clone();
        ta.title = "A".into();
        let tok1 = p.begin(&t0, &ta, false).unwrap();
        assert!(
            p.confirm("t1", tok1, Some(&ta), Some(&ta), 1_000)
                .was_current
        );

        // Immediately rename A -> B (tok2) before Convex flushes A.
        let mut tb = ta.clone();
        tb.title = "B".into();
        let tok2 = p.begin(&ta, &tb, false).unwrap();

        // Stale pre-tok1 snapshot ("Orig") arrives while tok2 is in flight.
        let mut stale_orig = t0.clone();
        p.dress(&mut stale_orig, 1_200);
        assert_eq!(stale_orig.title, "B");

        // tok2 fails -> must roll back to confirmed "A", NOT stale "Orig"!
        let rollback = p.fail("t1", tok2, 1_500);
        let mut current = tb.clone();
        apply_fields(&mut current, &rollback);
        assert_eq!(current.title, "A");
    }

    #[test]
    fn coupled_settings_from_confirm_are_shielded_and_untracked_settings_never_clobber_archive() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        // Account switch where server also substitutes a default model.
        let mut after_acc = t0.clone();
        after_acc.account_id = "claude-2".into();
        let tok = p.begin(&t0, &after_acc, false).unwrap();
        let mut reply = after_acc.clone();
        reply.model = Some("claude-sonnet".into());
        let out = p.confirm("t1", tok, Some(&after_acc), Some(&reply), 1_000);
        assert!(
            matches!(p.state_of("t1", Field::Model), Some(State::Settling { .. })),
            "coupled server-chosen model is shielded in Settling"
        );
        let mut current = after_acc.clone();
        apply_fields(&mut current, &out.applied);
        assert_eq!(current.model.as_deref(), Some("claude-sonnet"));

        // Non-optimistic switch_account reply (token == None) arriving after Archive settled:
        let mut archived_now = t0.clone();
        archived_now.archived_at = Some("2026-11-30T01:59:00Z".into());
        let mut late_switch_reply = t0.clone();
        late_switch_reply.account_id = "codex-2".into();
        late_switch_reply.archived_at = None;
        let mut p2 = PendingUpdates::default();
        let applied = p2.confirm_untracked_settings(&archived_now, &late_switch_reply, 2_000);
        apply_fields(&mut archived_now, &applied);
        assert_eq!(archived_now.account_id, "codex-2");
        assert_eq!(
            archived_now.archived_at.as_deref(),
            Some("2026-11-30T01:59:00Z"),
            "already-settled archive must not be clobbered"
        );
    }

    #[test]
    fn server_dropped_effort_converges_immediately_when_returning_to_baseline() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1"); // effort = None

        let mut t_ultra = t0.clone();
        t_ultra.effort = Some("ultra".into());
        let tok = p.begin(&t0, &t_ultra, false).unwrap();

        // Remote runner dropped "ultra" back to None.
        let reply = t0.clone();
        assert!(
            p.confirm("t1", tok, Some(&t_ultra), Some(&reply), 2_000)
                .was_current
        );
        assert!(
            !p.has("t1"),
            "returning to baseline with no prior flip needs no settling window"
        );
    }

    #[test]
    fn local_thread_already_updated_before_rpc_reply_converges_on_confirm() {
        let mut p = PendingUpdates::default();
        let t0 = local_thread("t1");
        let mut t_arch = t0.clone();
        t_arch.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok = p.begin(&t0, &t_arch, false).unwrap();

        // Local runner pushes thread.updated with archived_at BEFORE the RPC reply.
        let mut pushed = t0.clone();
        pushed.archived_at = Some("2026-11-30T01:58:00.123Z".into());
        p.dress(&mut pushed, 1_100);
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Pending { .. })
        ));

        // RPC reply arrives -> local thread saw matching update, straight to Idle!
        assert!(
            p.confirm("t1", tok, Some(&t_arch), Some(&pushed), 1_200)
                .was_current
        );
        assert!(!p.has("t1"));
    }

    #[test]
    fn tick_expires_settling_but_never_pending() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");

        let mut t_star = t0.clone();
        t_star.starred_at = Some("2026-11-30T01:58:00Z".into());
        let _tok_pending = p.begin(&t0, &t_star, false).unwrap();

        let mut t_arch = t_star.clone();
        t_arch.archived_at = Some("2026-11-30T01:58:01Z".into());
        let tok_arch = p.begin(&t_star, &t_arch, false).unwrap();
        p.confirm("t1", tok_arch, Some(&t_arch), Some(&t_arch), 1_000);

        p.expire(1_000 + SETTLE_MS);
        assert!(
            p.state_of("t1", Field::Archived).is_none(),
            "settling expired"
        );
        assert!(
            matches!(
                p.state_of("t1", Field::Starred),
                Some(State::Pending { .. })
            ),
            "pending never expires on tick"
        );
    }

    #[test]
    fn expire_restores_external_update_suppressed_during_settling() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");
        let mut t_arch = t0.clone();
        t_arch.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok = p.begin(&t0, &t_arch, false).unwrap();
        p.confirm("t1", tok, Some(&t_arch), Some(&t_arch), 1_000);

        // External phone unarchive arrives during Settling and is temporarily suppressed.
        let mut phone_unarchived = t0.clone();
        p.dress(&mut phone_unarchived, 2_000);
        assert!(phone_unarchived.is_archived());

        // When Settling expires, expire() returns the suppressed unarchived value to restore!
        let restored = p.expire(1_000 + SETTLE_MS);
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].0, "t1");
        apply_fields(&mut phone_unarchived, &restored[0].1);
        assert!(!phone_unarchived.is_archived());
    }

    #[test]
    fn untracked_switch_account_does_not_pin_stale_provider() {
        let mut p = PendingUpdates::default();
        let current = thread("t1"); // codex-main / codex
                                    // Relay reply for remote switch_account has new accountId but stale provider ("codex").
        let mut reply = current.clone();
        reply.account_id = "claude-1".into();
        reply.provider = "codex".into();
        let applied = p.confirm_untracked_settings(&current, &reply, 1_000);
        assert!(
            p.state_of("t1", Field::Provider).is_none(),
            "must never pin stale provider from remote reply"
        );
        let mut row = current.clone();
        apply_fields(&mut row, &applied);
        assert_eq!(row.account_id, "claude-1");

        // When Convex flushes account_id: claude-1 + provider: claude, Provider passes through immediately!
        let mut synced = current.clone();
        synced.account_id = "claude-1".into();
        synced.provider = "claude".into();
        p.dress(&mut synced, 2_000);
        assert_eq!(synced.provider, "claude");
        assert!(!p.has("t1"));
    }

    #[test]
    fn newer_coupled_model_confirm_supersedes_older_pending_effort() {
        let mut p = PendingUpdates::default();
        let mut t0 = thread("t1");
        t0.effort = Some("low".into());

        // tok1 (older): user sets effort = "high" (still pending).
        let mut t_eff = t0.clone();
        t_eff.effort = Some("high".into());
        let tok1 = p.begin(&t0, &t_eff, false).unwrap();

        // tok2 (newer): user switches model to "haiku", server drops effort to None, confirms FIRST!
        let mut t_mod = t_eff.clone();
        t_mod.model = Some("haiku".into());
        let tok2 = p.begin(&t_eff, &t_mod, false).unwrap();

        let mut reply2 = t_mod.clone();
        reply2.effort = None;
        let out2 = p.confirm("t1", tok2, Some(&t_mod), Some(&reply2), 2_000);
        assert!(out2.was_current);
        let mut current = t_mod.clone();
        apply_fields(&mut current, &out2.applied);
        assert_eq!(current.effort, None);

        // Older tok1 confirms late with effort = "high": must be ignored as superseded!
        let out1 = p.confirm("t1", tok1, Some(&current), Some(&t_eff), 2_500);
        assert!(!out1.was_current);
        assert!(out1.applied.is_empty());
    }

    #[test]
    fn overlay_only_does_not_clear_settling_on_cached_remote_index_replay() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");
        let mut t_arch = t0.clone();
        t_arch.archived_at = Some("2026-11-30T01:58:00Z".into());
        let tok = p.begin(&t0, &t_arch, false).unwrap();
        p.confirm("t1", tok, Some(&t_arch), Some(&t_arch), 1_000);

        // Replaying a cached remote.index row with archived_at must NOT clear Settling.
        let mut cached = t_arch.clone();
        p.overlay_only(&mut cached, 1_500);
        assert!(matches!(
            p.state_of("t1", Field::Archived),
            Some(State::Settling { .. })
        ));
    }

    #[test]
    fn project_membership_updates_survive_stale_snapshots_and_do_not_clobber_archive() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");
        let mut t_proj = t0.clone();
        t_proj.projects = Some(vec![Project {
            id: "p_1".into(),
            title: "Threadbear".into(),
            by: "mike".into(),
            pinned: true,
            why: None,
        }]);
        let tok_proj = p.begin(&t0, &t_proj, false).unwrap();

        // Stale snapshot without projects cannot strip the optimistic project tag.
        let mut stale = t0.clone();
        p.dress(&mut stale, 1_000);
        assert_eq!(stale.projects.as_deref().map(<[_]>::len), Some(1));

        // Meanwhile Archive confirms and settles to Idle first.
        let mut t_archived = t_proj.clone();
        t_archived.archived_at = Some("2026-11-30T01:59:00Z".into());
        let tok_arch = p.begin(&t_proj, &t_archived, false).unwrap();
        p.confirm("t1", tok_arch, Some(&t_archived), Some(&t_archived), 1_500);
        p.dress(&mut t_archived.clone(), 1_600);

        // Late setProjects reply (missing archived_at) only applies Projects!
        let out = p.confirm("t1", tok_proj, Some(&t_archived), Some(&t_proj), 2_000);
        apply_fields(&mut t_archived, &out.applied);
        assert!(t_archived.is_archived(), "settled archive stays intact");
        assert_eq!(t_archived.projects.as_deref().map(<[_]>::len), Some(1));
    }

    #[test]
    fn confirm_untracked_share_updates_share_without_clobbering_archive() {
        let mut p = PendingUpdates::default();
        let mut current = thread("t1");
        current.archived_at = Some("2026-11-30T01:59:00Z".into());

        let mut reply = thread("t1");
        reply.archived_at = None;
        reply.share = Some(json!({ "access": "link", "slug": "abc123" }));

        let val = p
            .confirm_untracked_share(&current, &reply, 1_000)
            .expect("share changed");
        apply_fields(&mut current, &[val]);
        assert_eq!(current.share.as_ref().unwrap()["slug"], "abc123");
        assert!(current.is_archived(), "settled archive stays intact");
        assert!(matches!(
            p.state_of("t1", Field::Share),
            Some(State::Settling { .. })
        ));

        // A remoteThreads.updated row (which omits `share` and inherits `old.share`
        // via keep_local_marks) must NOT disarm Field::Share's Settling shield.
        let mut idx_row = current.clone();
        p.dress_remote_index(&mut idx_row, 1_500);
        assert!(
            matches!(p.state_of("t1", Field::Share), Some(State::Settling { .. })),
            "ThreadIndex row must not disarm Field::Share Settling"
        );
    }

    #[test]
    fn untracked_projects_reply_does_not_clobber_newer_pending_projects() {
        let mut p = PendingUpdates::default();
        let t0 = thread("t1");
        let mut t_new = t0.clone();
        t_new.projects = Some(vec![Project {
            id: "p_2".into(),
            title: "Other".into(),
            by: "mike".into(),
            pinned: true,
            why: None,
        }]);
        let _tok = p.begin(&t0, &t_new, false).unwrap();

        // Stale untracked reply arrives while _tok owns Field::Projects -> ignored!
        let mut stale_reply = t0.clone();
        stale_reply.projects = Some(vec![Project {
            id: "p_1".into(),
            title: "Stale".into(),
            by: "mike".into(),
            pinned: true,
            why: None,
        }]);
        assert!(p
            .confirm_untracked_projects(&t_new, &stale_reply, 1_000)
            .is_none());
    }

    #[test]
    fn switching_to_full_access_shields_and_rolls_back_outside_hold() {
        let mut p = PendingUpdates::default();
        let mut before = local_thread("t1");
        before.permission_mode = "auto".into();
        before.outside = Some(OutsideMark {
            source: "email".into(),
            since: "2026-12-07T19:12:38Z".into(),
            saved_mode: Some("full".into()),
        });
        let mut after = before.clone();
        after.permission_mode = "full".into();
        after.outside = None;

        let tok = p.begin(&before, &after, false).unwrap();

        // Stale snapshot while RPC is in flight must not restore the email hold.
        let mut stale = before.clone();
        p.dress(&mut stale, 1_000);
        assert_eq!(stale.permission_mode, "full");
        assert_eq!(stale.outside, None);

        // On RPC failure, rollback restores both permission_mode and outside.
        let rollback = p.fail("t1", tok, 1_500);
        let mut rolled = after.clone();
        apply_fields(&mut rolled, &rollback);
        assert_eq!(rolled.permission_mode, "auto");
        assert_eq!(rolled.outside, before.outside);
    }
}
