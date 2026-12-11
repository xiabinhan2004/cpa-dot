#![allow(clippy::missing_safety_doc)]

mod config;
mod credential;
mod embedded;
mod host;
mod management;
mod worker;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use config::Config;
use credential::Credential;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::{c_char, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use worker::{Pending, Worker};

const ABI_VERSION: u32 = 1;
const SCHEMA_VERSION: u32 = 6;

#[repr(C)]
pub struct ClipProxyBuffer {
    pub ptr: *mut c_void,
    pub len: usize,
}

#[repr(C)]
pub struct ClipProxyHostApi {
    pub abi_version: u32,
    pub host_ctx: *mut c_void,
    pub call: Option<host::Call>,
    pub free_buffer: Option<host::Free>,
}

pub type ClipProxyPluginCall =
    unsafe extern "C" fn(*const c_char, *const u8, usize, *mut ClipProxyBuffer) -> i32;
pub type ClipProxyPluginFree = unsafe extern "C" fn(*mut c_void, usize);
pub type ClipProxyPluginShutdown = unsafe extern "C" fn();

#[repr(C)]
pub struct ClipProxyPluginApi {
    pub abi_version: u32,
    pub call: Option<ClipProxyPluginCall>,
    pub free_buffer: Option<ClipProxyPluginFree>,
    pub shutdown: Option<ClipProxyPluginShutdown>,
}

#[derive(Debug, Deserialize, Default)]
struct LifecycleRequest {
    #[serde(default, rename = "schema_version")]
    schema_version: u32,
    #[serde(default, rename = "config_yaml")]
    config_yaml: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct ExecuteRequest {
    #[serde(default, rename = "Model")]
    model: String,
    #[serde(default, rename = "Format")]
    format: String,
    #[serde(default, rename = "SourceFormat")]
    source_format: String,
    #[serde(default, rename = "Stream")]
    stream: bool,
    #[serde(default, rename = "Payload")]
    payload: Option<String>,
    #[serde(default, rename = "OriginalRequest")]
    original_request: Option<String>,
    #[serde(default, rename = "host_callback_id")]
    host_callback_id: String,
    #[serde(default, rename = "stream_id")]
    stream_id: String,
}

#[derive(Debug, Serialize)]
struct Envelope<T> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<EnvelopeError>,
}

#[derive(Debug, Serialize)]
struct EnvelopeError {
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
}

#[derive(Debug, Serialize, Default)]
struct StreamStart {
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<Value>,
}

#[derive(Debug, Serialize)]
struct ExecutorResult {
    #[serde(rename = "Payload")]
    payload: String,
    #[serde(rename = "Headers")]
    headers: Value,
}

struct Runtime {
    config: Config,
    worker: Option<Arc<Worker>>,
    accepting: bool,
}

static STATE: OnceLock<Mutex<Runtime>> = OnceLock::new();

fn runtime() -> &'static Mutex<Runtime> {
    STATE.get_or_init(|| {
        Mutex::new(Runtime {
            config: Config::default(),
            worker: None,
            accepting: false,
        })
    })
}

fn ok<T: Serialize>(value: T) -> Vec<u8> {
    serde_json::to_vec(&Envelope {
        ok: true,
        result: Some(value),
        error: None,
    })
    .unwrap_or_else(|_| {
        b"{\"ok\":false,\"error\":{\"code\":\"encode\",\"message\":\"response encode failed\"}}"
            .to_vec()
    })
}

fn fail(code: &'static str, message: impl Into<String>, status: Option<u16>) -> Vec<u8> {
    serde_json::to_vec(&Envelope::<Value> {
        ok: false,
        result: None,
        error: Some(EnvelopeError {
            code,
            message: message.into(),
            http_status: status,
        }),
    })
    .unwrap_or_else(|_| {
        b"{\"ok\":false,\"error\":{\"code\":\"encode\",\"message\":\"response encode failed\"}}"
            .to_vec()
    })
}

fn blocked(message: &'static str, status: u16) -> Vec<u8> {
    fail("dot_request_failed", message, Some(status))
}

fn model_list() -> Value {
    let models: Vec<Value> = config::MODELS
        .iter()
        .map(|(id, display, context)| {
            json!({
                "ID": format!("{}{}", config::PREFIX, id),
                "Object": "model",
                "OwnedBy": config::PROVIDER,
                "DisplayName": format!("Dot · {}", display),
                "Name": id,
                "SupportedGenerationMethods": ["chat"],
                "ContextLength": context,
                "MaxCompletionTokens": 128000,
                "SupportedInputModalities": ["text", "image"],
                "SupportedOutputModalities": if *id == "gpt-image-2" { vec!["image"] } else { vec!["text"] },
                "UserDefined": false
            })
        })
        .collect();
    Value::Array(models)
}

fn registration() -> Value {
    json!({
        "schema_version": SCHEMA_VERSION,
        "metadata": {
            "Name": "dot",
            "Version": env!("CARGO_PKG_VERSION"),
            "Author": "CPA Dot contributors",
            "GitHubRepository": "https://github.com/xiabinhan2004/cpa-dot",
            "Logo": "",
            "ConfigFields": [
                { "Name": "worker_path", "Type": "string", "Description": "Development builds only: optional absolute path to an external worker. Ignored by bundled releases." },
                { "Name": "node_path", "Type": "string", "Description": "Development builds only: Node.js 22 or newer executable. Ignored by bundled releases." },
                { "Name": "auth_path", "Type": "string", "Description": "Absolute path to the selected Codex/ChatGPT authentication JSON file, read on each request." },
                { "Name": "auth_paths", "Type": "array", "Description": "Optional candidate authentication paths. Use instead of auth_path and set auth_index if there is more than one." },
                { "Name": "auth_index", "Type": "integer", "Description": "Zero-based index of the selected file in auth_paths; required when multiple files are configured." },
                { "Name": "model_access_enabled", "Type": "boolean", "Description": "Publish and serve Dot models (default true); the management page remains available when false." },
                { "Name": "request_timeout_secs", "Type": "integer", "Description": "Timeout for response headers and stream inactivity, in seconds (1-86400; default 300)." }
            ]
        },
        "capabilities": {
            "model_registrar": true,
            "management_api": true,
            "model_router": true,
            "executor": true,
            "executor_model_scope": "static",
            "executor_input_formats": ["openai", "openai-response", "claude"],
            "executor_output_formats": ["openai", "openai-response", "claude"]
        }
    })
}

fn reconfigure(raw: &[u8]) -> Vec<u8> {
    // CPA always sends a lifecycle envelope, but the ABI also allows a bare registration call.
    let request: LifecycleRequest = if raw.iter().all(u8::is_ascii_whitespace) {
        LifecycleRequest {
            schema_version: SCHEMA_VERSION,
            config_yaml: None,
        }
    } else {
        match serde_json::from_slice(raw) {
            Ok(value) => value,
            Err(_) => {
                return fail(
                    "invalid_request",
                    "plugin lifecycle request is not valid JSON",
                    None,
                )
            }
        }
    };
    if request.schema_version < SCHEMA_VERSION {
        return fail(
            "invalid_schema",
            "host schema version is older than 6",
            None,
        );
    }
    let yaml = match request.config_yaml.as_deref() {
        Some(encoded) if !encoded.is_empty() => match STANDARD.decode(encoded) {
            Ok(bytes) => bytes,
            Err(_) => {
                return fail(
                    "invalid_config",
                    "plugin configuration is not valid base64",
                    None,
                )
            }
        },
        _ => Vec::new(),
    };
    let config = match config::parse(&yaml) {
        Ok(config) => config,
        Err(message) => return fail("invalid_config", message, None),
    };
    let mut state = runtime().lock().unwrap_or_else(|e| e.into_inner());
    if state.config != config {
        if let Some(worker) = state.worker.take() {
            worker.shutdown();
        }
        state.config = config;
    }
    state.accepting = true;
    ok(registration())
}

fn stop_worker() {
    let mut state = runtime().lock().unwrap_or_else(|e| e.into_inner());
    state.accepting = false;
    if let Some(worker) = state.worker.take() {
        worker.shutdown();
    }
}

fn begin(plan: &Plan, stream_id: Option<&str>) -> Result<Pending, Vec<u8>> {
    let mut state = runtime().lock().unwrap_or_else(|e| e.into_inner());
    if !state.accepting {
        return Err(fail("dot_unavailable", "Dot plugin is stopping", Some(503)));
    }
    let config = &state.config;
    if !config.model_access_enabled {
        return Err(fail(
            "dot_disabled",
            "Dot model access is disabled",
            Some(503),
        ));
    }
    if config.auth_path.is_empty() {
        return Err(fail(
            "dot_not_configured",
            "Dot plugin is not configured: select a Codex authentication account",
            Some(503),
        ));
    }
    let cred = credential::load(&config.auth_path)
        .map_err(|message| fail("dot_auth_unavailable", message, Some(401)))?;
    if state
        .worker
        .as_ref()
        .is_some_and(|worker| worker.is_stopped())
    {
        if let Some(worker) = state.worker.take() {
            worker.shutdown();
        }
    }
    if state.worker.is_none() {
        let config = &state.config;
        let launch = embedded::prepare(config)
            .map_err(|message| fail("dot_worker_unavailable", message, Some(502)))?;
        let worker = Worker::start(launch)
            .map_err(|message| fail("dot_worker_unavailable", message, Some(502)))?;
        state.worker = Some(worker);
    }
    let timeout = Duration::from_secs(state.config.request_timeout_secs);
    state
        .worker
        .as_ref()
        .expect("worker installed")
        .begin(
            execute_message(plan, &cred),
            plan.callback.clone(),
            stream_id.map(str::to_owned),
            timeout,
        )
        .map_err(|message| fail("dot_worker_unavailable", message, Some(502)))
}

fn protocol_name(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "openai" | "chat-completions" | "chat_completions" | "chat" => Some("chat"),
        "openai-response" | "openai-responses" | "openai_response" | "responses"
        | "responses-api" => Some("responses"),
        "claude" | "anthropic" | "messages" => Some("anthropic"),
        _ => None,
    }
}

fn protocol_for(format: &str, source_format: &str) -> Option<&'static str> {
    match (format.trim().is_empty(), source_format.trim().is_empty()) {
        (false, false) => protocol_name(format),
        (false, true) => protocol_name(format),
        (true, false) => protocol_name(source_format),
        (true, true) => None,
    }
}

struct Plan {
    /// Protocol of the payload handed to the worker. CPA translates the payload into the
    /// executor input format, which is `SourceFormat`, not the response `Format`.
    input: &'static str,
    /// Protocol CPA expects back on the response side (`Format`).
    output: &'static str,
    model: String,
    body: Value,
    callback: String,
    stream: bool,
}

fn plan(request: &ExecuteRequest) -> Result<Plan, Vec<u8>> {
    let requested = request.model.trim();
    let model = match config::strip_prefix(requested) {
        Some(value) => value.to_owned(),
        None => {
            return Err(blocked(
                "Only dot/<model> requests are served by this plugin",
                404,
            ))
        }
    };
    let protocol = protocol_for(&request.format, &request.source_format)
        .ok_or_else(|| blocked("Unsupported protocol for the Dot plugin", 400))?;
    let input = if request.source_format.trim().is_empty() {
        protocol
    } else {
        protocol_name(&request.source_format)
            .ok_or_else(|| blocked("Unsupported input protocol for the Dot plugin", 400))?
    };
    let raw = request
        .payload
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or(request.original_request.as_deref())
        .ok_or_else(|| blocked("Request body is missing", 400))?;
    let bytes = STANDARD
        .decode(raw.as_bytes())
        .map_err(|_| blocked("Request body is not valid base64", 400))?;
    let mut body: Value = serde_json::from_slice(&bytes)
        .map_err(|_| blocked("Request body is not valid JSON", 400))?;
    let object = body
        .as_object_mut()
        .ok_or_else(|| blocked("Request body must be a JSON object", 400))?;
    object.insert("model".into(), Value::String(model.clone()));
    object.insert("stream".into(), Value::Bool(request.stream));
    if request.host_callback_id.trim().is_empty() {
        return Err(blocked("Host callback context is missing", 502));
    }
    Ok(Plan {
        input,
        output: protocol,
        model,
        body,
        callback: request.host_callback_id.clone(),
        stream: request.stream,
    })
}

fn execute_message(plan: &Plan, cred: &Credential) -> Value {
    json!({
        "type": "execute",
        "protocol": plan.input,
        "output": plan.output,
        "stream": plan.stream,
        "model": plan.model,
        "body": plan.body,
        "credential": {"accessToken": cred.access_token, "accountId": cred.account_id, "idToken": cred.id_token},
        "callbackId": plan.callback
    })
}

fn execute_plain(request: ExecuteRequest) -> Vec<u8> {
    let plan = match plan(&request) {
        Ok(plan) => plan,
        Err(response) => return response,
    };
    if plan.stream {
        return blocked("executor.execute requires stream=false", 400);
    }
    let pending = match begin(&plan, None) {
        Ok(pending) => pending,
        Err(response) => return response,
    };
    match collect(&pending) {
        Ok((payload, headers)) => ok(ExecutorResult { payload, headers }),
        Err((message, status)) => fail("dot_request_failed", message, Some(status)),
    }
}

const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
type ResponseError = (String, u16);

fn event_error(message: &str, status: u16) -> ResponseError {
    (message.to_owned(), status)
}

fn recv_event(pending: &Pending) -> Result<Value, ResponseError> {
    pending.recv().map_err(|error| match error {
        worker::ReceiveError::Timeout => event_error("Dot request timed out", 504),
        worker::ReceiveError::Closed => event_error("Worker exited unexpectedly", 502),
    })
}

fn failure_status(event: &Value) -> u16 {
    event
        .get("status")
        .and_then(Value::as_u64)
        .filter(|n| (400..=599).contains(n))
        .unwrap_or(502) as u16
}

fn headers_from_event(event: &Value) -> Result<Value, ResponseError> {
    if event.get("type").and_then(Value::as_str) == Some("failure") {
        return Err(event_error(
            "Dot worker request failed",
            failure_status(event),
        ));
    }
    if event.get("type").and_then(Value::as_str) != Some("headers") {
        return Err(event_error("Worker response must start with headers", 502));
    }
    let status = event
        .get("status")
        .and_then(Value::as_u64)
        .filter(|n| (200..=599).contains(n))
        .ok_or_else(|| event_error("Worker sent an invalid HTTP status", 502))?;
    if status >= 400 {
        return Err(event_error("Dot upstream request failed", status as u16));
    }
    if status >= 300 {
        return Err(event_error(
            "Dot upstream returned an unexpected redirect",
            502,
        ));
    }
    let headers = event
        .get("headers")
        .and_then(Value::as_object)
        .ok_or_else(|| event_error("Worker sent invalid headers", 502))?;
    if headers.values().any(|values| {
        !values
            .as_array()
            .is_some_and(|items| items.iter().all(Value::is_string))
    }) {
        return Err(event_error("Worker sent invalid headers", 502));
    }
    Ok(Value::Object(headers.clone()))
}

fn decode_chunk(event: &Value, remaining: usize) -> Result<Vec<u8>, ResponseError> {
    let encoded = event
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| event_error("Worker sent an invalid chunk", 502))?;
    if encoded.len() > remaining.saturating_add(2) / 3 * 4 {
        return Err(event_error("Dot response exceeds 32 MiB", 502));
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| event_error("Worker sent an invalid chunk", 502))?;
    if bytes.len() > remaining {
        return Err(event_error("Dot response exceeds 32 MiB", 502));
    }
    Ok(bytes)
}

fn collect(pending: &Pending) -> Result<(String, Value), ResponseError> {
    let headers = headers_from_event(&recv_event(pending)?)?;
    let mut body = Vec::new();
    loop {
        let event = recv_event(pending)?;
        match event.get("type").and_then(Value::as_str) {
            Some("chunk") => {
                body.extend(decode_chunk(&event, MAX_RESPONSE_BYTES - body.len())?);
                pending
                    .ack()
                    .map_err(|_| event_error("Worker exited unexpectedly", 502))?;
            }
            Some("end") => return Ok((STANDARD.encode(body), headers)),
            Some("failure") => {
                return Err(event_error(
                    "Dot worker request failed",
                    failure_status(&event),
                ))
            }
            _ => return Err(event_error("Worker sent an unexpected frame", 502)),
        }
    }
}

fn execute_stream(request: ExecuteRequest) -> Vec<u8> {
    let plan = match plan(&request) {
        Ok(plan) => plan,
        Err(response) => return response,
    };
    if !plan.stream || request.stream_id.trim().is_empty() {
        return blocked(
            "executor.execute_stream requires a stream and stream_id",
            400,
        );
    }
    let stream_id = request.stream_id;
    let pending = match begin(&plan, Some(&stream_id)) {
        Ok(pending) => pending,
        Err(response) => return response,
    };
    match recv_event(&pending).and_then(|event| headers_from_event(&event)) {
        Ok(headers) => match pump(pending, stream_id) {
            Ok(()) => ok(StreamStart {
                headers: Some(headers),
            }),
            Err(()) => fail(
                "dot_worker_unavailable",
                "Failed to start stream pump",
                Some(502),
            ),
        },
        Err((message, status)) => fail("dot_request_failed", message, Some(status)),
    }
}

// Forwards worker chunks through host.stream.emit. The emit call blocks until the host accepts
// the chunk, which is the only backpressure signal available, so the worker only produces the
// next chunk after its acknowledgement.
fn pump(pending: Pending, stream_id: String) -> Result<(), ()> {
    std::thread::Builder::new().name("dot-stream-pump".into()).spawn(move || {
        loop {
            let event = match recv_event(&pending) {
                Ok(event) => event,
                Err((message, _)) => { let _ = host::call("host.stream.close", &json!({"stream_id": stream_id, "error": message})); return; }
            };
            match event.get("type").and_then(Value::as_str) {
                Some("chunk") => {
                    let data = match decode_chunk(&event, MAX_RESPONSE_BYTES) {
                        Ok(bytes) => STANDARD.encode(bytes),
                        Err(_) => { let _ = host::call("host.stream.close", &json!({"stream_id": stream_id, "error": "Worker sent an invalid chunk"})); return; }
                    };
                    if host::call("host.stream.emit", &json!({"stream_id": stream_id, "payload": data})).is_err() { return; }
                    if pending.ack().is_err() {
                        let _ = host::call("host.stream.close", &json!({"stream_id": stream_id, "error": "Worker exited unexpectedly"}));
                        return;
                    }
                }
                Some("end") => { let _ = host::call("host.stream.close", &json!({"stream_id": stream_id})); return; }
                Some("failure") => { let _ = host::call("host.stream.close", &json!({"stream_id": stream_id, "error": "Dot worker request failed"})); return; }
                _ => { let _ = host::call("host.stream.close", &json!({"stream_id": stream_id, "error": "Worker sent an unexpected frame"})); return; }
            }
        }
    }).map(|_| ()).map_err(|_| ())
}

fn models_for_access(enabled: bool) -> Value {
    if enabled {
        model_list()
    } else {
        json!([])
    }
}

fn route_for_access(enabled: bool, requested: &str) -> Value {
    if enabled && config::strip_prefix(requested).is_some() {
        json!({"Handled": true, "TargetKind": "self", "Reason": "dot_model"})
    } else {
        json!({"Handled": false})
    }
}

fn model_access_enabled() -> bool {
    runtime()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .config
        .model_access_enabled
}

fn handle(method: &str, request: &[u8]) -> Vec<u8> {
    match method {
        "plugin.register" | "plugin.reconfigure" => reconfigure(request),
        "management.register" => ok(management::registration()),
        "management.handle" => {
            let (config, accepting) = {
                let state = runtime().lock().unwrap_or_else(|e| e.into_inner());
                (state.config.clone(), state.accepting)
            };
            management::handle(request, &config, accepting)
        }
        "plugin.quiesce" => {
            stop_worker();
            ok(json!({}))
        }
        "plugin.shutdown" => {
            stop_worker();
            ok(json!({}))
        }
        "model.register" | "model.static" | "model.for_auth" => ok(json!({
            "Provider": config::PROVIDER,
            "Models": models_for_access(model_access_enabled())
        })),
        "model.route" => {
            let parsed: Value = serde_json::from_slice(request).unwrap_or(Value::Null);
            let requested = parsed
                .get("RequestedModel")
                .and_then(Value::as_str)
                .unwrap_or("");
            ok(route_for_access(model_access_enabled(), requested))
        }
        "executor.identifier" => ok(json!({"identifier": config::PROVIDER})),
        "executor.count_tokens" => fail(
            "unsupported",
            "Dot does not implement token counting",
            Some(501),
        ),
        "executor.execute" => {
            let parsed: ExecuteRequest = match serde_json::from_slice(request) {
                Ok(value) => value,
                Err(_) => {
                    return fail(
                        "invalid_request",
                        "executor.execute is not valid JSON",
                        None,
                    )
                }
            };
            execute_plain(parsed)
        }
        "executor.execute_stream" => {
            let parsed: ExecuteRequest = match serde_json::from_slice(request) {
                Ok(value) => value,
                Err(_) => {
                    return fail(
                        "invalid_request",
                        "executor.execute_stream is not valid JSON",
                        None,
                    )
                }
            };
            execute_stream(parsed)
        }
        other => fail("unknown_method", format!("unknown method: {other}"), None),
    }
}

fn call_plugin(
    method: *const c_char,
    request: *const u8,
    len: usize,
    response: *mut ClipProxyBuffer,
) -> i32 {
    if !response.is_null() {
        unsafe {
            (*response).ptr = ptr::null_mut();
            (*response).len = 0;
        }
    }
    if method.is_null() {
        return write_response(
            response,
            &fail("invalid_method", "method is required", None),
        );
    }
    let name = unsafe { CStr::from_ptr(method) }
        .to_string_lossy()
        .to_owned();
    let input: &[u8] = if request.is_null() || len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(request, len) }
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| handle(&name, input)))
        .unwrap_or_else(|_| fail("plugin_panic", "plugin request failed", None));
    write_response(response, &outcome)
}

fn write_response(response: *mut ClipProxyBuffer, body: &[u8]) -> i32 {
    if response.is_null() {
        return 1;
    }
    let copy = body.to_vec().into_boxed_slice();
    let len = copy.len();
    let raw = Box::into_raw(copy) as *mut u8;
    unsafe {
        (*response).ptr = raw.cast::<c_void>();
        (*response).len = len;
    }
    0
}

unsafe extern "C" fn plugin_call(
    method: *const c_char,
    request: *const u8,
    len: usize,
    response: *mut ClipProxyBuffer,
) -> i32 {
    call_plugin(method, request, len, response)
}

unsafe extern "C" fn plugin_free(pointer: *mut c_void, len: usize) {
    if pointer.is_null() {
        return;
    }
    let slice = ptr::slice_from_raw_parts_mut(pointer.cast::<u8>(), len);
    drop(Box::from_raw(slice));
}

extern "C" fn plugin_shutdown() {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        stop_worker();
        host::clear();
    }));
}

/// Initialises the plugin function table handed to the CLIProxyAPI host.
///
/// # Safety
/// `host` and `plugin` must be the host-allocated structures documented by the CPA plugin ABI.
#[no_mangle]
pub unsafe extern "C" fn cliproxy_plugin_init(
    host: *const ClipProxyHostApi,
    plugin: *mut ClipProxyPluginApi,
) -> i32 {
    if plugin.is_null() || host.is_null() {
        return 1;
    }
    let api = &*host;
    if api.abi_version != ABI_VERSION {
        return 2;
    }
    match (api.call, api.free_buffer) {
        (Some(call), Some(free)) => host::install(host::Host {
            context: api.host_ctx as usize,
            call,
            free,
        }),
        _ => return 3,
    }
    (*plugin).abi_version = ABI_VERSION;
    (*plugin).call = Some(plugin_call);
    (*plugin).free_buffer = Some(plugin_free);
    (*plugin).shutdown = Some(plugin_shutdown);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn execute(model: &str, format: &str, payload: Value) -> Value {
        serde_json::from_slice(&execute_plain(ExecuteRequest {
            model: model.into(),
            format: format.into(),
            source_format: format.into(),
            payload: Some(STANDARD.encode(serde_json::to_vec(&payload).unwrap())),
            host_callback_id: "fixture".into(),
            ..ExecuteRequest::default()
        }))
        .unwrap()
    }

    #[test]
    fn registration_declares_the_dot_models_and_formats() {
        let value = registration();
        let caps = &value["capabilities"];
        assert_eq!(caps["executor_model_scope"], "static");
        assert_eq!(
            caps["executor_input_formats"],
            json!(["openai", "openai-response", "claude"])
        );
        assert_eq!(caps["model_registrar"], true);
        assert_eq!(caps["management_api"], true);
        assert!(value["metadata"]["ConfigFields"]
            .as_array()
            .unwrap()
            .iter()
            .any(|field| field["Name"] == "auth_index" && field["Type"] == "integer"));
        let models = model_list();
        let image = models
            .as_array()
            .unwrap()
            .iter()
            .find(|model| model["ID"] == "dot/gpt-image-2")
            .unwrap();
        assert_eq!(image["SupportedOutputModalities"], json!(["image"]));
    }

    #[test]
    fn disabled_access_exposes_no_models_and_declines_routes() {
        assert_eq!(models_for_access(false), json!([]));
        assert_eq!(
            models_for_access(true).as_array().unwrap().len(),
            config::MODELS.len()
        );
        assert_eq!(route_for_access(false, "dot/gpt-6.2-sol")["Handled"], false);
        assert_eq!(route_for_access(true, "dot/gpt-6.2-sol")["Handled"], true);
        assert_eq!(route_for_access(true, "gpt-6.2-sol")["Handled"], false);
    }

    #[test]
    fn rejects_models_outside_the_dot_prefix_before_starting_anything() {
        let value = execute("gpt-6.2-sol", "openai", json!({"messages": []}));
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["http_status"], 404);
    }

    #[test]
    fn protocol_mapping_accepts_host_format_names() {
        assert_eq!(protocol_for("openai-response", ""), Some("responses"));
        assert_eq!(protocol_for("claude", ""), Some("anthropic"));
        assert_eq!(protocol_for("", "openai"), Some("chat"));
        assert_eq!(protocol_for("gemini", ""), None);
        // CPA translates the payload into SourceFormat and expects Format back, so the
        // two sides select different protocols without rejecting the request.
        assert_eq!(protocol_for("claude", "openai"), Some("anthropic"));
        assert_eq!(protocol_name("openai"), Some("chat"));
        assert_eq!(protocol_name("claude"), Some("anthropic"));
    }

    #[test]
    fn validates_status_and_header_protocol() {
        for status in [401, 429, 503] {
            let error = headers_from_event(&json!({"type":"headers","status":status,"headers":{}}))
                .unwrap_err();
            assert_eq!(error.1, status);
        }
        assert!(headers_from_event(
            &json!({"type":"headers","status":200,"headers":{"content-type":["application/json"]}})
        )
        .is_ok());
        assert!(headers_from_event(&json!({"type":"chunk","data":""})).is_err());
        assert!(
            headers_from_event(&json!({"type":"headers","status":200,"headers":{"x":"y"}}))
                .is_err()
        );
        assert_eq!(failure_status(&json!({"status":99999})), 502);
    }

    #[test]
    fn chunk_limit_is_enforced_before_accumulation() {
        let event = json!({"type":"chunk","data":STANDARD.encode("abcd")});
        assert!(decode_chunk(&event, 3).is_err());
        assert_eq!(decode_chunk(&event, 4).unwrap(), b"abcd");
        assert!(decode_chunk(&json!({"data":"bad!"}), 100).is_err());
    }

    #[test]
    fn lifecycle_register_and_reconfigure_parse_the_same_host_mapping() {
        let path = std::env::current_exe()
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/");
        let other = std::path::Path::new(&path)
            .with_file_name("other-auth.json")
            .display()
            .to_string()
            .replace('\\', "/");
        let yaml = format!("enabled: true\npriority: 1\nworker_path: '{path}'\nauth_paths: ['{path}', '{other}']\nrequest_timeout_secs: 23\n");
        let request = |config: &str| {
            serde_json::to_vec(&json!({"schema_version":6,"config_yaml":STANDARD.encode(config)}))
                .unwrap()
        };
        for (method, index, expected) in [
            ("plugin.register", 0, &path),
            ("plugin.reconfigure", 1, &other),
        ] {
            let raw = request(&format!("{yaml}auth_index: {index}\n"));
            let response: Value = serde_json::from_slice(&handle(method, &raw)).unwrap();
            assert_eq!(response["ok"], true);
            let state = runtime().lock().unwrap_or_else(|e| e.into_inner());
            assert_eq!(state.config.request_timeout_secs, 23);
            assert_eq!(&state.config.auth_path, expected);
        }
        let disabled = format!("{yaml}auth_index: 1\nmodel_access_enabled: false\n");
        let response: Value =
            serde_json::from_slice(&handle("plugin.reconfigure", &request(&disabled))).unwrap();
        assert_eq!(response["ok"], true);
        for method in ["model.register", "model.static", "model.for_auth"] {
            let response: Value = serde_json::from_slice(&handle(method, b"{}")).unwrap();
            assert_eq!(response["result"]["Models"], json!([]));
        }
        let routed: Value = serde_json::from_slice(&handle(
            "model.route",
            br#"{"RequestedModel":"dot/gpt-6.2-sol"}"#,
        ))
        .unwrap();
        assert_eq!(routed["result"]["Handled"], false);
        let blocked = execute("dot/gpt-6.2-sol", "openai", json!({"messages": []}));
        assert_eq!(blocked["error"]["code"], "dot_disabled");
        let stream = ExecuteRequest {
            model: "dot/gpt-6.2-sol".into(),
            format: "openai".into(),
            stream: true,
            payload: Some(STANDARD.encode(br#"{"messages":[]}"#)),
            host_callback_id: "fixture".into(),
            stream_id: "stream".into(),
            ..ExecuteRequest::default()
        };
        let blocked: Value = serde_json::from_slice(&execute_stream(stream)).unwrap();
        assert_eq!(blocked["error"]["code"], "dot_disabled");
        let response: Value = serde_json::from_slice(&handle(
            "plugin.reconfigure",
            &request(&format!("{yaml}auth_index: 1\n")),
        ))
        .unwrap();
        assert_eq!(response["ok"], true);
        let response: Value = serde_json::from_slice(&handle("model.register", b"{}")).unwrap();
        assert_eq!(
            response["result"]["Models"].as_array().unwrap().len(),
            config::MODELS.len()
        );
        let response: Value =
            serde_json::from_slice(&handle("plugin.reconfigure", &request(&yaml))).unwrap();
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "invalid_config");
        assert_eq!(
            runtime()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .config
                .auth_path,
            other
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&handle("plugin.register", br#"{"schema_version":5}"#))
                .unwrap()["ok"],
            false
        );
        stop_worker();
    }

    #[test]
    fn unsupported_token_count_returns_501() {
        let response: Value =
            serde_json::from_slice(&handle("executor.count_tokens", b"{}")).unwrap();
        assert_eq!(response["error"]["http_status"], 501);
    }
}
