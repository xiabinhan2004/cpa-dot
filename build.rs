use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=DOT_EMBEDDED_NODE_GZ");
    let node = match env::var_os("DOT_EMBEDDED_NODE_GZ") {
        Some(path) => {
            let path = PathBuf::from(path);
            let path = path
                .canonicalize()
                .expect("DOT_EMBEDDED_NODE_GZ must name an existing file");
            println!("cargo:rerun-if-changed={}", path.display());
            path
        }
        None => {
            let path = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("no-node.gz");
            std::fs::write(&path, []).expect("create empty Node placeholder");
            path
        }
    };
    println!("cargo:rustc-env=DOT_EMBEDDED_NODE_FILE={}", node.display());

    println!("cargo:rerun-if-env-changed=DOT_NODE_LICENSE_PATH");
    let license = env::var_os("DOT_NODE_LICENSE_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("NODE-LICENSE.txt"))
        .canonicalize()
        .expect("Node license must name an existing file");
    println!("cargo:rerun-if-changed={}", license.display());
    println!(
        "cargo:rustc-env=DOT_NODE_LICENSE_FILE={}",
        license.display()
    );
}
