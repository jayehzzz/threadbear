// Explicit sync state machine for cross-device user preferences (`userPrefs.get`,
// `userPrefs.set`, `userPrefs.updated`, backend API 118): recent slash commands,
// last-used new-thread picker choices, accent colour, dictation words, and from
// backend API 158 the Tasks page's saved views (`taskViews`, the whole list).
// Uses per-field monotonic `revs` so concurrent edits on different fields merge
// cleanly without clobbering, and delayed save replies never overwrite a newer
// change from another device.

use crate::new_thread::Remembered;
use crate::task_views::TaskView;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

pub const FIELD_RECENT_SLASH: &str = "recentSlash";
pub const FIELD_LAST_PICKER: &str = "lastPicker";
pub const FIELD_ACCENT: &str = "accent";
pub const FIELD_DICTATION_WORDS: &str = "dictationWords";
pub const FIELD_TASK_VIEWS: &str = "taskViews";

/// Whether the saved views list follows the user through the runner's
/// backend (docs/protocol/task-workspace.md, "Saved views (desktop)"). The
/// starter views wait while it's `Asking`, so a Mac never makes its own
/// before it knows whether a synced list exists.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TaskViewsSync {
    /// The runner hasn't said yet (or its backend hasn't answered it).
    #[default]
    Asking,
    /// Kept on this Mac only: an older runner or backend, or no Convex.
    Local,
    /// The backend's list is known: adopted when there is one, else this
    /// Mac's goes up once.
    Synced,
}

impl TaskViewsSync {
    /// From `userPrefs.get`'s answer or `userPrefs.updated`'s params: a
    /// runner from before `fields` drops the field, so it's local.
    pub fn from_envelope(value: &Value) -> Self {
        let Some(fields) = value.get("fields").and_then(Value::as_array) else {
            return Self::Local;
        };
        let carried = fields.iter().any(|f| f.as_str() == Some(FIELD_TASK_VIEWS));
        if carried && value["synced"].as_bool() == Some(true) {
            Self::Synced
        } else if value["pending"].as_bool() == Some(true) {
            Self::Asking
        } else {
            Self::Local
        }
    }
}

/// Portable subset of `Remembered` synced across Mac and phones.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LastPickerPrefs {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool_id: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub pool_providers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub models: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub efforts: BTreeMap<String, String>,
}

impl LastPickerPrefs {
    pub fn from_remembered(r: &Remembered) -> Self {
        Self::from_remembered_for_pools(r, |_| false)
    }

    /// Portable subset of `Remembered`, dropping `last_pool` when it names a
    /// pool kept for specific folders so a stale saved value never syncs out to
    /// phones.
    pub fn from_remembered_for_pools(r: &Remembered, folder_kept: impl Fn(&str) -> bool) -> Self {
        Self {
            pool_id: r
                .last_pool
                .clone()
                .filter(|s| !s.is_empty() && !folder_kept(s)),
            pool_providers: r
                .last_pool_providers
                .iter()
                .filter(|(k, v)| !k.is_empty() && !v.is_empty())
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            models: r
                .last_models
                .iter()
                .filter(|(k, v)| !k.is_empty() && !v.is_empty())
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            efforts: r
                .last_efforts
                .iter()
                .filter(|(k, v)| !k.is_empty() && !v.is_empty())
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.pool_id.is_none()
            && self.pool_providers.is_empty()
            && self.models.is_empty()
            && self.efforts.is_empty()
    }

    pub fn apply_to_remembered(&self, r: &mut Remembered) -> bool {
        let mut changed = false;
        if r.last_pool != self.pool_id {
            r.last_pool = self.pool_id.clone();
            changed = true;
        }
        let next_pp: HashMap<String, String> = self
            .pool_providers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if r.last_pool_providers != next_pp {
            r.last_pool_providers = next_pp;
            changed = true;
        }
        let next_models: HashMap<String, String> = self
            .models
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if r.last_models != next_models {
            r.last_models = next_models;
            changed = true;
        }
        let next_efforts: HashMap<String, String> = self
            .efforts
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if r.last_efforts != next_efforts {
            r.last_efforts = next_efforts;
            changed = true;
        }
        changed
    }

    pub fn decode(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let pool_id = obj
            .get("poolId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let decode_map = |key: &str| -> BTreeMap<String, String> {
            obj.get(key)
                .and_then(|v| v.as_object())
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| {
                            let s = v.as_str()?;
                            (!k.is_empty() && !s.is_empty()).then(|| (k.clone(), s.to_owned()))
                        })
                        .collect()
                })
                .unwrap_or_default()
        };
        Some(Self {
            pool_id,
            pool_providers: decode_map("poolProviders"),
            models: decode_map("models"),
            efforts: decode_map("efforts"),
        })
    }

    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        if let Some(pool_id) = &self.pool_id {
            obj.insert("poolId".into(), json!(pool_id));
        }
        if !self.pool_providers.is_empty() {
            obj.insert("poolProviders".into(), json!(self.pool_providers));
        }
        if !self.models.is_empty() {
            obj.insert("models".into(), json!(self.models));
        }
        if !self.efforts.is_empty() {
            obj.insert("efforts".into(), json!(self.efforts));
        }
        Value::Object(obj)
    }
}

/// Partial update to one or more cross-device preferences.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UserPrefsPatch {
    pub recent_slash: Option<Vec<String>>,
    pub last_picker: Option<LastPickerPrefs>,
    pub accent: Option<String>,
    pub dictation_words: Option<Vec<String>>,
    pub task_views: Option<Vec<TaskView>>,
}

impl UserPrefsPatch {
    pub fn is_empty(&self) -> bool {
        self.recent_slash.is_none()
            && self.last_picker.is_none()
            && self.accent.is_none()
            && self.dictation_words.is_none()
            && self.task_views.is_none()
    }

    pub fn has_field(&self, field: &str) -> bool {
        match field {
            FIELD_RECENT_SLASH => self.recent_slash.is_some(),
            FIELD_LAST_PICKER => self.last_picker.is_some(),
            FIELD_ACCENT => self.accent.is_some(),
            FIELD_DICTATION_WORDS => self.dictation_words.is_some(),
            FIELD_TASK_VIEWS => self.task_views.is_some(),
            _ => false,
        }
    }

    pub fn merge_from(&mut self, other: UserPrefsPatch) {
        if other.recent_slash.is_some() {
            self.recent_slash = other.recent_slash;
        }
        if other.last_picker.is_some() {
            self.last_picker = other.last_picker;
        }
        if other.accent.is_some() {
            self.accent = other.accent;
        }
        if other.dictation_words.is_some() {
            self.dictation_words = other.dictation_words;
        }
        if other.task_views.is_some() {
            self.task_views = other.task_views;
        }
    }

    /// Returns a copy containing only fields NOT present in `other`.
    pub fn without_fields_in(&self, other: &UserPrefsPatch) -> UserPrefsPatch {
        UserPrefsPatch {
            recent_slash: if other.recent_slash.is_none() {
                self.recent_slash.clone()
            } else {
                None
            },
            last_picker: if other.last_picker.is_none() {
                self.last_picker.clone()
            } else {
                None
            },
            accent: if other.accent.is_none() {
                self.accent.clone()
            } else {
                None
            },
            dictation_words: if other.dictation_words.is_none() {
                self.dictation_words.clone()
            } else {
                None
            },
            task_views: if other.task_views.is_none() {
                self.task_views.clone()
            } else {
                None
            },
        }
    }

    /// Sets baseline fields that weren't already captured for the current saving cycle.
    pub fn fill_missing_from(&mut self, baseline: UserPrefsPatch) {
        if self.recent_slash.is_none() {
            self.recent_slash = baseline.recent_slash;
        }
        if self.last_picker.is_none() {
            self.last_picker = baseline.last_picker;
        }
        if self.accent.is_none() {
            self.accent = baseline.accent;
        }
        if self.dictation_words.is_none() {
            self.dictation_words = baseline.dictation_words;
        }
        if self.task_views.is_none() {
            self.task_views = baseline.task_views;
        }
    }

    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        if let Some(list) = &self.recent_slash {
            obj.insert(FIELD_RECENT_SLASH.into(), json!(list));
        }
        if let Some(lp) = &self.last_picker {
            obj.insert(FIELD_LAST_PICKER.into(), lp.to_json());
        }
        if let Some(accent) = &self.accent {
            obj.insert(FIELD_ACCENT.into(), json!(accent));
        }
        if let Some(words) = &self.dictation_words {
            obj.insert(FIELD_DICTATION_WORDS.into(), json!(words));
        }
        if let Some(views) = &self.task_views {
            obj.insert(FIELD_TASK_VIEWS.into(), json!(views));
        }
        Value::Object(obj)
    }
}

/// Decoded payload of `userPrefs.get` / `userPrefs.updated`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UserPrefsSnapshot {
    pub recent_slash: Option<Vec<String>>,
    pub last_picker: Option<LastPickerPrefs>,
    pub accent: Option<String>,
    pub dictation_words: Option<Vec<String>>,
    pub task_views: Option<Vec<TaskView>>,
    pub revs: HashMap<String, u64>,
}

impl UserPrefsSnapshot {
    pub fn decode_envelope(value: &Value) -> (bool, Option<Self>) {
        let synced = value["synced"].as_bool().unwrap_or(false);
        let prefs = value
            .get("prefs")
            .filter(|v| v.is_object())
            .map(Self::decode);
        (synced, prefs)
    }

    pub fn decode(value: &Value) -> Self {
        let mut revs: HashMap<String, u64> = value
            .get("revs")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_u64().filter(|&n| n > 0).map(|n| (k.clone(), n)))
                    .collect()
            })
            .unwrap_or_default();
        let recent_slash = value
            .get(FIELD_RECENT_SLASH)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect::<Vec<_>>()
            });
        if recent_slash.is_some() {
            revs.entry(FIELD_RECENT_SLASH.into()).or_insert(1);
        }
        let last_picker = value
            .get(FIELD_LAST_PICKER)
            .and_then(LastPickerPrefs::decode);
        if last_picker.is_some() {
            revs.entry(FIELD_LAST_PICKER.into()).or_insert(1);
        }
        let accent = value
            .get(FIELD_ACCENT)
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        if accent.is_some() {
            revs.entry(FIELD_ACCENT.into()).or_insert(1);
        }
        let dictation_words = value
            .get(FIELD_DICTATION_WORDS)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect::<Vec<_>>()
            });
        if dictation_words.is_some() {
            revs.entry(FIELD_DICTATION_WORDS.into()).or_insert(1);
        }
        // A view this version can't read is left out, as in the settings file.
        let task_views = value
            .get(FIELD_TASK_VIEWS)
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| crate::wire::read::<TaskView>(x.clone()))
                    .collect::<Vec<_>>()
            });
        if task_views.is_some() {
            revs.entry(FIELD_TASK_VIEWS.into()).or_insert(1);
        }
        Self {
            recent_slash,
            last_picker,
            accent,
            dictation_words,
            task_views,
            revs,
        }
    }

    pub fn rev(&self, field: &str) -> u64 {
        self.revs.get(field).copied().unwrap_or(0)
    }
}

/// One in-flight `userPrefs.set` RPC.
#[derive(Clone, Debug, PartialEq)]
pub struct PrefsSave {
    pub seq: u64,
    pub patch: UserPrefsPatch,
    pub only_if_unset: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum PrefsSavePhase {
    #[default]
    Idle,
    Saving {
        in_flight: PrefsSave,
        queued: Option<(UserPrefsPatch, bool)>,
        rollback_baseline: UserPrefsPatch,
    },
}

/// What the desktop app should apply or send after a snapshot or save finishes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrefsEffect {
    pub apply: UserPrefsPatch,
    pub send: Option<PrefsSave>,
    pub failed_user_save: bool,
}

#[derive(Clone, Debug, Default)]
pub struct UserPrefsSync {
    synced: bool,
    last_server: UserPrefsSnapshot,
    seeded_this_connection: bool,
    next_seq: u64,
    phase: PrefsSavePhase,
    task_views: TaskViewsSync,
    /// Counts connections, so a wait from an earlier one is ignored.
    connection: u64,
}

impl UserPrefsSync {
    pub fn on_connected(&mut self) {
        self.seeded_this_connection = false;
        self.task_views = TaskViewsSync::Asking;
        self.connection += 1;
    }

    pub fn connection(&self) -> u64 {
        self.connection
    }

    pub fn task_views_sync(&self) -> TaskViewsSync {
        self.task_views
    }

    pub fn set_task_views_sync(&mut self, state: TaskViewsSync) {
        self.task_views = state;
    }

    /// The backend's saved views list as last heard, when there is one.
    pub fn find_synced_task_views(&self) -> Option<&[TaskView]> {
        self.last_server.task_views.as_deref()
    }

    pub fn on_disconnected(&mut self) -> UserPrefsPatch {
        self.seeded_this_connection = false;
        let prev = std::mem::take(&mut self.phase);
        match prev {
            PrefsSavePhase::Idle => UserPrefsPatch::default(),
            PrefsSavePhase::Saving {
                in_flight,
                queued,
                rollback_baseline,
            } => {
                if !self.synced {
                    return UserPrefsPatch::default();
                }
                let mut touched = UserPrefsPatch::default();
                if !in_flight.only_if_unset {
                    touched.merge_from(in_flight.patch);
                }
                if let Some((q, only)) = queued {
                    if !only {
                        touched.merge_from(q);
                    }
                }
                self.rollback_patch_for(&touched, &rollback_baseline)
            }
        }
    }

    fn field_pending(&self, field: &str) -> bool {
        match &self.phase {
            PrefsSavePhase::Idle => false,
            PrefsSavePhase::Saving {
                in_flight, queued, ..
            } => {
                in_flight.patch.has_field(field)
                    || queued.as_ref().is_some_and(|(q, _)| q.has_field(field))
            }
        }
    }

    fn merge_server(&mut self, incoming: &UserPrefsSnapshot) -> UserPrefsPatch {
        let mut to_apply = UserPrefsPatch::default();
        if let Some(list) = &incoming.recent_slash {
            let rev = incoming.rev(FIELD_RECENT_SLASH);
            if rev >= self.last_server.rev(FIELD_RECENT_SLASH) {
                self.last_server.revs.insert(FIELD_RECENT_SLASH.into(), rev);
                self.last_server.recent_slash = Some(list.clone());
                if !self.field_pending(FIELD_RECENT_SLASH) {
                    to_apply.recent_slash = Some(list.clone());
                }
            }
        }
        if let Some(lp) = &incoming.last_picker {
            let rev = incoming.rev(FIELD_LAST_PICKER);
            if rev >= self.last_server.rev(FIELD_LAST_PICKER) {
                self.last_server.revs.insert(FIELD_LAST_PICKER.into(), rev);
                self.last_server.last_picker = Some(lp.clone());
                if !self.field_pending(FIELD_LAST_PICKER) {
                    to_apply.last_picker = Some(lp.clone());
                }
            }
        }
        if let Some(accent) = &incoming.accent {
            let rev = incoming.rev(FIELD_ACCENT);
            if rev >= self.last_server.rev(FIELD_ACCENT) {
                self.last_server.revs.insert(FIELD_ACCENT.into(), rev);
                self.last_server.accent = Some(accent.clone());
                if !self.field_pending(FIELD_ACCENT) {
                    to_apply.accent = Some(accent.clone());
                }
            }
        }
        if let Some(words) = &incoming.dictation_words {
            let rev = incoming.rev(FIELD_DICTATION_WORDS);
            if rev >= self.last_server.rev(FIELD_DICTATION_WORDS) {
                self.last_server
                    .revs
                    .insert(FIELD_DICTATION_WORDS.into(), rev);
                self.last_server.dictation_words = Some(words.clone());
                if !self.field_pending(FIELD_DICTATION_WORDS) {
                    to_apply.dictation_words = Some(words.clone());
                }
            }
        }
        if let Some(views) = &incoming.task_views {
            let rev = incoming.rev(FIELD_TASK_VIEWS);
            if rev >= self.last_server.rev(FIELD_TASK_VIEWS) {
                self.last_server.revs.insert(FIELD_TASK_VIEWS.into(), rev);
                self.last_server.task_views = Some(views.clone());
                if !self.field_pending(FIELD_TASK_VIEWS) {
                    to_apply.task_views = Some(views.clone());
                }
            }
        }
        to_apply
    }

    fn rollback_patch_for(
        &self,
        touched: &UserPrefsPatch,
        baseline: &UserPrefsPatch,
    ) -> UserPrefsPatch {
        let mut out = UserPrefsPatch::default();
        if touched.recent_slash.is_some() {
            out.recent_slash = self
                .last_server
                .recent_slash
                .clone()
                .or_else(|| baseline.recent_slash.clone());
        }
        if touched.last_picker.is_some() {
            out.last_picker = self
                .last_server
                .last_picker
                .clone()
                .or_else(|| baseline.last_picker.clone());
        }
        if touched.accent.is_some() {
            out.accent = self
                .last_server
                .accent
                .clone()
                .or_else(|| baseline.accent.clone());
        }
        if touched.dictation_words.is_some() {
            out.dictation_words = self
                .last_server
                .dictation_words
                .clone()
                .or_else(|| baseline.dictation_words.clone());
        }
        if touched.task_views.is_some() {
            out.task_views = self
                .last_server
                .task_views
                .clone()
                .or_else(|| baseline.task_views.clone());
        }
        out
    }

    pub fn on_server_snapshot(
        &mut self,
        synced: bool,
        snapshot: Option<UserPrefsSnapshot>,
        local: &UserPrefsPatch,
    ) -> PrefsEffect {
        if !synced {
            self.synced = false;
            return PrefsEffect::default();
        }
        self.synced = true;
        let apply = match snapshot {
            Some(ref snap) => self.merge_server(snap),
            None => UserPrefsPatch::default(),
        };
        let mut send = None;
        if !self.seeded_this_connection && matches!(self.phase, PrefsSavePhase::Idle) {
            let mut seed = UserPrefsPatch::default();
            if self.last_server.rev(FIELD_RECENT_SLASH) == 0 {
                if let Some(list) = &local.recent_slash {
                    if !list.is_empty() {
                        seed.recent_slash = Some(list.clone());
                    }
                }
            }
            if self.last_server.rev(FIELD_LAST_PICKER) == 0 {
                if let Some(lp) = &local.last_picker {
                    if !lp.is_empty() {
                        seed.last_picker = Some(lp.clone());
                    }
                }
            }
            if self.last_server.rev(FIELD_ACCENT) == 0 {
                if let Some(accent) = &local.accent {
                    if accent != "system" {
                        seed.accent = Some(accent.clone());
                    }
                }
            }
            // This Mac's list goes up only where the backend has none, and
            // only once the runner says it carries the field.
            if self.task_views == TaskViewsSync::Synced
                && self.last_server.rev(FIELD_TASK_VIEWS) == 0
            {
                seed.task_views.clone_from(&local.task_views);
            }
            if !seed.is_empty() {
                self.seeded_this_connection = true;
                send = self.queue_save(seed.clone(), true, seed);
            }
        }
        PrefsEffect {
            apply,
            send,
            failed_user_save: false,
        }
    }

    pub fn queue_save(
        &mut self,
        patch: UserPrefsPatch,
        only_if_unset: bool,
        baseline: UserPrefsPatch,
    ) -> Option<PrefsSave> {
        if patch.is_empty() {
            return None;
        }
        match &mut self.phase {
            PrefsSavePhase::Idle => {
                self.next_seq += 1;
                let save = PrefsSave {
                    seq: self.next_seq,
                    patch,
                    only_if_unset,
                };
                self.phase = PrefsSavePhase::Saving {
                    in_flight: save.clone(),
                    queued: None,
                    rollback_baseline: baseline,
                };
                Some(save)
            }
            PrefsSavePhase::Saving {
                queued,
                rollback_baseline,
                ..
            } => {
                rollback_baseline.fill_missing_from(baseline);
                match queued {
                    Some((existing, existing_only)) => {
                        if only_if_unset && !*existing_only {
                            return None;
                        }
                        if !only_if_unset && *existing_only {
                            *existing = patch;
                            *existing_only = false;
                        } else {
                            existing.merge_from(patch);
                        }
                    }
                    None => {
                        *queued = Some((patch, only_if_unset));
                    }
                }
                None
            }
        }
    }

    pub fn on_save_ok(
        &mut self,
        seq: u64,
        synced: bool,
        returned: Option<UserPrefsSnapshot>,
    ) -> PrefsEffect {
        let PrefsSavePhase::Saving { in_flight, .. } = &self.phase else {
            return PrefsEffect::default();
        };
        if in_flight.seq != seq {
            return PrefsEffect::default();
        }
        let PrefsSavePhase::Saving {
            in_flight,
            queued,
            rollback_baseline,
        } = std::mem::take(&mut self.phase)
        else {
            unreachable!();
        };

        if !synced {
            self.synced = false;
            return PrefsEffect::default();
        }
        self.synced = true;

        if let Some((next_patch, next_only)) = queued {
            let unqueued = in_flight.patch.without_fields_in(&next_patch);
            self.next_seq += 1;
            let next = PrefsSave {
                seq: self.next_seq,
                patch: next_patch,
                only_if_unset: next_only,
            };
            self.phase = PrefsSavePhase::Saving {
                in_flight: next.clone(),
                queued: None,
                rollback_baseline,
            };
            let mut apply = returned
                .as_ref()
                .map(|snap| self.merge_server(snap))
                .unwrap_or_default();
            // Also reconcile any unqueued in-flight field where a newer server
            // snapshot arrived while this save was in flight.
            if unqueued.recent_slash.is_some() && apply.recent_slash.is_none() {
                apply.recent_slash = self.last_server.recent_slash.clone();
            }
            if unqueued.last_picker.is_some() && apply.last_picker.is_none() {
                apply.last_picker = self.last_server.last_picker.clone();
            }
            if unqueued.accent.is_some() && apply.accent.is_none() {
                apply.accent = self.last_server.accent.clone();
            }
            if unqueued.dictation_words.is_some() && apply.dictation_words.is_none() {
                apply.dictation_words = self.last_server.dictation_words.clone();
            }
            if unqueued.task_views.is_some() && apply.task_views.is_none() {
                apply.task_views = self.last_server.task_views.clone();
            }
            return PrefsEffect {
                apply,
                send: Some(next),
                failed_user_save: false,
            };
        }

        // Idle again: merge returned snapshot, AND reconcile any field where a newer
        // subscription snapshot arrived while this save was in flight.
        if let Some(snap) = &returned {
            let _ = self.merge_server(snap);
        }
        let mut apply = UserPrefsPatch::default();
        if in_flight.patch.recent_slash.is_some()
            || returned.as_ref().is_some_and(|s| s.recent_slash.is_some())
        {
            apply.recent_slash = self.last_server.recent_slash.clone();
        }
        if in_flight.patch.last_picker.is_some()
            || returned.as_ref().is_some_and(|s| s.last_picker.is_some())
        {
            apply.last_picker = self.last_server.last_picker.clone();
        }
        if in_flight.patch.accent.is_some() || returned.as_ref().is_some_and(|s| s.accent.is_some())
        {
            apply.accent = self.last_server.accent.clone();
        }
        if in_flight.patch.dictation_words.is_some()
            || returned
                .as_ref()
                .is_some_and(|s| s.dictation_words.is_some())
        {
            apply.dictation_words = self.last_server.dictation_words.clone();
        }
        if in_flight.patch.task_views.is_some()
            || returned.as_ref().is_some_and(|s| s.task_views.is_some())
        {
            apply.task_views = self.last_server.task_views.clone();
        }
        PrefsEffect {
            apply,
            send: None,
            failed_user_save: false,
        }
    }

    pub fn on_save_err(&mut self, seq: u64, unsupported: bool) -> PrefsEffect {
        let PrefsSavePhase::Saving { in_flight, .. } = &self.phase else {
            return PrefsEffect::default();
        };
        if in_flight.seq != seq {
            return PrefsEffect::default();
        }
        if unsupported {
            self.synced = false;
            self.phase = PrefsSavePhase::Idle;
            return PrefsEffect::default();
        }
        let PrefsSavePhase::Saving {
            in_flight,
            queued,
            rollback_baseline,
        } = std::mem::take(&mut self.phase)
        else {
            unreachable!();
        };
        if let Some((next_patch, next_only)) = queued {
            let unqueued = in_flight.patch.without_fields_in(&next_patch);
            let mut apply = UserPrefsPatch::default();
            let mut failed_user_save = false;
            if !unqueued.is_empty() {
                if in_flight.only_if_unset {
                    if unqueued.recent_slash.is_some() {
                        apply.recent_slash = self.last_server.recent_slash.clone();
                    }
                    if unqueued.last_picker.is_some() {
                        apply.last_picker = self.last_server.last_picker.clone();
                    }
                    if unqueued.accent.is_some() {
                        apply.accent = self.last_server.accent.clone();
                    }
                    if unqueued.task_views.is_some() {
                        apply.task_views = self.last_server.task_views.clone();
                    }
                } else if self.synced {
                    apply = self.rollback_patch_for(&unqueued, &rollback_baseline);
                    failed_user_save = true;
                }
            }
            self.next_seq += 1;
            let next = PrefsSave {
                seq: self.next_seq,
                patch: next_patch,
                only_if_unset: next_only,
            };
            self.phase = PrefsSavePhase::Saving {
                in_flight: next.clone(),
                queued: None,
                rollback_baseline,
            };
            return PrefsEffect {
                apply,
                send: Some(next),
                failed_user_save,
            };
        }
        if in_flight.only_if_unset {
            // Reconcile any fields the server already committed mid-flight.
            let mut apply = UserPrefsPatch::default();
            if in_flight.patch.recent_slash.is_some() {
                apply.recent_slash = self.last_server.recent_slash.clone();
            }
            if in_flight.patch.last_picker.is_some() {
                apply.last_picker = self.last_server.last_picker.clone();
            }
            if in_flight.patch.accent.is_some() {
                apply.accent = self.last_server.accent.clone();
            }
            if in_flight.patch.task_views.is_some() {
                apply.task_views = self.last_server.task_views.clone();
            }
            return PrefsEffect {
                apply,
                send: None,
                failed_user_save: false,
            };
        }
        if self.synced {
            let rollback = self.rollback_patch_for(&in_flight.patch, &rollback_baseline);
            return PrefsEffect {
                apply: rollback,
                send: None,
                failed_user_save: true,
            };
        }
        PrefsEffect::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(list: &[&str]) -> Vec<String> {
        list.iter().map(|x| (*x).to_owned()).collect()
    }

    #[test]
    fn merges_concurrent_edits_on_different_fields_without_dropping_either() {
        let mut sync = UserPrefsSync::default();
        sync.on_server_snapshot(true, None, &UserPrefsPatch::default());

        let first = sync
            .queue_save(
                UserPrefsPatch {
                    accent: Some("honey".into()),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    accent: Some("system".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        // While accent save is in flight, user picks a slash command AND updates accent again.
        assert!(sync
            .queue_save(
                UserPrefsPatch {
                    recent_slash: Some(s(&["commit"])),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    recent_slash: Some(vec![]),
                    ..Default::default()
                },
            )
            .is_none());
        assert!(sync
            .queue_save(
                UserPrefsPatch {
                    accent: Some("berry".into()),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    accent: Some("honey".into()),
                    ..Default::default()
                },
            )
            .is_none());

        let eff = sync.on_save_ok(
            first.seq,
            true,
            Some(UserPrefsSnapshot {
                accent: Some("honey".into()),
                revs: HashMap::from([(FIELD_ACCENT.into(), 1)]),
                ..Default::default()
            }),
        );
        let next = eff.send.expect("queued merged patch");
        assert_eq!(next.patch.recent_slash, Some(s(&["commit"])));
        assert_eq!(next.patch.accent.as_deref(), Some("berry"));
    }

    #[test]
    fn delayed_lower_rev_reply_does_not_overwrite_newer_server_field() {
        let mut sync = UserPrefsSync::default();
        sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                accent: Some("fur".into()),
                revs: HashMap::from([(FIELD_ACCENT.into(), 1)]),
                ..Default::default()
            }),
            &UserPrefsPatch::default(),
        );
        let save = sync
            .queue_save(
                UserPrefsPatch {
                    accent: Some("honey".into()),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    accent: Some("fur".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        // Phone updates accent to sky at rev 3 before Mac's rev 2 reply arrives.
        let mid = sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                accent: Some("sky".into()),
                revs: HashMap::from([(FIELD_ACCENT.into(), 3)]),
                ..Default::default()
            }),
            &UserPrefsPatch::default(),
        );
        assert!(mid.apply.accent.is_none());

        let done = sync.on_save_ok(
            save.seq,
            true,
            Some(UserPrefsSnapshot {
                accent: Some("honey".into()),
                revs: HashMap::from([(FIELD_ACCENT.into(), 2)]),
                ..Default::default()
            }),
        );
        assert_eq!(done.apply.accent.as_deref(), Some("sky"));
    }

    #[test]
    fn failed_save_rolls_back_preserving_local_baseline_on_unset_backend() {
        let mut sync = UserPrefsSync::default();
        let local = UserPrefsPatch {
            recent_slash: Some(s(&["commit"])),
            ..Default::default()
        };
        let eff = sync.on_server_snapshot(true, None, &local);
        let seed = eff.send.expect("seeds unset recentSlash");
        assert!(seed.only_if_unset);

        assert!(sync
            .queue_save(
                UserPrefsPatch {
                    recent_slash: Some(s(&["deslop", "commit"])),
                    ..Default::default()
                },
                false,
                local.clone(),
            )
            .is_none());
        let after_seed_err = sync.on_save_err(seed.seq, false);
        let user_save = after_seed_err.send.expect("runs queued user save");
        let rollback = sync.on_save_err(user_save.seq, false);
        assert!(rollback.failed_user_save);
        assert_eq!(rollback.apply.recent_slash, Some(s(&["commit"])));
    }

    #[test]
    fn failed_first_save_rolls_back_unqueued_fields_while_running_queued_other_field() {
        let mut sync = UserPrefsSync::default();
        sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                accent: Some("fur".into()),
                recent_slash: Some(vec![]),
                revs: HashMap::from([(FIELD_ACCENT.into(), 1), (FIELD_RECENT_SLASH.into(), 1)]),
                ..Default::default()
            }),
            &UserPrefsPatch::default(),
        );
        let accent_save = sync
            .queue_save(
                UserPrefsPatch {
                    accent: Some("honey".into()),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    accent: Some("fur".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(sync
            .queue_save(
                UserPrefsPatch {
                    recent_slash: Some(s(&["commit"])),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    recent_slash: Some(vec![]),
                    ..Default::default()
                },
            )
            .is_none());

        let eff = sync.on_save_err(accent_save.seq, false);
        assert!(eff.failed_user_save);
        assert_eq!(eff.apply.accent.as_deref(), Some("fur"));
        let next = eff.send.expect("still sends queued recentSlash");
        assert_eq!(next.patch.recent_slash, Some(s(&["commit"])));
    }

    fn synced_views() -> Value {
        json!([
            {
                "id": "v_bugsorurgent",
                "name": "Bugs or urgent",
                "filter": { "all": [
                    { "any": [
                        { "field": "kind", "op": "is", "values": ["bug"] },
                        { "field": "priority", "op": "is", "values": ["urgent"] }
                    ] },
                    { "field": "mood", "op": "feels", "values": ["heavy"] }
                ] },
                "layout": "board",
                "pinnedBy": { "device": "phone" }
            },
            { "id": "v_pressing", "name": "Pressing", "builtin": "pressing", "filter": { "all": [] } }
        ])
    }

    #[test]
    fn task_views_round_trip_what_this_version_cant_read() {
        let envelope = json!({
            "prefs": { "taskViews": synced_views(), "revs": { "taskViews": 4 } },
            "synced": true,
            "fields": ["accent", "taskViews"],
            "pending": false
        });
        let (synced, snap) = UserPrefsSnapshot::decode_envelope(&envelope);
        assert!(synced);
        let snap = snap.expect("prefs");
        assert_eq!(snap.rev(FIELD_TASK_VIEWS), 4);
        let patch = UserPrefsPatch {
            task_views: snap.task_views,
            ..Default::default()
        };
        assert_eq!(patch.to_json()[FIELD_TASK_VIEWS], synced_views());
    }

    #[test]
    fn task_views_sync_follows_what_the_runner_says() {
        // A runner from before `fields`: it drops the field.
        assert_eq!(
            TaskViewsSync::from_envelope(&json!({ "prefs": null, "synced": true })),
            TaskViewsSync::Local
        );
        // Its backend is older than 158.
        assert_eq!(
            TaskViewsSync::from_envelope(
                &json!({ "prefs": null, "synced": true, "fields": ["accent"], "pending": false })
            ),
            TaskViewsSync::Local
        );
        // Sync off.
        assert_eq!(
            TaskViewsSync::from_envelope(
                &json!({ "prefs": null, "synced": false, "fields": [], "pending": false })
            ),
            TaskViewsSync::Local
        );
        // The backend hasn't answered yet.
        assert_eq!(
            TaskViewsSync::from_envelope(
                &json!({ "prefs": null, "synced": false, "fields": [], "pending": true })
            ),
            TaskViewsSync::Asking
        );
        assert_eq!(
            TaskViewsSync::from_envelope(
                &json!({ "prefs": null, "synced": true, "fields": ["taskViews"], "pending": false })
            ),
            TaskViewsSync::Synced
        );
        let mut sync = UserPrefsSync::default();
        sync.set_task_views_sync(TaskViewsSync::Synced);
        sync.on_connected();
        assert_eq!(sync.task_views_sync(), TaskViewsSync::Asking);
    }

    fn views(names: &[&str]) -> Vec<TaskView> {
        names
            .iter()
            .enumerate()
            .map(|(i, name)| {
                serde_json::from_value(json!({ "id": format!("v_view{i:04}"), "name": name }))
                    .unwrap()
            })
            .collect()
    }

    #[test]
    fn local_views_go_up_once_and_only_where_the_backend_has_none() {
        let local = UserPrefsPatch {
            task_views: Some(views(&["Mine"])),
            ..Default::default()
        };
        // Not while the runner hasn't said it carries them.
        let mut sync = UserPrefsSync::default();
        sync.set_task_views_sync(TaskViewsSync::Local);
        assert!(sync.on_server_snapshot(true, None, &local).send.is_none());

        let mut sync = UserPrefsSync::default();
        sync.set_task_views_sync(TaskViewsSync::Synced);
        let seed = sync
            .on_server_snapshot(true, None, &local)
            .send
            .expect("seeds the list");
        assert!(seed.only_if_unset);
        assert_eq!(seed.patch.task_views, Some(views(&["Mine"])));

        // A list on the backend is adopted, and nothing goes up.
        let mut sync = UserPrefsSync::default();
        sync.set_task_views_sync(TaskViewsSync::Synced);
        let eff = sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                task_views: Some(views(&["Theirs"])),
                revs: HashMap::from([(FIELD_TASK_VIEWS.into(), 2)]),
                ..Default::default()
            }),
            &local,
        );
        assert!(eff.send.is_none());
        assert_eq!(eff.apply.task_views, Some(views(&["Theirs"])));
        assert_eq!(sync.find_synced_task_views(), Some(&views(&["Theirs"])[..]));
    }

    #[test]
    fn a_refused_views_edit_rolls_back_to_the_list_before_it() {
        let mut sync = UserPrefsSync::default();
        sync.set_task_views_sync(TaskViewsSync::Synced);
        sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                task_views: Some(views(&["A"])),
                revs: HashMap::from([(FIELD_TASK_VIEWS.into(), 1)]),
                ..Default::default()
            }),
            &UserPrefsPatch::default(),
        );
        let save = sync
            .queue_save(
                UserPrefsPatch {
                    task_views: Some(views(&["A", "B"])),
                    ..Default::default()
                },
                false,
                UserPrefsPatch {
                    task_views: Some(views(&["A"])),
                    ..Default::default()
                },
            )
            .unwrap();
        // Another device's list arrives meanwhile: held while this edit is out.
        let mid = sync.on_server_snapshot(
            true,
            Some(UserPrefsSnapshot {
                task_views: Some(views(&["C"])),
                revs: HashMap::from([(FIELD_TASK_VIEWS.into(), 2)]),
                ..Default::default()
            }),
            &UserPrefsPatch::default(),
        );
        assert!(mid.apply.task_views.is_none());
        let eff = sync.on_save_err(save.seq, false);
        assert!(eff.failed_user_save);
        assert_eq!(eff.apply.task_views, Some(views(&["C"])));
    }

    #[test]
    fn from_remembered_for_pools_drops_folder_kept_pool_id() {
        let mut r = Remembered {
            last_pool: Some("convex".into()),
            ..Default::default()
        };
        r.last_pool_providers
            .insert("convex".into(), "opencode".into());
        r.last_models
            .insert("opencode".into(), "google/gemini-4-neon".into());
        let prefs = LastPickerPrefs::from_remembered_for_pools(&r, |id| id == "convex");
        assert_eq!(prefs.pool_id, None);
        assert_eq!(
            prefs.pool_providers.get("convex").map(String::as_str),
            Some("opencode")
        );
        assert_eq!(
            prefs.models.get("opencode").map(String::as_str),
            Some("google/gemini-4-neon")
        );
        // Picking that folder-kept pool clears the stale last_pool while keeping its provider.
        r.used_pool("convex", true, Some("claude"));
        assert_eq!(r.last_pool, None);
        assert_eq!(
            r.last_pool_providers.get("convex").map(String::as_str),
            Some("claude")
        );
    }
}
