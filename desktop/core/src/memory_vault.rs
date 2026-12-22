// Data model and diff helpers for the Memory Vault browser panel
// (desktop/gpui/src/memory_vault.rs).
use crate::inbox::parse_ms;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum VaultScope {
    Global,
    Project,
    Repo,
}

impl VaultScope {
    pub fn from_raw(raw: &str) -> Self {
        match raw {
            "global" => Self::Global,
            "project" => Self::Project,
            _ => Self::Repo,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Global => "Global",
            Self::Project => "Projects",
            Self::Repo => "Repos",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultFile {
    pub path: String,
    pub scope: VaultScope,
    pub scope_id: String,
    pub tier: u8,
    pub bytes: u64,
    pub updated_ms: Option<i64>,
}

impl VaultFile {
    pub fn decode(v: &Value) -> Option<Self> {
        let path = v["path"].as_str()?.to_owned();
        Some(Self {
            path,
            scope: VaultScope::from_raw(v["scope"].as_str().unwrap_or("repo")),
            scope_id: v["scopeId"].as_str().unwrap_or("").to_owned(),
            tier: v["tier"].as_u64().unwrap_or(2) as u8,
            bytes: v["bytes"].as_u64().unwrap_or(0),
            updated_ms: v["updatedAt"].as_str().and_then(parse_ms),
        })
    }

    /// Short display label inside a scope section.
    pub fn short_name(&self) -> &str {
        self.path
            .strip_prefix("global/")
            .or_else(|| self.path.strip_prefix("projects/"))
            .or_else(|| self.path.strip_prefix("repos/"))
            .unwrap_or(&self.path)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultFileDetail {
    pub file: VaultFile,
    pub content: String,
}

impl VaultFileDetail {
    pub fn decode(v: &Value) -> Option<Self> {
        let file = VaultFile::decode(v)?;
        let content = v["content"].as_str()?.to_owned();
        Some(Self { file, content })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultProposal {
    pub id: String,
    pub target_path: String,
    pub bytes: u64,
    pub created_ms: Option<i64>,
    pub preview: String,
    pub current_text: String,
    pub proposed_text: String,
}

impl VaultProposal {
    pub fn decode(v: &Value) -> Option<Self> {
        let id = v["id"].as_str()?.to_owned();
        let target_path = v["targetPath"].as_str()?.to_owned();
        Some(Self {
            id,
            target_path,
            bytes: v["bytes"].as_u64().unwrap_or(0),
            created_ms: v["createdAt"].as_str().and_then(parse_ms),
            preview: v["preview"].as_str().unwrap_or("").to_owned(),
            current_text: v["currentText"].as_str().unwrap_or("").to_owned(),
            proposed_text: v["proposedText"].as_str().unwrap_or("").to_owned(),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DreamerStatus {
    pub running: bool,
    pub last_run_ms: Option<i64>,
    pub last_summary: Option<String>,
    pub last_error: Option<String>,
    pub pending_threads: usize,
}

impl DreamerStatus {
    pub fn decode(v: &Value) -> Self {
        Self {
            running: v["running"].as_bool().unwrap_or(false),
            last_run_ms: v["lastRunAt"].as_str().and_then(parse_ms),
            last_summary: v["lastSummary"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            last_error: v["lastError"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            pending_threads: v["pendingThreads"].as_u64().unwrap_or(0) as usize,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MemoryVaultStatus {
    /// Always true from a runner since 21 Dec 2026, when the vault became
    /// standard; an older one sends false with its `memoryVault` experiment off.
    pub enabled: bool,
    pub files: Vec<VaultFile>,
    pub proposals: Vec<VaultProposal>,
    pub dreamer: DreamerStatus,
}

impl MemoryVaultStatus {
    pub fn decode(v: &Value) -> Self {
        let enabled = v["enabled"].as_bool().unwrap_or(false);
        let files = v["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(VaultFile::decode)
            .collect();
        let proposals = v["proposals"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(VaultProposal::decode)
            .collect();
        let dreamer = if v["dreamer"].is_object() {
            DreamerStatus::decode(&v["dreamer"])
        } else {
            DreamerStatus::default()
        };
        Self {
            enabled,
            files,
            proposals,
            dreamer,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffKind {
    Same,
    Added,
    Removed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffKind,
    pub text: String,
}

/// Compact line-level LCS diff between current and proposed Tier-1 rule text.
/// Falls back to remove-all/add-all if a file exceeds 400 lines so UI stays O(1) snappy.
pub fn line_diff(current: &str, proposed: &str) -> Vec<DiffLine> {
    let a: Vec<&str> = if current.is_empty() {
        Vec::new()
    } else {
        current.lines().collect()
    };
    let b: Vec<&str> = if proposed.is_empty() {
        Vec::new()
    } else {
        proposed.lines().collect()
    };
    if a.len() * b.len() > 160_000 {
        let mut out = Vec::with_capacity(a.len() + b.len());
        for line in a {
            out.push(DiffLine {
                kind: DiffKind::Removed,
                text: line.to_owned(),
            });
        }
        for line in b {
            out.push(DiffLine {
                kind: DiffKind::Added,
                text: line.to_owned(),
            });
        }
        return out;
    }
    let (m, n) = (a.len(), b.len());
    let mut dp = vec![vec![0u32; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i][j] = if a[i] == b[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < m && j < n {
        if a[i] == b[j] {
            out.push(DiffLine {
                kind: DiffKind::Same,
                text: a[i].to_owned(),
            });
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            out.push(DiffLine {
                kind: DiffKind::Removed,
                text: a[i].to_owned(),
            });
            i += 1;
        } else {
            out.push(DiffLine {
                kind: DiffKind::Added,
                text: b[j].to_owned(),
            });
            j += 1;
        }
    }
    while i < m {
        out.push(DiffLine {
            kind: DiffKind::Removed,
            text: a[i].to_owned(),
        });
        i += 1;
    }
    while j < n {
        out.push(DiffLine {
            kind: DiffKind::Added,
            text: b[j].to_owned(),
        });
        j += 1;
    }
    out
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_status_and_proposals() {
        let v = json!({
            "enabled": true,
            "files": [
                { "path": "global/RULES.md", "scope": "global", "scopeId": "global", "tier": 1, "bytes": 42, "updatedAt": "2026-11-30T10:00:00Z" },
                { "path": "projects/p_1/NOTES.md", "scope": "project", "scopeId": "p_1", "tier": 2, "bytes": 1200 }
            ],
            "proposals": [
                {
                    "id": "abcdef012345-global__RULES.md",
                    "targetPath": "global/RULES.md",
                    "bytes": 60,
                    "createdAt": "2026-11-30T10:05:00Z",
                    "preview": "- Always run checks",
                    "currentText": "# Rules\n- Keep it simple\n",
                    "proposedText": "# Rules\n- Keep it simple\n- Always run checks\n"
                }
            ],
            "dreamer": {
                "running": false,
                "lastRunAt": "2026-11-30T10:05:00Z",
                "lastSummary": "Extracted 1 lesson",
                "pendingThreads": 2
            }
        });
        let st = MemoryVaultStatus::decode(&v);
        assert!(st.enabled);
        assert_eq!(st.files.len(), 2);
        assert_eq!(st.files[0].short_name(), "RULES.md");
        assert_eq!(st.files[1].scope, VaultScope::Project);
        assert_eq!(st.proposals.len(), 1);
        assert_eq!(st.dreamer.pending_threads, 2);
        assert_eq!(
            st.dreamer.last_summary.as_deref(),
            Some("Extracted 1 lesson")
        );
    }

    #[test]
    fn line_diff_marks_additions_and_removals() {
        let diff = line_diff("a\nb\nc\n", "a\nx\nc\nd\n");
        assert_eq!(
            diff,
            vec![
                DiffLine {
                    kind: DiffKind::Same,
                    text: "a".into()
                },
                DiffLine {
                    kind: DiffKind::Removed,
                    text: "b".into()
                },
                DiffLine {
                    kind: DiffKind::Added,
                    text: "x".into()
                },
                DiffLine {
                    kind: DiffKind::Same,
                    text: "c".into()
                },
                DiffLine {
                    kind: DiffKind::Added,
                    text: "d".into()
                },
            ]
        );
    }
}
