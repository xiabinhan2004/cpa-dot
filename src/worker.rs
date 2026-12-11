use crate::{embedded::Launch, host};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const MAX_LINE: usize = 48 * 1024 * 1024;
const MAX_HOST_TASKS: usize = 128;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

type Events = mpsc::SyncSender<Value>;
struct RequestState {
    tx: Option<Events>,
    callback: String,
    operations: HashSet<String>,
    streams: HashSet<String>,
    output_stream: Option<String>,
}
struct Tasks {
    count: usize,
    callbacks: usize,
    closing: bool,
}

impl Tasks {
    fn acquire(&mut self, callback: bool, stopped: bool) -> bool {
        if self.closing || stopped || (callback && self.callbacks >= MAX_HOST_TASKS) {
            return false;
        }
        self.count += 1;
        if callback {
            self.callbacks += 1;
        }
        true
    }

    fn release(&mut self, callback: bool) {
        self.count = self.count.saturating_sub(1);
        if callback {
            self.callbacks = self.callbacks.saturating_sub(1);
        }
    }
}

fn close_senders(requests: &mut HashMap<String, RequestState>) {
    for state in requests.values_mut() {
        state.tx.take();
    }
}

fn resource_cleanup(operation: bool, resource: &str, callback: &Value) -> (&'static str, Value) {
    if operation {
        (
            "host.http.cancel",
            json!({"operation_id": resource, "host_callback_id": callback}),
        )
    } else {
        (
            "host.http.stream_close",
            json!({"stream_id": resource, "host_callback_id": callback}),
        )
    }
}

pub struct Worker {
    _launch: Launch,
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    requests: Mutex<HashMap<String, RequestState>>,
    reader: Mutex<Option<JoinHandle<()>>>,
    stopped: AtomicBool,
    tasks: Mutex<Tasks>,
    task_done: Condvar,
}

pub struct Lease {
    worker: Arc<Worker>,
    callback: bool,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut tasks = self.worker.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.release(self.callback);
        self.worker.task_done.notify_all();
    }
}

impl Worker {
    pub fn start(launch: Launch) -> Result<Arc<Self>, &'static str> {
        let mut child = Command::new(&launch.node)
            .arg(&launch.worker)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| {
                "failed to start Dot worker; verify the temporary directory is executable"
            })?;
        let (stdin, stdout) = match (child.stdin.take(), child.stdout.take()) {
            (Some(stdin), Some(stdout)) => (stdin, stdout),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("worker pipes are unavailable");
            }
        };
        let worker = Arc::new(Self {
            _launch: launch,
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            requests: Mutex::new(HashMap::new()),
            reader: Mutex::new(None),
            stopped: AtomicBool::new(false),
            tasks: Mutex::new(Tasks {
                count: 0,
                callbacks: 0,
                closing: false,
            }),
            task_done: Condvar::new(),
        });
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let cloned = worker.clone();
        let thread = match thread::Builder::new()
            .name("dot-worker-stdout".into())
            .spawn(move || read_loop(cloned, stdout, ready_tx))
        {
            Ok(thread) => thread,
            Err(_) => {
                worker.shutdown();
                return Err("failed to start worker reader");
            }
        };
        *worker.reader.lock().unwrap_or_else(|e| e.into_inner()) = Some(thread);
        match ready_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(true) => Ok(worker),
            _ => {
                worker.shutdown();
                Err("Node worker did not send a valid ready message")
            }
        }
    }
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    pub fn lease(self: &Arc<Self>) -> Result<Lease, &'static str> {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if !tasks.acquire(false, self.is_stopped()) {
            return Err("worker is shutting down");
        }
        Ok(Lease {
            worker: self.clone(),
            callback: false,
        })
    }
    pub fn begin(
        self: &Arc<Self>,
        mut request: Value,
        callback: String,
        output_stream: Option<String>,
        timeout: Duration,
    ) -> Result<Pending, &'static str> {
        let lease = self.lease()?;
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = mpsc::sync_channel(4);
        let obj = request.as_object_mut().ok_or("invalid worker request")?;
        obj.insert("id".into(), json!(id));
        {
            let mut requests = self.requests.lock().unwrap_or_else(|e| e.into_inner());
            if self.is_stopped() {
                return Err("worker is unavailable");
            }
            requests.insert(
                id.clone(),
                RequestState {
                    tx: Some(tx),
                    callback,
                    operations: HashSet::new(),
                    streams: HashSet::new(),
                    output_stream,
                },
            );
        }
        let pending = Pending {
            worker: self.clone(),
            id,
            rx,
            timeout,
            _lease: lease,
        };
        if pending.worker.send(&request).is_err() {
            return Err("failed to write worker request");
        }
        Ok(pending)
    }
    pub fn send(&self, value: &Value) -> Result<(), &'static str> {
        if self.is_stopped() {
            return Err("worker is unavailable");
        }
        let mut bytes = serde_json::to_vec(value).map_err(|_| "invalid worker message")?;
        if bytes.len() > MAX_LINE {
            return Err("worker message exceeds the size limit");
        }
        bytes.push(b'\n');
        let result = self
            .stdin
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .write_all(&bytes);
        if result.is_err() {
            self.fail();
            return Err("worker pipe is closed");
        }
        Ok(())
    }
    fn fail(&self) {
        self.stopped.store(true, Ordering::Release);
        close_senders(&mut self.requests.lock().unwrap_or_else(|e| e.into_inner()));
    }
    fn spawn_host(self: &Arc<Self>, message: Value) {
        let id = message
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let call = message
            .get("call")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let mut request = match message.get("request").and_then(Value::as_object) {
            Some(v) => v.clone(),
            None => return,
        };
        if call.is_empty()
            || id.is_empty()
            || !matches!(
                method.as_str(),
                "host.http.do"
                    | "host.http.do_stream"
                    | "host.http.stream_read"
                    | "host.http.stream_close"
                    | "host.http.operation_open"
                    | "host.http.cancel"
            )
        {
            return;
        }
        {
            let requests = self.requests.lock().unwrap_or_else(|e| e.into_inner());
            let Some(state) = requests.get(&id) else {
                return;
            };
            request.insert("host_callback_id".into(), json!(state.callback));
            let op = request
                .get("operation_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let stream = request
                .get("stream_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if matches!(
                method.as_str(),
                "host.http.do" | "host.http.do_stream" | "host.http.cancel"
            ) && !state.operations.contains(op)
            {
                drop(requests);
                let _ = self.send(&json!({"type":"host_result","id":id,"call":call,"ok":false,"error":"invalid host operation"}));
                return;
            }
            if matches!(
                method.as_str(),
                "host.http.stream_read" | "host.http.stream_close"
            ) && !state.streams.contains(stream)
            {
                drop(requests);
                let _ = self.send(&json!({"type":"host_result","id":id,"call":call,"ok":false,"error":"invalid host stream"}));
                return;
            }
        }
        let lease = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if !tasks.acquire(true, self.is_stopped()) {
                drop(tasks);
                let _ = self.send(&json!({"type":"host_result","id":id,"call":call,"ok":false,"error":"host callback capacity exceeded"}));
                return;
            }
            Lease {
                worker: self.clone(),
                callback: true,
            }
        };
        let worker = self.clone();
        let error_id = id.clone();
        let error_call = call.clone();
        let started = thread::Builder::new().name("dot-host-callback".into()).spawn(move || {
            let _lease = lease;
            let result = host::call(&method, &Value::Object(request.clone()));
            if let Ok(ref value) = result {
                let resource = match method.as_str() {
                    "host.http.operation_open" => value.get("operation_id").and_then(Value::as_str).map(|v| (true,v.to_owned())),
                    "host.http.do_stream" => value.get("stream_id").and_then(Value::as_str).map(|v| (false,v.to_owned())),
                    _ => None,
                };
                if let Some((operation, resource)) = resource {
                    let mut requests = worker.requests.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(state) = requests.get_mut(&id).filter(|_| !worker.is_stopped()) {
                        if operation { state.operations.insert(resource); } else { state.streams.insert(resource); }
                    } else {
                        drop(requests);
                        let callback = request.get("host_callback_id").cloned().unwrap_or(Value::Null);
                        let (name, cleanup) = resource_cleanup(operation, &resource, &callback);
                        let _ = host::call(name, &cleanup);
                    }
                }
            }
            let reply = match result { Ok(value) => json!({"type":"host_result","id":id,"call":call,"ok":true,"result":value}), Err(_) => json!({"type":"host_result","id":id,"call":call,"ok":false,"error":"host callback failed"}) };
            let _ = worker.send(&reply);
        });
        if started.is_err() {
            let _ = self.send(&json!({"type":"host_result","id":error_id,"call":error_call,"ok":false,"error":"host callback unavailable"}));
        }
    }
    fn cancel_resources(&self, state: &RequestState, close_output: bool) {
        if let Some(stream_id) = state.output_stream.as_ref().filter(|_| close_output) {
            let _ = host::call(
                "host.stream.close",
                &json!({"stream_id":stream_id,"error":"Dot worker stopped"}),
            );
        }
        for op in &state.operations {
            let _ = host::call(
                "host.http.cancel",
                &json!({"operation_id":op,"host_callback_id":state.callback}),
            );
        }
        for stream in &state.streams {
            let _ = host::call(
                "host.http.stream_close",
                &json!({"stream_id":stream,"host_callback_id":state.callback}),
            );
        }
    }
    fn finish(&self, id: &str) {
        let state = self
            .requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let _ = self.send(&json!({"type":"cancel","id":id}));
        if let Some(state) = state {
            self.cancel_resources(&state, false);
        }
    }
    pub fn shutdown(&self) {
        {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks.closing = true;
        }
        self.fail();
        {
            let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(reader) = self.reader.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = reader.join();
        }
        let states: Vec<_> = self
            .requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, v)| v)
            .collect();
        for state in &states {
            self.cancel_resources(state, true);
        }
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        while tasks.count != 0 {
            tasks = self
                .task_done
                .wait(tasks)
                .unwrap_or_else(|e| e.into_inner());
        }
    }
}

pub enum ReceiveError {
    Timeout,
    Closed,
}
pub struct Pending {
    worker: Arc<Worker>,
    id: String,
    rx: mpsc::Receiver<Value>,
    timeout: Duration,
    _lease: Lease,
}
impl Pending {
    pub fn recv(&self) -> Result<Value, ReceiveError> {
        self.rx
            .recv_timeout(self.timeout)
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => ReceiveError::Timeout,
                mpsc::RecvTimeoutError::Disconnected => ReceiveError::Closed,
            })
    }
    pub fn ack(&self) -> Result<(), &'static str> {
        self.worker.send(&json!({"type":"ack","id":self.id}))
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.worker.finish(&self.id);
    }
}

fn bounded_line<R: BufRead>(reader: &mut R) -> std::io::Result<Option<Vec<u8>>> {
    let mut result = Vec::new();
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return if result.is_empty() {
                Ok(None)
            } else {
                Err(std::io::ErrorKind::UnexpectedEof.into())
            };
        }
        let end = buf.iter().position(|v| *v == b'\n');
        let n = end.map_or(buf.len(), |v| v + 1);
        if result.len() + n > MAX_LINE {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        result.extend_from_slice(&buf[..n]);
        reader.consume(n);
        if end.is_some() {
            return Ok(Some(result));
        }
    }
}
fn read_loop<R: std::io::Read>(worker: Arc<Worker>, input: R, ready: mpsc::SyncSender<bool>) {
    let mut reader = BufReader::new(input);
    let first = bounded_line(&mut reader)
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_slice::<Value>(&v).ok());
    let valid = first.as_ref().is_some_and(|v| {
        v.get("type").and_then(Value::as_str) == Some("ready")
            && v.get("version").and_then(Value::as_u64) == Some(1)
    });
    let _ = ready.send(valid);
    if valid {
        while let Ok(Some(line)) = bounded_line(&mut reader) {
            let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                break;
            };
            let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "host" {
                worker.spawn_host(value);
                continue;
            }
            if !matches!(kind, "headers" | "chunk" | "end" | "failure") {
                break;
            }
            let Some(id) = value.get("id").and_then(Value::as_str) else {
                break;
            };
            let requests = worker.requests.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(state) = requests.get(id) {
                if state
                    .tx
                    .as_ref()
                    .is_none_or(|tx| tx.try_send(value.clone()).is_err())
                {
                    drop(requests);
                    break;
                }
            }
        }
    }
    worker.fail();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    #[test]
    fn framed_lines_require_newline_and_limit() {
        let mut input = BufReader::new(Cursor::new(b"a\nb\n"));
        assert_eq!(bounded_line(&mut input).unwrap(), Some(b"a\n".to_vec()));
        assert_eq!(bounded_line(&mut input).unwrap(), Some(b"b\n".to_vec()));
        assert!(bounded_line(&mut input).unwrap().is_none());
        let mut bad = BufReader::new(Cursor::new(b"partial"));
        assert!(bounded_line(&mut bad).is_err());
    }
    #[test]
    fn failure_disconnects_even_when_queue_is_full() {
        let (tx, rx) = mpsc::sync_channel(1);
        tx.send(json!({"type":"chunk"})).unwrap();
        let mut requests = HashMap::new();
        requests.insert(
            "a".into(),
            RequestState {
                tx: Some(tx),
                callback: "fixture".into(),
                operations: HashSet::new(),
                streams: HashSet::new(),
                output_stream: None,
            },
        );
        close_senders(&mut requests);
        assert!(rx.recv().is_ok());
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }
    #[test]
    fn callback_quota_is_separate_from_request_leases() {
        let mut tasks = Tasks {
            count: 0,
            callbacks: 0,
            closing: false,
        };
        for _ in 0..MAX_HOST_TASKS * 2 {
            assert!(tasks.acquire(false, false));
            tasks.release(false);
        }
        for _ in 0..MAX_HOST_TASKS {
            assert!(tasks.acquire(true, false));
        }
        assert!(!tasks.acquire(true, false));
        assert!(!tasks.acquire(false, true));
        for _ in 0..MAX_HOST_TASKS {
            tasks.release(true);
        }
        assert_eq!(tasks.count, 0);
        assert_eq!(tasks.callbacks, 0);
        assert!(tasks.acquire(true, false));
    }
    #[test]
    fn late_resources_use_cpa_field_names() {
        let callback = json!("ctx");
        assert_eq!(
            resource_cleanup(true, "op", &callback),
            (
                "host.http.cancel",
                json!({"operation_id":"op","host_callback_id":"ctx"})
            )
        );
        assert_eq!(
            resource_cleanup(false, "stream", &callback),
            (
                "host.http.stream_close",
                json!({"stream_id":"stream","host_callback_id":"ctx"})
            )
        );
    }

    struct TestWorker(Arc<Worker>);

    impl TestWorker {
        fn start() -> Self {
            let script = concat!(
                "--eval=",
                "const readline = require('node:readline');",
                "const send = value => process.stdout.write(JSON.stringify(value) + '\\n');",
                "send({type:'ready',version:1});",
                "readline.createInterface({input:process.stdin}).on('line', line => {",
                "const m = JSON.parse(line);",
                "if (m.type === 'execute') {",
                "send({type:'headers',id:m.id,status:200});",
                "send({type:'chunk',id:m.id,data:'b2s='});",
                "} else if (m.type === 'ack') send({type:'end',id:m.id});",
                "});",
                "setTimeout(() => process.exit(1), 25000);",
            );
            let config = crate::config::Config {
                worker_path: script.into(),
                ..crate::config::Config::default()
            };
            let launch =
                crate::embedded::prepare_external(&config).expect("prepare fixture worker");
            Self(Worker::start(launch).expect("start fixture worker"))
        }
    }

    impl Drop for TestWorker {
        fn drop(&mut self) {
            let mut child = self.0.child.lock().unwrap_or_else(|e| e.into_inner());
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn run_bounded(test: impl FnOnce() + Send + 'static) {
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(test));
            let _ = tx.send(result);
        });
        match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(())) => (),
            Ok(Err(error)) => std::panic::resume_unwind(error),
            Err(error) => panic!("worker test did not finish: {error}"),
        }
    }

    #[test]
    fn shutdown_waits_for_a_live_worker_lease() {
        run_bounded(|| {
            let fixture = TestWorker::start();
            let lease = fixture.0.lease().expect("acquire worker lease");
            let worker = fixture.0.clone();
            let (tx, rx) = mpsc::sync_channel(1);
            let shutdown = thread::spawn(move || {
                worker.shutdown();
                let _ = tx.send(());
            });
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while !fixture.0.is_stopped() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "shutdown did not start"
                );
                thread::sleep(Duration::from_millis(5));
            }
            assert!(fixture.0.lease().is_err());
            assert_eq!(
                rx.recv_timeout(Duration::from_millis(100)),
                Err(mpsc::RecvTimeoutError::Timeout),
                "shutdown returned while a lease was live"
            );
            drop(lease);
            rx.recv_timeout(Duration::from_secs(3))
                .expect("shutdown did not finish after the lease was released");
            shutdown.join().expect("shutdown thread panicked");
        });
    }

    #[test]
    fn completed_worker_requests_release_leases_before_shutdown() {
        run_bounded(|| {
            let fixture = TestWorker::start();
            let mut previous_id = None;
            for _ in 0..2 {
                let pending = fixture
                    .0
                    .begin(
                        json!({"type":"execute"}),
                        "fixture".into(),
                        None,
                        Duration::from_secs(3),
                    )
                    .expect("begin request");
                let headers = pending.recv().ok().expect("receive headers");
                assert_eq!(headers["type"], "headers");
                assert_eq!(headers["status"], 200);
                let chunk = pending.recv().ok().expect("receive chunk");
                assert_eq!(chunk["type"], "chunk");
                assert_eq!(chunk["data"], "b2s=");
                assert_eq!(chunk["id"], headers["id"]);
                pending.ack().expect("acknowledge chunk");
                let end = pending.recv().ok().expect("receive end");
                assert_eq!(end["type"], "end");
                assert_eq!(end["id"], headers["id"]);
                assert_ne!(previous_id.as_ref(), Some(&headers["id"]));
                previous_id = Some(headers["id"].clone());
                drop(pending);
            }
            let worker = fixture.0.clone();
            let (tx, rx) = mpsc::sync_channel(1);
            let shutdown = thread::spawn(move || {
                worker.shutdown();
                let _ = tx.send(());
            });
            rx.recv_timeout(Duration::from_secs(3))
                .expect("shutdown did not finish after completed requests");
            shutdown.join().expect("shutdown thread panicked");
        });
    }
}
