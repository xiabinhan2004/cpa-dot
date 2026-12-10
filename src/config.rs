use serde::Deserialize;
use std::path::Path;

pub const PROVIDER: &str = "dot";

// Bridge model identifiers from the vendored constants.mjs catalogue. The registrar exposes
// every one of these as `dot/<id>`, including the image model, which the worker routes to the
// native Codex image endpoints instead of a text thread.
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
    pub request_timeout_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            worker_path: String::new(),
            node_path: "node".into(),
            auth_path: String::new(),
            request_timeout_secs: 300,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    #[serde(default)]
    worker_path: String,
    #[serde(default)]
    node_path: String,
    #[serde(default)]
    auth_path: String,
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
        let worker_path = self.worker_path.trim().to_owned();
        if worker_path.is_empty() || !Path::new(&worker_path).is_absolute() {
            return Err("worker_path must be an absolute path to the Dot worker entry file".into());
        }
        if !Path::new(&worker_path).is_file() {
            return Err("worker_path does not name an existing file".into());
        }
        let auth_path = self.auth_path.trim().to_owned();
        if auth_path.is_empty() || !Path::new(&auth_path).is_absolute() {
            return Err(
                "auth_path must be an absolute path to a Codex authentication JSON file".into(),
            );
        }
        let node_path = match self.node_path.trim() {
            "" => "node".to_owned(),
            value => value.to_owned(),
        };
        let request_timeout_secs = self.request_timeout_secs.unwrap_or(300);
        if !(1..=86_400).contains(&request_timeout_secs) {
            return Err("request_timeout_secs must be between 1 and 86400".into());
        }
        Ok(Config {
            worker_path,
            node_path,
            auth_path,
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
    if raw.worker_path.trim().is_empty() && raw.auth_path.trim().is_empty() {
        if raw
            .request_timeout_secs
            .is_some_and(|n| !(1..=86_400).contains(&n))
        {
            return Err("request_timeout_secs must be between 1 and 86400".into());
        }
        let mut config = Config::default();
        if let Some(timeout) = raw.request_timeout_secs {
            config.request_timeout_secs = timeout;
        }
        return Ok(config);
    }
    raw.into_config()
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
    fn rejects_missing_worker_and_unknown_nesting() {
        assert!(parse(b"auth_path: \"/tmp/a.json\"\n".as_slice()).is_err());
        assert!(parse(b"dot:\n  worker_path: \"/tmp/w.js\"\n".as_slice()).is_err());
        assert!(parse(b"worker_path: \"relative.js\"\n".as_slice()).is_err());
        assert!(parse(b"just a scalar".as_slice()).is_err());
        assert!(parse(b"unexpected_field: 1\n".as_slice()).is_err());
        assert_eq!(
            parse(b"enabled: true\npriority: 0\n").unwrap(),
            Config::default()
        );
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
