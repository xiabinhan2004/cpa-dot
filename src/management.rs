use crate::{config, credential, embedded, host, ok};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

const PAGE: &str = include_str!("management.html");
const PROJECT_LICENSE: &str = include_str!("../LICENSE");
const NODE_LICENSE: &str = include_str!(env!("DOT_NODE_LICENSE_FILE"));
const LICENSE_PATH: &str = "/v0/resource/plugins/dot/licenses";
const ACCOUNTS_PATH: &str = "/v0/management/plugins/dot/accounts";
const VALIDATE_PATH: &str = "/v0/management/plugins/dot/validate";
const RUNTIME_PATH: &str = "/v0/management/plugins/dot/runtime";
const PAGE_PATH: &str = "/v0/resource/plugins/dot/settings";

#[derive(Deserialize)]
struct Request {
    #[serde(rename = "Method")]
    method: String,
    #[serde(rename = "Path")]
    path: String,
    #[serde(default, rename = "Body")]
    body: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    #[serde(default)]
    worker_path: String,
    #[serde(default)]
    node_path: String,
    auth_path: String,
    #[serde(default = "default_timeout")]
    request_timeout_secs: u64,
}

fn default_timeout() -> u64 {
    300
}

pub fn registration() -> Value {
    json!({
        "resources": [
            {"Path":"/settings", "Menu":"Dot 账号设置", "Description":"选择 Codex 账号并配置 Dot"},
            {"Path":"/licenses"}
        ],
        "routes": [
            {"Method":"GET", "Path":"/plugins/dot/accounts"},
            {"Method":"POST", "Path":"/plugins/dot/validate"},
            {"Method":"GET", "Path":"/plugins/dot/runtime"}
        ]
    })
}

fn response(status: u16, content_type: &str, body: &[u8], page: bool) -> Vec<u8> {
    let mut headers = json!({
        "Content-Type": [content_type],
        "Cache-Control": ["no-store"],
        "X-Content-Type-Options": ["nosniff"]
    });
    if page {
        headers["Content-Security-Policy"] = json!(["default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"]);
        headers["X-Frame-Options"] = json!(["SAMEORIGIN"]);
        headers["Referrer-Policy"] = json!(["no-referrer"]);
    }
    ok(json!({"StatusCode":status, "Headers":headers, "Body":STANDARD.encode(body)}))
}

fn json_response(status: u16, value: Value) -> Vec<u8> {
    response(
        status,
        "application/json; charset=utf-8",
        value.to_string().as_bytes(),
        false,
    )
}

fn bad(status: u16, message: &str) -> Vec<u8> {
    json_response(status, json!({"error": message}))
}

fn string<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or("").trim()
}

fn accounts(value: &Value) -> Result<Vec<Value>, &'static str> {
    let files = value
        .get("files")
        .and_then(Value::as_array)
        .ok_or("invalid host account list")?;
    let mut result = Vec::new();
    for file in files {
        if !string(file, "provider").eq_ignore_ascii_case("codex")
            && !string(file, "type").eq_ignore_ascii_case("codex")
        {
            continue;
        }
        let path = string(file, "path");
        let disabled = file
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || string(file, "status").eq_ignore_ascii_case("disabled");
        let runtime_only = file
            .get("runtime_only")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let selectable = !disabled
            && !runtime_only
            && !path.is_empty()
            && Path::new(path).is_absolute()
            && string(file, "source").eq_ignore_ascii_case("file");
        result.push(json!({
            "name": string(file, "name"),
            "label": string(file, "label"),
            "email": string(file, "email"),
            "path": path,
            "status": string(file, "status"),
            "unavailable": file.get("unavailable").and_then(Value::as_bool).unwrap_or(false),
            "selectable": selectable
        }));
    }
    Ok(result)
}

fn list_accounts() -> Result<Vec<Value>, &'static str> {
    let value = host::call("host.auth.list", &json!({}))?;
    accounts(&value)
}

fn validate(settings: &Settings, accounts: &[Value]) -> Result<(), String> {
    let path = settings.auth_path.trim();
    if !accounts
        .iter()
        .any(|entry| entry["selectable"] == true && entry["path"].as_str() == Some(path))
    {
        return Err("Select an available file-backed Codex account from the current list".into());
    }
    config::validate_selection(
        &settings.worker_path,
        &settings.node_path,
        path,
        settings.request_timeout_secs,
    )?;
    credential::load(path).map_err(str::to_owned)?;
    Ok(())
}

pub fn handle(raw: &[u8], current: &config::Config, accepting: bool) -> Vec<u8> {
    let request: Request = match serde_json::from_slice(raw) {
        Ok(value) => value,
        Err(_) => return bad(400, "invalid management request"),
    };
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", PAGE_PATH) => response(200, "text/html; charset=utf-8", PAGE.as_bytes(), true),
        ("GET", LICENSE_PATH) => response(
            200,
            "text/plain; charset=utf-8",
            format!(
                "CPA Dot license\n\n{PROJECT_LICENSE}\n\nBundled Node.js license\n\n{NODE_LICENSE}"
            )
            .as_bytes(),
            false,
        ),
        ("GET", ACCOUNTS_PATH) => match list_accounts() {
            Ok(files) => json_response(200, json!({"accounts": files})),
            Err(_) => bad(502, "Unable to load host accounts"),
        },
        ("GET", RUNTIME_PATH) => json_response(
            200,
            json!({
                "accepting": accepting,
                "model_access_enabled": current.model_access_enabled,
                "bundled_node_available": embedded::bundled_node_available(),
                "worker_path": current.worker_path,
                "node_path": current.node_path,
                "auth_path": current.auth_path,
                "request_timeout_secs": current.request_timeout_secs
            }),
        ),
        ("POST", VALIDATE_PATH) => {
            let bytes = match request
                .body
                .as_deref()
                .filter(|body| body.len() <= 24 * 1024)
                .and_then(|body| STANDARD.decode(body).ok())
            {
                Some(bytes) if bytes.len() <= 16 * 1024 => bytes,
                _ => return bad(400, "invalid settings body"),
            };
            let settings: Settings = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(_) => return bad(400, "invalid settings body"),
            };
            match list_accounts() {
                Ok(files) => match validate(&settings, &files) {
                    Ok(()) => json_response(200, json!({"valid": true})),
                    Err(message) => bad(400, &message),
                },
                Err(_) => bad(502, "Unable to load host accounts"),
            }
        }
        _ => bad(404, "management route not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn account_list_filters_provider_and_sensitive_fields() {
        let path = std::env::current_exe().unwrap().display().to_string();
        let value = json!({"files":[
            {"provider":"codex", "name":"a.json", "path":path, "source":"file", "email":"a@example.test", "access_token":"secret", "status_message":"secret", "base_url":"secret"},
            {"type":"codex", "name":"disabled", "path":path, "source":"file", "disabled":true},
            {"type":"codex", "name":"memory", "path":path, "source":"memory"},
            {"provider":"other", "path":path, "source":"file"}
        ]});
        let list = accounts(&value).unwrap();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["selectable"], true);
        assert_eq!(list[1]["selectable"], false);
        assert_eq!(list[2]["selectable"], false);
        assert!(!serde_json::to_string(&list).unwrap().contains("secret"));
        assert!(accounts(&json!({})).is_err());
    }

    #[test]
    fn validation_requires_current_selectable_account_and_valid_settings() {
        let id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("dot-management-{id}.json"));
        std::fs::write(&path, br#"{"access_token":"test-token"}"#).unwrap();
        let auth = path.display().to_string();
        let worker = std::env::current_exe().unwrap().display().to_string();
        let mut settings = Settings {
            worker_path: worker,
            node_path: "node".into(),
            auth_path: auth.clone(),
            request_timeout_secs: 300,
        };
        let list = vec![json!({"path":auth, "selectable":true})];
        assert!(
            validate(&settings, &list).is_ok(),
            "{:?}",
            validate(&settings, &list)
        );
        assert!(validate(&settings, &[]).is_err());
        assert!(validate(
            &settings,
            &[json!({"path":settings.auth_path, "selectable":false})]
        )
        .is_err());
        settings.request_timeout_secs = 0;
        assert!(validate(&settings, &list).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn resource_is_static_and_other_routes_are_exact() {
        let request =
            |method, path| serde_json::to_vec(&json!({"Method":method, "Path":path})).unwrap();
        let reply: Value = serde_json::from_slice(&handle(
            &request("GET", PAGE_PATH),
            &config::Config::default(),
            false,
        ))
        .unwrap();
        assert_eq!(reply["result"]["StatusCode"], 200);
        let body = STANDARD
            .decode(reply["result"]["Body"].as_str().unwrap())
            .unwrap();
        assert_eq!(body, PAGE.as_bytes());
        let licenses: Value = serde_json::from_slice(&handle(
            &request("GET", LICENSE_PATH),
            &config::Config::default(),
            false,
        ))
        .unwrap();
        assert_eq!(licenses["result"]["StatusCode"], 200);
        let body = STANDARD
            .decode(licenses["result"]["Body"].as_str().unwrap())
            .unwrap();
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains(PROJECT_LICENSE));
        assert!(text.contains(NODE_LICENSE));
        let reply: Value = serde_json::from_slice(&handle(
            &request("POST", PAGE_PATH),
            &config::Config::default(),
            false,
        ))
        .unwrap();
        assert_eq!(reply["result"]["StatusCode"], 404);
    }
}
