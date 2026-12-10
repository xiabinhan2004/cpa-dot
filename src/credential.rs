use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_AUTH_BYTES: u64 = 1024 * 1024;

// The selected file is read-only: this plugin neither refreshes it nor participates
// in CPA's multi-account scheduling. Conversation affinity belongs to the worker.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub access_token: String,
    pub account_id: String,
    pub id_token: String,
}

fn string(value: &Value, name: &str) -> String {
    value
        .get(name)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned()
}

pub fn load(path: &str) -> Result<Credential, &'static str> {
    if path.is_empty() || !Path::new(path).is_absolute() {
        return Err("auth_path must be an absolute path to a Codex authentication JSON file");
    }
    let file = File::open(path).map_err(|_| "authentication file is missing or unreadable")?;
    let mut bytes = Vec::new();
    file.take(MAX_AUTH_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "authentication file is unreadable")?;
    if bytes.len() as u64 > MAX_AUTH_BYTES {
        return Err("authentication file exceeds the size limit");
    }
    let root: Value =
        serde_json::from_slice(&bytes).map_err(|_| "authentication file is not valid JSON")?;
    parse(&root, now())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn credential_field(tokens: &Value, root: &Value, names: &[&str]) -> String {
    for source in [tokens, root] {
        for &name in names {
            let value = string(source, name);
            if !value.is_empty() {
                return value;
            }
        }
    }
    String::new()
}

fn parse(root: &Value, now: u64) -> Result<Credential, &'static str> {
    let disabled = match root.get("disabled") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::String(value)) => match value.trim() {
            "1" | "t" | "T" | "TRUE" | "true" | "True" => true,
            "0" | "f" | "F" | "FALSE" | "false" | "False" => false,
            _ => return Err("authentication file has an invalid disabled value"),
        },
        Some(_) => return Err("authentication file has an invalid disabled value"),
    };
    if disabled {
        return Err("authentication file is disabled");
    }

    let tokens = root.get("tokens").filter(|v| v.is_object()).unwrap_or(root);
    let access_token = credential_field(tokens, root, &["access_token", "access"]);
    if access_token.is_empty() {
        return Err("authentication file is missing access_token");
    }
    let id_token = credential_field(tokens, root, &["id_token"]);
    let account_id = credential_field(tokens, root, &["account_id", "chatgpt_account_id"]);
    if let Some(exp) = jwt_exp(&access_token) {
        if exp <= now {
            return Err("authentication access_token has expired; update the selected auth file");
        }
    }
    let expiry = string(root, "expired");
    if !expiry.is_empty() {
        let exp =
            parse_rfc3339(&expiry).ok_or("authentication file has an invalid expired timestamp")?;
        if exp <= now as i64 {
            return Err("authentication access_token has expired; update the selected auth file");
        }
    }
    Ok(Credential {
        access_token,
        account_id,
        id_token,
    })
}

fn jwt_exp(token: &str) -> Option<u64> {
    let mut segments = token.split('.');
    segments.next()?;
    let bytes = URL_SAFE_NO_PAD
        .decode(segments.next()?.trim_end_matches('='))
        .ok()?;
    let payload: Value = serde_json::from_slice(&bytes).ok()?;
    payload.get("exp")?.as_u64()
}

// CPA writes RFC3339. Convert without timezone-dependent system APIs.
fn parse_rfc3339(input: &str) -> Option<i64> {
    let b = input.as_bytes();
    if b.len() < 20
        || b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || !matches!(b.get(10), Some(b'T' | b't'))
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return None;
    }
    fn num(b: &[u8]) -> Option<i64> {
        b.iter().try_fold(0_i64, |n, v| {
            if v.is_ascii_digit() {
                Some(n * 10 + i64::from(v - b'0'))
            } else {
                None
            }
        })
    }
    let year = num(&b[0..4])?;
    let month = num(&b[5..7])?;
    let day = num(&b[8..10])?;
    let hour = num(&b[11..13])?;
    let minute = num(&b[14..16])?;
    let second = num(&b[17..19])?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if day < 1 || day > days_month || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let mut pos = 19;
    if b.get(pos) == Some(&b'.') {
        pos += 1;
        let start = pos;
        while b.get(pos).is_some_and(u8::is_ascii_digit) {
            pos += 1;
        }
        if pos == start {
            return None;
        }
    }
    let offset = match b.get(pos) {
        Some(b'Z' | b'z') if pos + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if pos + 6 == b.len() && b[pos + 3] == b':' => {
            let h = num(&b[pos + 1..pos + 3])?;
            let m = num(&b[pos + 4..pos + 6])?;
            if h > 23 || m > 59 {
                return None;
            }
            let seconds = h * 3600 + m * 60;
            if *sign == b'+' {
                seconds
            } else {
                -seconds
            }
        }
        _ => return None,
    };
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + hour * 3600 + minute * 60 + second - offset)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;
    #[test]
    fn accepts_both_file_formats_and_omits_refresh_token() {
        for value in [
            json!({"access_token":"abc", "account_id":"acct", "id_token":"id", "refresh_token":"NEVER_SEND"}),
            json!({"tokens":{"access_token":"abc", "account_id":"acct", "id_token":"id", "refresh_token":"NEVER_SEND"}}),
        ] {
            let out = serde_json::to_string(&parse(&value, 1).unwrap()).unwrap();
            assert_eq!(
                out,
                r#"{"accessToken":"abc","accountId":"acct","idToken":"id"}"#
            );
            assert!(!out.contains("NEVER_SEND"));
        }
    }
    #[test]
    fn rejects_disabled_boolean_and_cpa_string_values() {
        for value in [
            json!(true),
            json!("1"),
            json!("t"),
            json!("T"),
            json!("TRUE"),
            json!("true"),
            json!("True"),
            json!(" \ttrue\n"),
            json!("\u{00a0}True\u{2003}"),
        ] {
            let input = json!({"disabled": value, "access_token": "token"});
            assert!(matches!(
                parse(&input, 1),
                Err("authentication file is disabled")
            ));
        }
        assert!(matches!(
            parse(&json!({"disabled": true}), 1),
            Err("authentication file is disabled")
        ));
        assert!(matches!(
            parse(
                &json!({"disabled": true, "tokens": {"disabled": false, "access_token": "token"}}),
                1
            ),
            Err("authentication file is disabled")
        ));
    }

    #[test]
    fn accepts_absent_and_false_disabled_values() {
        assert!(parse(&json!({"access_token": "token"}), 1).is_ok());
        for value in [
            json!(false),
            json!("0"),
            json!("f"),
            json!("F"),
            json!("FALSE"),
            json!("false"),
            json!("False"),
            json!(" \tfalse\n"),
        ] {
            let input = json!({"disabled": value, "access_token": "token"});
            assert!(parse(&input, 1).is_ok());
        }
    }

    #[test]
    fn rejects_invalid_disabled_values() {
        for value in [
            json!(null),
            json!(0),
            json!(1),
            json!([]),
            json!({}),
            json!(""),
            json!(" \t"),
            json!("yes"),
            json!("TrUe"),
        ] {
            let input = json!({"disabled": value, "access_token": "token"});
            assert!(matches!(
                parse(&input, 1),
                Err("authentication file has an invalid disabled value")
            ));
        }
    }

    #[test]
    fn resolves_account_id_at_each_location() {
        for (value, expected) in [
            (
                json!({"access_token":"token", "account_id":"root-account"}),
                "root-account",
            ),
            (
                json!({"access_token":"token", "chatgpt_account_id":"root-chatgpt"}),
                "root-chatgpt",
            ),
            (
                json!({"tokens":{"access_token":"token", "account_id":"nested-account"}}),
                "nested-account",
            ),
            (
                json!({"tokens":{"access_token":"token", "chatgpt_account_id":"nested-chatgpt"}}),
                "nested-chatgpt",
            ),
        ] {
            assert_eq!(parse(&value, 1).unwrap().account_id, expected);
        }
    }

    #[test]
    fn prioritizes_nested_account_fields_then_root_fields() {
        let value = json!({
            "access_token": "token",
            "account_id": "root-account",
            "chatgpt_account_id": "root-chatgpt",
            "tokens": {
                "account_id": "nested-account",
                "chatgpt_account_id": "nested-chatgpt"
            }
        });
        assert_eq!(parse(&value, 1).unwrap().account_id, "nested-account");

        let value = json!({
            "access_token": "token",
            "account_id": "root-account",
            "chatgpt_account_id": "root-chatgpt",
            "tokens": {"account_id": "  ", "chatgpt_account_id": "nested-chatgpt"}
        });
        assert_eq!(parse(&value, 1).unwrap().account_id, "nested-chatgpt");

        let value = json!({
            "access_token": "token",
            "account_id": "root-account",
            "chatgpt_account_id": "root-chatgpt",
            "tokens": {"account_id": null, "chatgpt_account_id": " "}
        });
        assert_eq!(parse(&value, 1).unwrap().account_id, "root-account");

        let value = json!({
            "access_token": "token",
            "account_id": " ",
            "chatgpt_account_id": "root-chatgpt",
            "tokens": {}
        });
        assert_eq!(parse(&value, 1).unwrap().account_id, "root-chatgpt");
    }

    #[test]
    fn prioritizes_nested_access_and_falls_back_to_root() {
        let value = json!({
            "access_token": "root-token",
            "access": "root-access",
            "tokens": {"access_token": "nested-token", "access": "nested-access"}
        });
        assert_eq!(parse(&value, 1).unwrap().access_token, "nested-token");

        let value = json!({
            "access_token": "root-token",
            "tokens": {"access_token": " ", "access": "nested-access"}
        });
        assert_eq!(parse(&value, 1).unwrap().access_token, "nested-access");

        let value = json!({
            "access_token": "root-token",
            "access": "root-access",
            "tokens": {"access_token": " ", "access": null}
        });
        assert_eq!(parse(&value, 1).unwrap().access_token, "root-token");

        let value = json!({"access": "root-access", "tokens": {}});
        assert_eq!(parse(&value, 1).unwrap().access_token, "root-access");

        let value = json!({"access_token": "root-token", "tokens": null});
        assert_eq!(parse(&value, 1).unwrap().access_token, "root-token");
    }

    #[test]
    fn checks_expiry_of_selected_access_token() {
        let expired = format!("x.{}.x", URL_SAFE_NO_PAD.encode(br#"{"exp":100}"#));
        let fallback = json!({"access_token": expired, "tokens": {}});
        assert!(matches!(
            parse(&fallback, 100),
            Err("authentication access_token has expired; update the selected auth file")
        ));

        let preferred = json!({
            "access_token": "root-token",
            "tokens": {"access_token": fallback["access_token"]}
        });
        assert!(matches!(
            parse(&preferred, 100),
            Err("authentication access_token has expired; update the selected auth file")
        ));
    }

    #[test]
    fn prioritizes_nested_id_token_and_falls_back_to_root() {
        let value = json!({
            "access_token": "token", "id_token": "root-id", "tokens": {"id_token": "nested-id"}
        });
        assert_eq!(parse(&value, 1).unwrap().id_token, "nested-id");

        for tokens in [
            json!({}),
            json!({"id_token": "  "}),
            json!({"id_token": null}),
        ] {
            let value = json!({"access_token": "token", "id_token": "root-id", "tokens": tokens});
            assert_eq!(parse(&value, 1).unwrap().id_token, "root-id");
        }
        assert!(parse(&json!({"access_token": "token"}), 1)
            .unwrap()
            .id_token
            .is_empty());
    }

    #[test]
    fn rejects_missing_expired_and_invalid_time() {
        assert!(parse(&json!({}), 1).is_err());
        let jwt = format!("x.{}.x", URL_SAFE_NO_PAD.encode(br#"{"exp":100}"#));
        assert!(parse(&json!({"access_token":jwt}), 100).is_err());
        assert!(parse(
            &json!({"access_token":"x","expired":"1970-01-01T01:00:00+01:00"}),
            1
        )
        .is_err());
        assert!(parse(&json!({"access_token":"x","expired":"not-a-date"}), 1).is_err());
    }
    #[test]
    fn rfc3339_offsets_and_calendar() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339("1970-01-01T01:30:00.123+01:30"), Some(0));
        assert_eq!(parse_rfc3339("1969-12-31T23:00:00-01:00"), Some(0));
        assert_eq!(parse_rfc3339("2023-02-29T00:00:00Z"), None);
    }
}
