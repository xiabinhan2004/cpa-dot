use crate::config::Config;
use flate2::read::GzDecoder;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

static NODE: &[u8] = include_bytes!(env!("DOT_EMBEDDED_NODE_FILE"));
const MAX_NODE_SIZE: u64 = 160 * 1024 * 1024;
const FILES: &[(&str, &[u8])] = &[
    ("index.mjs", include_bytes!("../worker/index.mjs")),
    ("host-fetch.mjs", include_bytes!("../worker/host-fetch.mjs")),
    ("adapt.mjs", include_bytes!("../worker/adapt.mjs")),
    ("dot-client.mjs", include_bytes!("../worker/dot-client.mjs")),
    ("request.mjs", include_bytes!("../worker/request.mjs")),
    ("response.mjs", include_bytes!("../worker/response.mjs")),
    ("session.mjs", include_bytes!("../worker/session.mjs")),
    ("image.mjs", include_bytes!("../worker/image.mjs")),
];

struct Directory(PathBuf);
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub struct Launch {
    pub node: PathBuf,
    pub worker: PathBuf,
    _directory: Option<Directory>,
}

fn new_directory() -> io::Result<Directory> {
    let base = std::env::temp_dir();
    for _ in 0..8 {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let suffix: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let path = base.join(format!("cpa-dot-{suffix}"));
        let result = {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new().mode(0o700).create(&path)
            }
            #[cfg(not(unix))]
            {
                fs::create_dir(&path)
            }
        };
        match result {
            Ok(()) => return Ok(Directory(path)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "unable to create private runtime directory",
    ))
}

fn create_file(path: &Path, executable: bool) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if executable { 0o700 } else { 0o600 });
    }
    #[cfg(not(unix))]
    let _ = executable;
    options.open(path)
}

pub fn bundled_node_available() -> bool {
    !NODE.is_empty()
}

pub fn prepare(config: &Config) -> Result<Launch, String> {
    prepare_runtime(config, NODE)
}

fn prepare_runtime(config: &Config, bundled_node: &[u8]) -> Result<Launch, String> {
    if !bundled_node.is_empty() {
        return prepare_with_node("node", bundled_node)
            .map_err(|error| format!("Unable to prepare bundled Dot runtime: {error}"));
    }
    if !config.worker_path.is_empty() {
        return Ok(Launch {
            node: PathBuf::from(&config.node_path),
            worker: PathBuf::from(&config.worker_path),
            _directory: None,
        });
    }
    prepare_with_node(&config.node_path, bundled_node)
        .map_err(|error| format!("Unable to prepare bundled Dot runtime: {error}"))
}

#[cfg(test)]
pub(crate) fn prepare_external(config: &Config) -> Result<Launch, String> {
    prepare_runtime(config, &[])
}

#[cfg(test)]
fn prepare_embedded(node_override: &str) -> io::Result<Launch> {
    prepare_with_node(node_override, NODE)
}

fn prepare_with_node(node_override: &str, bundled_node: &[u8]) -> io::Result<Launch> {
    let dir = new_directory()?;
    for (name, contents) in FILES {
        create_file(&dir.0.join(name), false)?.write_all(contents)?;
    }
    let node = if node_override != "node" {
        PathBuf::from(if node_override.is_empty() {
            "node"
        } else {
            node_override
        })
    } else if bundled_node.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "Node is not bundled in this build; use an official release or configure node_path",
        ));
    } else {
        let node = dir.0.join(if cfg!(windows) { "node.exe" } else { "node" });
        let bytes = {
            let mut output = create_file(&node, true)?;
            let mut decoder = GzDecoder::new(bundled_node).take(MAX_NODE_SIZE + 1);
            let bytes = io::copy(&mut decoder, &mut output)?;
            output.flush()?;
            bytes
        };
        if bytes == 0 || bytes > MAX_NODE_SIZE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "bundled Node size is invalid",
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&node, fs::Permissions::from_mode(0o700))?;
        }
        node
    };
    Ok(Launch {
        node,
        worker: dir.0.join("index.mjs"),
        _directory: Some(dir),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::Worker;

    #[test]
    fn embedded_modules_start_and_are_removed_after_shutdown() {
        let launch = prepare_embedded("").unwrap();
        let directory = launch.worker.parent().unwrap().to_path_buf();
        assert!(launch.worker.is_file());
        let worker = Worker::start(launch).unwrap();
        worker.shutdown();
        drop(worker);
        assert!(!directory.exists());
    }

    #[test]
    fn bundled_node_extracts_starts_and_is_removed() {
        use flate2::{write::GzEncoder, Compression};
        let executable = std::env::var_os("DOT_TEST_NODE_EXECUTABLE")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::split_paths(&std::env::var_os("PATH")?)
                    .map(|path| path.join(if cfg!(windows) { "node.exe" } else { "node" }))
                    .find(|path| path.is_file())
            })
            .expect("Node executable for test");
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        io::copy(&mut fs::File::open(executable).unwrap(), &mut gzip).unwrap();
        let bytes = gzip.finish().unwrap();
        let launch = prepare_with_node("node", &bytes).unwrap();
        let directory = launch.worker.parent().unwrap().to_path_buf();
        assert_eq!(launch.node.parent(), Some(directory.as_path()));
        let worker = Worker::start(launch).unwrap();
        worker.shutdown();
        drop(worker);
        assert!(!directory.exists());
    }

    #[test]
    fn actual_release_bundle_ignores_legacy_paths_and_starts() {
        if NODE.is_empty() {
            assert!(
                std::env::var_os("DOT_REQUIRE_BUNDLED_NODE").is_none(),
                "release build must embed Node"
            );
            return;
        }
        let config = Config {
            worker_path: "missing-legacy-worker.mjs".into(),
            node_path: "missing-legacy-node".into(),
            ..Config::default()
        };
        let launch = prepare(&config).unwrap();
        let directory = launch.worker.parent().unwrap().to_path_buf();
        assert_eq!(launch.node.parent(), Some(directory.as_path()));
        let worker = Worker::start(launch).unwrap();
        worker.shutdown();
        drop(worker);
        assert!(!directory.exists());
    }

    #[test]
    fn missing_or_corrupt_bundle_fails_without_external_fallback() {
        let config = Config {
            worker_path: "external-worker.mjs".into(),
            node_path: "external-node".into(),
            ..Config::default()
        };
        assert!(prepare_with_node("node", &[]).is_err());
        assert!(prepare_runtime(&config, b"not gzip").is_err());
    }

    #[test]
    fn development_build_preserves_explicit_worker_paths() {
        let config = Config {
            worker_path: "/explicit/worker.mjs".into(),
            node_path: "custom-node".into(),
            ..Config::default()
        };
        let launch = prepare_external(&config).unwrap();
        assert_eq!(launch.worker, PathBuf::from("/explicit/worker.mjs"));
        assert_eq!(launch.node, PathBuf::from("custom-node"));
        assert!(launch._directory.is_none());
    }
}
