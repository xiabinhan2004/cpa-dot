use crate::ClipProxyBuffer;
use serde_json::{json, Value};
use std::ffi::{c_char, c_void, CString};
use std::ptr;
use std::sync::{OnceLock, RwLock};

pub type Call =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const u8, usize, *mut ClipProxyBuffer) -> i32;
pub type Free = unsafe extern "C" fn(*mut c_void, usize);

#[derive(Clone, Copy)]
pub struct Host {
    pub context: usize,
    pub call: Call,
    pub free: Free,
}

static HOST: OnceLock<RwLock<Option<Host>>> = OnceLock::new();
fn slot() -> &'static RwLock<Option<Host>> {
    HOST.get_or_init(|| RwLock::new(None))
}
pub fn install(host: Host) {
    *slot().write().unwrap_or_else(|e| e.into_inner()) = Some(host);
}
pub fn clear() {
    *slot().write().unwrap_or_else(|e| e.into_inner()) = None;
}

pub fn call(method: &str, request: &Value) -> Result<Value, &'static str> {
    let host = slot()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .ok_or("host callback is unavailable")?;
    let name = CString::new(method).map_err(|_| "invalid host callback method")?;
    let input = serde_json::to_vec(request).map_err(|_| "invalid host callback request")?;
    let mut output = ClipProxyBuffer {
        ptr: ptr::null_mut(),
        len: 0,
    };
    let rc = unsafe {
        (host.call)(
            host.context as *mut c_void,
            name.as_ptr(),
            input.as_ptr(),
            input.len(),
            &mut output,
        )
    };
    let result = if output.ptr.is_null() || output.len == 0 || output.len > 48 * 1024 * 1024 {
        Err("host callback returned an invalid response")
    } else {
        let bytes = unsafe { std::slice::from_raw_parts(output.ptr.cast::<u8>(), output.len) };
        match serde_json::from_slice::<Value>(bytes) {
            Ok(value) if rc == 0 && value.get("ok").and_then(Value::as_bool) == Some(true) => {
                Ok(value.get("result").cloned().unwrap_or_else(|| json!({})))
            }
            _ => Err("host callback failed"),
        }
    };
    if !output.ptr.is_null() {
        unsafe { (host.free)(output.ptr, output.len) };
    }
    result
}
