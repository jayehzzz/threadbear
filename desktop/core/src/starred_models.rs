// Explicit sync state machine for model-picker favourites (`starredModels.get`,
// `starredModels.set`, `starredModels.updated`, backend API 116).
// Keeps optimistic local clicks responsive, serializes saves one RPC at a time
// so rapid toggles never race or flicker, orders server snapshots and save
// replies by monotonic `rev` so a delayed reply never overwrites a newer
// change from another device, seeds an unset backend once from local prefs,
// and rolls back on refusal when synced.

/// One in-flight `starredModels.set` RPC.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StarredSave {
    pub seq: u64,
    pub models: Vec<String>,
    pub only_if_unset: bool,
}

/// Lifecycle of local saves against the runner.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum SavePhase {
    #[default]
    Idle,
    Saving {
        in_flight: StarredSave,
        queued: Option<(Vec<String>, bool)>,
        rollback_baseline: Vec<String>,
    },
}

/// What the caller should do after a `starredModels.get` or `starredModels.updated` payload.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SnapshotEffect {
    None,
    /// Replace local starred models with the server's authoritative list.
    Apply(Vec<String>),
    /// Backend has no row yet; seed it once from local starred models.
    Send(StarredSave),
}

/// What the caller should do after a `starredModels.set` reply.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SaveOutcome {
    Done,
    /// Reconcile local state with the server's canonical saved list.
    Apply(Vec<String>),
    /// Send the next queued user change immediately.
    SendNext(StarredSave),
    /// Save failed while synced; revert local state to the last confirmed server list.
    Rollback(Vec<String>),
}

/// Decoded payload of `starredModels.get` / `starredModels.updated`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StarredSnapshot {
    pub synced: bool,
    pub models: Option<Vec<String>>,
    pub rev: u64,
}

impl StarredSnapshot {
    pub fn decode(value: &serde_json::Value) -> Self {
        let synced = value["synced"].as_bool().unwrap_or(false);
        let models = value["models"].as_array().map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        });
        let rev = value["rev"]
            .as_u64()
            .unwrap_or(if models.is_some() { 1 } else { 0 });
        Self {
            synced,
            models,
            rev,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct StarredSync {
    synced: bool,
    last_server: Option<Vec<String>>,
    last_server_rev: u64,
    seeded_this_connection: bool,
    next_seq: u64,
    phase: SavePhase,
}

impl StarredSync {
    pub fn on_connected(&mut self) {
        self.seeded_this_connection = false;
    }

    pub fn on_disconnected(&mut self) -> Option<Vec<String>> {
        self.seeded_this_connection = false;
        let prev = std::mem::take(&mut self.phase);
        match prev {
            SavePhase::Idle => None,
            SavePhase::Saving {
                in_flight,
                queued,
                rollback_baseline,
            } => {
                let had_user_save =
                    !in_flight.only_if_unset || queued.as_ref().is_some_and(|(_, only)| !*only);
                if had_user_save && self.synced {
                    Some(self.last_server.clone().unwrap_or(rollback_baseline))
                } else {
                    None
                }
            }
        }
    }

    pub fn on_server_snapshot(
        &mut self,
        snapshot: StarredSnapshot,
        local: &[String],
    ) -> SnapshotEffect {
        if !snapshot.synced {
            self.synced = false;
            return SnapshotEffect::None;
        }
        self.synced = true;
        match snapshot.models {
            Some(list) => {
                if snapshot.rev < self.last_server_rev {
                    return SnapshotEffect::None;
                }
                self.last_server_rev = snapshot.rev;
                self.last_server = Some(list.clone());
                if matches!(self.phase, SavePhase::Idle) {
                    SnapshotEffect::Apply(list)
                } else {
                    SnapshotEffect::None
                }
            }
            None => {
                if self.last_server_rev > 0 {
                    return SnapshotEffect::None;
                }
                if !self.seeded_this_connection
                    && !local.is_empty()
                    && matches!(self.phase, SavePhase::Idle)
                {
                    self.seeded_this_connection = true;
                    match self.queue_save(local.to_vec(), true, local.to_vec()) {
                        Some(save) => SnapshotEffect::Send(save),
                        None => SnapshotEffect::None,
                    }
                } else {
                    SnapshotEffect::None
                }
            }
        }
    }

    pub fn queue_save(
        &mut self,
        models: Vec<String>,
        only_if_unset: bool,
        baseline: Vec<String>,
    ) -> Option<StarredSave> {
        match &mut self.phase {
            SavePhase::Idle => {
                self.next_seq += 1;
                let save = StarredSave {
                    seq: self.next_seq,
                    models,
                    only_if_unset,
                };
                self.phase = SavePhase::Saving {
                    in_flight: save.clone(),
                    queued: None,
                    rollback_baseline: baseline,
                };
                Some(save)
            }
            SavePhase::Saving { queued, .. } => {
                // An explicit user save always replaces a queued seed; a seed never replaces a user save.
                let keep_existing_user =
                    only_if_unset && queued.as_ref().is_some_and(|(_, only)| !*only);
                if !keep_existing_user {
                    *queued = Some((models, only_if_unset));
                }
                None
            }
        }
    }

    pub fn on_save_ok(
        &mut self,
        seq: u64,
        synced: bool,
        saved: Vec<String>,
        rev: u64,
    ) -> SaveOutcome {
        let SavePhase::Saving { in_flight, .. } = &self.phase else {
            return SaveOutcome::Done;
        };
        if in_flight.seq != seq {
            return SaveOutcome::Done;
        }
        let applied = if synced {
            self.synced = true;
            if rev >= self.last_server_rev {
                self.last_server_rev = rev;
                self.last_server = Some(saved.clone());
                saved
            } else {
                // A newer live subscription snapshot already arrived while this save was in flight.
                self.last_server.clone().unwrap_or(saved)
            }
        } else {
            self.synced = false;
            saved
        };
        let SavePhase::Saving {
            queued,
            rollback_baseline,
            ..
        } = std::mem::take(&mut self.phase)
        else {
            unreachable!();
        };
        if let Some((next_models, next_only_if_unset)) = queued {
            self.next_seq += 1;
            let next = StarredSave {
                seq: self.next_seq,
                models: next_models,
                only_if_unset: next_only_if_unset,
            };
            self.phase = SavePhase::Saving {
                in_flight: next.clone(),
                queued: None,
                rollback_baseline: if synced { applied } else { rollback_baseline },
            };
            SaveOutcome::SendNext(next)
        } else if synced {
            SaveOutcome::Apply(applied)
        } else {
            SaveOutcome::Done
        }
    }

    pub fn on_save_err(&mut self, seq: u64, unsupported: bool) -> SaveOutcome {
        let SavePhase::Saving { in_flight, .. } = &self.phase else {
            return SaveOutcome::Done;
        };
        if in_flight.seq != seq {
            return SaveOutcome::Done;
        }
        if unsupported {
            self.synced = false;
            self.phase = SavePhase::Idle;
            return SaveOutcome::Done;
        }
        let SavePhase::Saving {
            in_flight,
            queued,
            rollback_baseline,
        } = std::mem::take(&mut self.phase)
        else {
            unreachable!();
        };
        if let Some((next_models, next_only_if_unset)) = queued {
            self.next_seq += 1;
            let next = StarredSave {
                seq: self.next_seq,
                models: next_models,
                only_if_unset: next_only_if_unset,
            };
            self.phase = SavePhase::Saving {
                in_flight: next.clone(),
                queued: None,
                rollback_baseline,
            };
            SaveOutcome::SendNext(next)
        } else if in_flight.only_if_unset {
            // Reconcile if another device committed while the seed was in flight.
            if let Some(server) = self.last_server.clone() {
                SaveOutcome::Apply(server)
            } else {
                SaveOutcome::Done
            }
        } else if self.synced {
            SaveOutcome::Rollback(self.last_server.clone().unwrap_or(rollback_baseline))
        } else {
            SaveOutcome::Done
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(list: &[&str]) -> Vec<String> {
        list.iter().map(|x| (*x).to_owned()).collect()
    }

    #[test]
    fn seeds_once_when_backend_unset_and_local_non_empty() {
        let mut sync = StarredSync::default();
        let local = s(&["opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"]);
        let eff = sync.on_server_snapshot(
            StarredSnapshot {
                synced: true,
                models: None,
                rev: 0,
            },
            &local,
        );
        let SnapshotEffect::Send(save) = eff else {
            panic!("expected seed send, got {eff:?}");
        };
        assert!(save.only_if_unset);
        assert_eq!(save.models, local);
        assert_eq!(
            sync.on_save_ok(save.seq, true, local.clone(), 1),
            SaveOutcome::Apply(local.clone())
        );
        // Subsequent null is ignored once rev >= 1.
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: None,
                    rev: 0,
                },
                &local,
            ),
            SnapshotEffect::None
        );
    }

    #[test]
    fn explicit_empty_list_from_server_is_applied_and_never_reseeded() {
        let mut sync = StarredSync::default();
        let local = s(&["claude:opus"]);
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: Some(vec![]),
                    rev: 2,
                },
                &local,
            ),
            SnapshotEffect::Apply(vec![])
        );
    }

    #[test]
    fn delayed_save_reply_never_overwrites_newer_server_snapshot() {
        let mut sync = StarredSync::default();
        sync.on_server_snapshot(
            StarredSnapshot {
                synced: true,
                models: Some(s(&["claude:opus"])),
                rev: 1,
            },
            &[],
        );
        // Mac saves A (will commit at rev 2).
        let save = sync
            .queue_save(
                s(&["claude:opus", "codex:gpt-6.2-sol"]),
                false,
                s(&["claude:opus"]),
            )
            .unwrap();
        // Before save A's reply returns, phone clears favourites (rev 3) and subscription arrives.
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: Some(vec![]),
                    rev: 3,
                },
                &[],
            ),
            SnapshotEffect::None
        );
        // Delayed reply from save A (rev 2) arrives -> must apply newer rev 3 ([]), not stale rev 2!
        assert_eq!(
            sync.on_save_ok(save.seq, true, s(&["claude:opus", "codex:gpt-6.2-sol"]), 2),
            SaveOutcome::Apply(vec![])
        );
    }

    #[test]
    fn rapid_toggles_serialize_and_ignore_intermediate_server_echo() {
        let mut sync = StarredSync::default();
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: Some(s(&["claude:opus"])),
                    rev: 1,
                },
                &[],
            ),
            SnapshotEffect::Apply(s(&["claude:opus"]))
        );

        let first = sync
            .queue_save(
                s(&["claude:opus", "codex:gpt-6.2-sol"]),
                false,
                s(&["claude:opus"]),
            )
            .expect("starts first save");
        assert!(sync
            .queue_save(
                s(&[
                    "claude:opus",
                    "codex:gpt-6.2-sol",
                    "opencode:google/gemini-4-neon"
                ]),
                false,
                s(&["claude:opus", "codex:gpt-6.2-sol"]),
            )
            .is_none());

        // Intermediate echo from server while second edit is queued must not clobber optimistic UI.
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: Some(s(&["claude:opus", "codex:gpt-6.2-sol"])),
                    rev: 2,
                },
                &[],
            ),
            SnapshotEffect::None
        );

        let SaveOutcome::SendNext(second) =
            sync.on_save_ok(first.seq, true, s(&["claude:opus", "codex:gpt-6.2-sol"]), 2)
        else {
            panic!("expected queued second save");
        };
        assert_eq!(
            second.models,
            s(&[
                "claude:opus",
                "codex:gpt-6.2-sol",
                "opencode:google/gemini-4-neon"
            ])
        );
        assert_eq!(
            sync.on_save_ok(second.seq, true, second.models.clone(), 3),
            SaveOutcome::Apply(second.models)
        );
    }

    #[test]
    fn failed_save_rolls_back_when_synced_and_keeps_local_when_unsynced() {
        let mut synced = StarredSync::default();
        synced.on_server_snapshot(
            StarredSnapshot {
                synced: true,
                models: Some(s(&["claude:opus"])),
                rev: 1,
            },
            &[],
        );
        let save = synced
            .queue_save(
                s(&["claude:opus", "codex:gpt-6.2-sol"]),
                false,
                s(&["claude:opus"]),
            )
            .unwrap();
        assert_eq!(
            synced.on_save_err(save.seq, false),
            SaveOutcome::Rollback(s(&["claude:opus"]))
        );

        let mut unsynced = StarredSync::default();
        let save2 = unsynced
            .queue_save(s(&["claude:opus"]), false, vec![])
            .unwrap();
        assert_eq!(unsynced.on_save_err(save2.seq, true), SaveOutcome::Done);
    }

    #[test]
    fn failed_save_on_unset_backend_preserves_local_baseline() {
        let mut sync = StarredSync::default();
        let local = s(&["claude:opus"]);
        let SnapshotEffect::Send(seed) = sync.on_server_snapshot(
            StarredSnapshot {
                synced: true,
                models: None,
                rev: 0,
            },
            &local,
        ) else {
            panic!("expected seed");
        };
        // User toggles another model while the seed is in flight, then both writes fail.
        assert!(sync
            .queue_save(
                s(&["claude:opus", "codex:gpt-6.2-sol"]),
                false,
                local.clone(),
            )
            .is_none());
        let SaveOutcome::SendNext(user_save) = sync.on_save_err(seed.seq, false) else {
            panic!("expected queued user save");
        };
        assert_eq!(
            sync.on_save_err(user_save.seq, false),
            SaveOutcome::Rollback(local)
        );
    }

    #[test]
    fn failed_seed_applies_authoritative_snapshot_received_mid_flight() {
        let mut sync = StarredSync::default();
        let local = s(&["claude:opus"]);
        let SnapshotEffect::Send(seed) = sync.on_server_snapshot(
            StarredSnapshot {
                synced: true,
                models: None,
                rev: 0,
            },
            &local,
        ) else {
            panic!("expected seed");
        };
        // Another device explicitly clears while the seed is in flight.
        assert_eq!(
            sync.on_server_snapshot(
                StarredSnapshot {
                    synced: true,
                    models: Some(vec![]),
                    rev: 1,
                },
                &local,
            ),
            SnapshotEffect::None
        );
        // Seed fails -> must reconcile to the recorded authoritative snapshot ([]).
        assert_eq!(
            sync.on_save_err(seed.seq, false),
            SaveOutcome::Apply(vec![])
        );
    }
}
