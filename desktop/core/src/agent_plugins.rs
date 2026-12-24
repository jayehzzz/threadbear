// Agent Plugins v1.0.0 view model (docs/protocol/tools.md, "Agent plugins"),
// decoded forgivingly from `plugins.list` and `plugins.updated`.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrustState {
    NotNeeded,
    Untrusted,
    Changed,
    Trusted,
}

impl TrustState {
    pub fn decode(raw: Option<&str>) -> Self {
        match raw {
            Some("untrusted") => Self::Untrusted,
            Some("changed") => Self::Changed,
            Some("trusted") => Self::Trusted,
            _ => Self::NotNeeded,
        }
    }

    pub fn needs_trust(self) -> bool {
        matches!(self, Self::Untrusted | Self::Changed)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginSkill {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginMcpServer {
    pub name: String,
    pub transport: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginEntry {
    pub id: String,
    pub dir: String,
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    pub valid: bool,
    pub trust_state: TrustState,
    /// What trusting it would bind, as the runner shows it; sent back with
    /// `plugins.trust` so a folder changed since isn't trusted unseen.
    pub digest: Option<String>,
    pub mcp_commands: Vec<String>,
    pub skills: Vec<PluginSkill>,
    pub mcp_servers: Vec<PluginMcpServer>,
    pub ignored_extensions: Vec<String>,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
    /// It adds things to threads. What those can do is on the Plugins page,
    /// so that's the only place it can be allowed.
    pub on_page: bool,
}

impl PluginEntry {
    pub fn decode(v: &Value) -> Option<Self> {
        let id = v.get("id")?.as_str()?.to_owned();
        if id.is_empty() {
            return None;
        }
        let dir = v
            .get("dir")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let name = v
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_owned();
        let version = v
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let description = v
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let valid = v.get("valid").and_then(Value::as_bool).unwrap_or(false);
        let trust_state = TrustState::decode(v.get("trustState").and_then(Value::as_str));
        let digest = v.get("digest").and_then(Value::as_str).map(str::to_owned);
        let strings = |key: &str| -> Vec<String> {
            v.get(key)
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default()
        };
        let skills = v
            .get("skills")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item.get("name")?.as_str()?.to_owned();
                        let description = item
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        Some(PluginSkill { name, description })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mcp_servers = v
            .get("mcpServers")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item.get("name")?.as_str()?.to_owned();
                        let transport = item
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("stdio")
                            .to_owned();
                        let detail = item
                            .get("detail")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        Some(PluginMcpServer {
                            name,
                            transport,
                            detail,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Self {
            id,
            dir,
            name,
            version,
            description,
            enabled,
            valid,
            trust_state,
            digest,
            mcp_commands: strings("mcpCommands"),
            skills,
            mcp_servers,
            ignored_extensions: strings("ignoredExtensions"),
            warnings: strings("warnings"),
            errors: strings("errors"),
            on_page: v.get("access").is_some_and(Value::is_string),
        })
    }

    pub fn summary_counts(&self) -> String {
        let mut parts = Vec::new();
        let sk = self.skills.len();
        if sk > 0 {
            parts.push(if sk == 1 {
                "1 skill".to_owned()
            } else {
                format!("{sk} skills")
            });
        }
        let mc = self.mcp_servers.len();
        if mc > 0 {
            parts.push(if mc == 1 {
                "1 MCP server".to_owned()
            } else {
                format!("{mc} MCP servers")
            });
        }
        if parts.is_empty() {
            "No skills or MCP servers".to_owned()
        } else {
            parts.join(", ")
        }
    }

    pub fn status_text(&self) -> &'static str {
        if !self.valid {
            return "Invalid manifest";
        }
        match self.trust_state {
            TrustState::Untrusted => "Waiting for trust",
            TrustState::Changed => "Changed since you trusted it",
            TrustState::Trusted | TrustState::NotNeeded => {
                if self.enabled {
                    "Active"
                } else {
                    "Off"
                }
            }
        }
    }

    pub fn trust_tooltip(&self) -> String {
        let mut allows: Vec<String> = Vec::new();
        if !self.skills.is_empty() {
            let names: Vec<&str> = self.skills.iter().map(|s| s.name.as_str()).collect();
            allows.push(format!("skills {}", names.join(", ")));
        }
        allows.extend(self.mcp_commands.iter().cloned());
        if allows.is_empty() {
            format!("Trust and turn on {}", self.name)
        } else {
            format!(
                "Trust and turn on {} (allows: {})",
                self.name,
                allows.join("; ")
            )
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginsSnapshot {
    pub enabled: bool,
    pub plugins: Vec<PluginEntry>,
}

impl PluginsSnapshot {
    pub fn decode(v: &Value) -> Self {
        let enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let plugins = v
            .get("plugins")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(PluginEntry::decode).collect())
            .unwrap_or_default();
        Self { enabled, plugins }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_plugins_snapshot_and_formats_summaries() {
        let snap = PluginsSnapshot::decode(&json!({
            "enabled": true,
            "plugins": [{
                "id": "convex",
                "dir": "/tmp/convex",
                "name": "convex",
                "version": "1.20.0",
                "description": "Convex plugin",
                "enabled": false,
                "valid": true,
                "trustState": "untrusted",
                "digest": "abc123",
                "mcpCommands": ["convex: ./node_modules/.bin/convex mcp start"],
                "skills": [
                    { "name": "auth", "description": "Add auth" },
                    { "name": "billing", "description": "Add billing" }
                ],
                "mcpServers": [
                    { "name": "convex", "type": "stdio", "detail": "./node_modules/.bin/convex mcp start" }
                ],
                "ignoredExtensions": ["com.openai"],
                "warnings": [],
                "errors": []
            }]
        }));
        assert!(snap.enabled);
        assert_eq!(snap.plugins.len(), 1);
        let p = &snap.plugins[0];
        assert_eq!(p.summary_counts(), "2 skills, 1 MCP server");
        assert_eq!(p.status_text(), "Waiting for trust");
        assert!(p.trust_state.needs_trust());
        assert!(p
            .trust_tooltip()
            .contains("./node_modules/.bin/convex mcp start"));
        assert!(p.trust_tooltip().contains("skills auth, billing"));
        assert_eq!(p.digest.as_deref(), Some("abc123"));
    }

    #[test]
    fn skips_malformed_plugin_entries_without_panicking() {
        let snap = PluginsSnapshot::decode(&json!({
            "enabled": true,
            "plugins": [{}, { "id": "" }, { "id": "ok", "valid": false }]
        }));
        assert_eq!(snap.plugins.len(), 1);
        assert_eq!(snap.plugins[0].status_text(), "Invalid manifest");
    }
}
