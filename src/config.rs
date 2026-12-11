use serde::Deserialize;
use std::path::Path;

pub const PROVIDER: &str = "dot";

// Static model identifiers derived from the reference catalogue. Runtime availability depends
// on the selected account and the upstream service.
pub const MODELS: &[(&str, &str, u64)] = &[
    ("gpt-6.2-sol", "GPT-6.2-Sol", 500_000),
    ("gpt-6.2-astra", "GPT-6.2-Astra", 272_000),
    ("gpt-6.1-terra", "GPT-6.1 Terra", 500_000),
    ("gpt-6.1-sol", "GPT-6.1-Sol", 500_000),
    ("gpt-6-sol", "GPT-6-Sol", 272_000),
    ("gpt-6-luna", "GPT-6-Luna", 272_000),
    ("gpt-6-astra", "GPT-6-Astra", 272_000),
    ("gpt-5.6-luna", "GPT-5.6-Luna", 272_000),
    ("gpt-image-2", "GPT Image 2", 272_000),
];

pub const PREFIX: &str = "dot/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub worker_path: String,
    pub node_path: String,
    pub auth_path: String,
    pub auth_paths: Vec<String>,
    pub auth_index: Option<usize>,
    pub model_access_enabled: bool,
    pub request_timeout_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            worker_path: String::new(),
            node_path: "node".into(),
            auth_path: String::new(),
            auth_paths: Vec::new(),
            auth_index: None,
            model_access_enabled: true,
            request_timeout_secs: 300,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum AuthPaths {
    One(String),
    Many(Vec<String>),
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    #[serde(default)]
    worker_path: String,
    #[serde(default)]
    node_path: String,
    #[serde(default)]
    auth_path: Option<AuthPaths>,
    #[serde(default)]
    auth_paths: Option<Vec<String>>,
    #[serde(default)]
    auth_index: Option<usize>,
    #[serde(default)]
    model_access_enabled: Option<bool>,
    #[serde(default)]
    request_timeout_secs: Option<u64>,
    #[serde(default, rename = "enabled")]
    _enabled: Option<bool>,
    #[serde(default, rename = "priority")]
    _priority: Option<i64>,
    #[serde(default, rename = "version")]
    _version: Option<yaml_serde::Value>,
    #[serde(default, rename = "store")]
    _store: Option<yaml_serde::Value>,
}

impl RawConfig {
    fn into_config(self) -> Result<Config, String> {
        self.into_config_for_runtime(crate::embedded::bundled_node_available())
    }

    fn into_config_for_runtime(self, bundled: bool) -> Result<Config, String> {
        let worker_path = if bundled {
            String::new()
        } else {
            let path = self.worker_path.trim().to_owned();
            if !path.is_empty() && !Path::new(&path).is_absolute() {
                return Err(
                    "worker_path must be an absolute path to the Dot worker entry file".into(),
                );
            }
            if !path.is_empty() && !Path::new(&path).is_file() {
                return Err("worker_path does not name an existing file".into());
            }
            path
        };
        let auth_paths_configured = self.auth_path.is_some() || self.auth_paths.is_some();
        let auth_paths = match (self.auth_path, self.auth_paths) {
            (Some(_), Some(_)) => return Err("use either auth_path or auth_paths, not both".into()),
            (Some(AuthPaths::One(path)), None) => vec![path],
            (Some(AuthPaths::Many(paths)), None) | (None, Some(paths)) => paths,
            (None, None) => Vec::new(),
        };
        let auth_paths: Vec<String> = auth_paths
            .into_iter()
            .map(|path| path.trim().to_owned())
            .collect();
        if auth_paths.is_empty() && auth_paths_configured {
            return Err("auth_path or auth_paths must not be empty".into());
        }
        if auth_paths
            .iter()
            .any(|path| path.is_empty() || !Path::new(path).is_absolute())
        {
            return Err(
                "auth_path or auth_paths must contain absolute Codex authentication JSON paths"
                    .into(),
            );
        }
        let auth_index = self.auth_index;
        if auth_paths.len() > 1 && auth_index.is_none() {
            return Err(
                "auth_index is required when auth_path or auth_paths contains multiple files"
                    .into(),
            );
        }
        if let Some(index) = auth_index {
            if index >= auth_paths.len() {
                return Err("auth_index is outside the configured authentication file list".into());
            }
        }
        let node_path = if bundled {
            "node".to_owned()
        } else {
            match self.node_path.trim() {
                "" => "node".to_owned(),
                value => value.to_owned(),
            }
        };
        let request_timeout_secs = self.request_timeout_secs.unwrap_or(300);
        if !(1..=86_400).contains(&request_timeout_secs) {
            return Err("request_timeout_secs must be between 1 and 86400".into());
        }
        let auth_path = auth_paths
            .get(auth_index.unwrap_or(0))
            .cloned()
            .unwrap_or_default();
        Ok(Config {
            worker_path,
            node_path,
            auth_path,
            auth_paths,
            auth_index,
            model_access_enabled: self.model_access_enabled.unwrap_or(true),
            request_timeout_secs,
        })
    }
}

// CPA passes the selected plugins.configs.<id> mapping, not the complete configuration.
pub fn parse(raw_yaml: &[u8]) -> Result<Config, String> {
    if raw_yaml.iter().all(u8::is_ascii_whitespace) {
        return Ok(Config::default());
    }
    let raw: RawConfig = yaml_serde::from_slice(raw_yaml)
        .map_err(|_| "plugin configuration is not valid YAML or has unknown fields")?;
    raw.into_config()
}

pub fn validate_selection(
    worker_path: &str,
    node_path: &str,
    auth_path: &str,
    request_timeout_secs: u64,
) -> Result<Config, String> {
    RawConfig {
        worker_path: worker_path.to_owned(),
        node_path: node_path.to_owned(),
        auth_path: Some(AuthPaths::One(auth_path.to_owned())),
        request_timeout_secs: Some(request_timeout_secs),
        ..RawConfig::default()
    }
    .into_config()
}

pub fn strip_prefix(model: &str) -> Option<&str> {
    let rest = model.strip_prefix(PREFIX)?;
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

#[cfg(test)]
pub fn base_model(id: &str) -> bool {
    MODELS.iter().any(|(name, _, _)| *name == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_yaml() -> String {
        let path = std::env::current_exe()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        format!("enabled: true\npriority: 1\nstore: {{id: dot}}\nworker_path: \"{path}\"\nnode_path: node\nauth_path: \"{path}\"\n")
    }

    #[test]
    fn parses_valid_configuration() {
        let config = parse(valid_yaml().as_bytes()).unwrap();
        assert_eq!(config.node_path, "node");
        assert_eq!(config.request_timeout_secs, 300);
        let yaml = format!("{}request_timeout_secs: 0\n", valid_yaml());
        assert!(parse(yaml.as_bytes()).is_err());
        let yaml = format!("{}request_timeout_secs: 86401\n", valid_yaml());
        assert!(parse(yaml.as_bytes()).is_err());
        let yaml = format!("{}request_timeout_secs: 1\n", valid_yaml());
        assert_eq!(parse(yaml.as_bytes()).unwrap().request_timeout_secs, 1);
    }

    #[test]
    fn model_access_defaults_to_enabled_and_persists_without_an_account() {
        assert!(parse(b"").unwrap().model_access_enabled);
        assert!(parse(valid_yaml().as_bytes()).unwrap().model_access_enabled);
        for enabled in [false, true] {
            let yaml = format!("model_access_enabled: {enabled}\n");
            let config = parse(yaml.as_bytes()).unwrap();
            assert_eq!(config.model_access_enabled, enabled);
            assert!(config.auth_path.is_empty());
            let config = parse(format!("{}{yaml}", valid_yaml()).as_bytes()).unwrap();
            assert_eq!(config.model_access_enabled, enabled);
        }
        let worker = std::env::current_exe()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let config =
            parse(format!("worker_path: '{worker}'\nmodel_access_enabled: false\n").as_bytes())
                .unwrap();
        assert!(!config.model_access_enabled);
        assert!(config.auth_path.is_empty());
        assert_eq!(
            config.worker_path,
            if crate::embedded::bundled_node_available() {
                ""
            } else {
                &worker
            }
        );
        assert!(parse(b"model_access_enabled: invalid\n").is_err());
    }

    #[test]
    fn selects_configured_authentication_file_explicitly() {
        let yaml = valid_yaml();
        let single = parse(yaml.as_bytes()).unwrap();
        let first = single.auth_path.clone();
        let second = Path::new(&first)
            .with_file_name("other-auth.json")
            .display()
            .to_string()
            .replace('\\', "/");
        let original = format!("auth_path: \"{first}\"");
        let replacement = format!("auth_paths: [\"{first}\", \"{second}\"]");
        let many = yaml.replace(&original, &replacement);

        assert_eq!(single.auth_paths, vec![first.clone()]);
        assert_eq!(single.auth_index, None);
        assert!(parse(many.as_bytes())
            .unwrap_err()
            .contains("auth_index is required"));
        for (index, expected) in [(0, &first), (1, &second)] {
            let selected = parse(format!("{many}auth_index: {index}\n").as_bytes()).unwrap();
            assert_eq!(&selected.auth_path, expected);
            assert_eq!(selected.auth_index, Some(index));
            let sequence = parse(
                format!(
                    "{}auth_index: {index}\n",
                    many.replace("auth_paths:", "auth_path:")
                )
                .as_bytes(),
            )
            .unwrap();
            assert_eq!(sequence, selected);
        }
        assert!(parse(format!("{many}auth_index: 2\n").as_bytes()).is_err());
        assert!(parse(format!("{many}auth_index: -1\n").as_bytes()).is_err());
        assert!(parse(format!("{many}auth_index: 1.5\n").as_bytes()).is_err());
        assert!(parse(format!("{many}auth_index: null\n").as_bytes()).is_err());
        assert!(parse(format!("{yaml}auth_index: 1\n").as_bytes()).is_err());
        assert_eq!(
            parse(format!("{yaml}auth_index: 0\n").as_bytes())
                .unwrap()
                .auth_path,
            first
        );
        assert!(parse(format!("{yaml}auth_paths: []\n").as_bytes()).is_err());
        assert!(parse(yaml.replace(&original, "auth_paths: []").as_bytes()).is_err());
        assert!(parse(
            yaml.replace(&original, "auth_paths: [relative.json]")
                .as_bytes()
        )
        .is_err());
        assert!(parse(yaml.replace(&original, "auth_paths: [\"\"]").as_bytes()).is_err());
        assert!(parse(b"auth_index: 0\n").is_err());
    }

    #[test]
    fn accepts_account_only_and_rejects_unknown_nesting() {
        let auth = std::env::current_exe()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let config = parse(format!("auth_path: '{auth}'\n").as_bytes()).unwrap();
        assert_eq!(config.auth_path, auth);
        assert!(config.worker_path.is_empty());
        assert!(parse(b"dot:\n  worker_path: \"/tmp/w.js\"\n".as_slice()).is_err());
        let relative = parse(b"worker_path: \"relative.js\"\n".as_slice());
        assert_eq!(relative.is_ok(), crate::embedded::bundled_node_available());
        assert!(parse(b"just a scalar".as_slice()).is_err());
        assert!(parse(b"unexpected_field: 1\n".as_slice()).is_err());
        assert_eq!(
            parse(b"enabled: true\npriority: 0\n").unwrap(),
            Config::default()
        );
        assert_eq!(
            parse(b"node_path: custom-node\n").unwrap().node_path,
            if crate::embedded::bundled_node_available() {
                "node"
            } else {
                "custom-node"
            }
        );
    }

    #[test]
    fn bundled_runtime_ignores_legacy_paths_and_preserves_other_settings() {
        let auth = std::env::current_exe()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let yaml = format!(
            "worker_path: relative-missing-worker.mjs\nnode_path: missing-node\nauth_paths: ['{auth}', '{auth}']\nauth_index: 1\nmodel_access_enabled: false\nrequest_timeout_secs: 23\nenabled: true\npriority: 7\n"
        );
        let parse_raw = || yaml_serde::from_slice::<RawConfig>(yaml.as_bytes()).unwrap();
        let config = parse_raw().into_config_for_runtime(true).unwrap();
        assert_eq!(config.worker_path, "");
        assert_eq!(config.node_path, "node");
        assert_eq!(config.auth_path, auth);
        assert_eq!(config.auth_paths.len(), 2);
        assert_eq!(config.auth_index, Some(1));
        assert!(!config.model_access_enabled);
        assert_eq!(config.request_timeout_secs, 23);
        assert!(parse_raw().into_config_for_runtime(false).is_err());

        let missing = std::env::temp_dir().join("dot-missing-legacy-worker-fixture.mjs");
        let missing_yaml = format!(
            "worker_path: '{}'\n",
            missing.display().to_string().replace('\\', "/")
        );
        let raw: RawConfig = yaml_serde::from_slice(missing_yaml.as_bytes()).unwrap();
        assert!(raw.into_config_for_runtime(true).is_ok());
        let raw: RawConfig = yaml_serde::from_slice(missing_yaml.as_bytes()).unwrap();
        assert!(raw.into_config_for_runtime(false).is_err());
    }

    #[test]
    fn strips_only_the_dot_prefix() {
        assert_eq!(strip_prefix("dot/gpt-6.2-sol"), Some("gpt-6.2-sol"));
        assert_eq!(strip_prefix("dot/"), None);
        assert_eq!(strip_prefix("gpt-6.2-sol"), None);
        assert_eq!(strip_prefix("dot/dot/gpt-6"), Some("dot/gpt-6"));
    }

    #[test]
    fn registers_the_bridge_catalogue() {
        assert_eq!(MODELS.len(), 9);
        assert!(base_model("gpt-6.2-sol"));
        assert!(base_model("gpt-image-2"));
    }
}
