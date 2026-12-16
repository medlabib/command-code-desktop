//! Shared helpers for the integration tests. Each test binary compiles this
//! module separately, so unused items are expected.
#![allow(dead_code)]

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Workspace root (two levels above the crate directory).
pub fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("crate directory is inside the workspace")
        .to_path_buf()
}

/// Fresh scratch directory under `<workspace>/target/test-tmp/`. The process id
/// and a per-process counter keep parallel test binaries apart.
pub fn scratch_dir(name: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let serial = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = workspace_root()
        .join("target")
        .join("test-tmp")
        .join(format!("cmdc-ext-{name}-{}-{serial}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create scratch directory");
    dir
}

/// Write a file, creating parent directories.
pub fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create parent directory");
    }
    std::fs::write(path, content).expect("write test file");
}

/// Point the user home directory at an isolated scratch directory so real
/// `~/.commandcode` content cannot leak into discovery tests.
pub struct HomeGuard {
    userprofile: Option<OsString>,
    home: Option<OsString>,
}

impl HomeGuard {
    pub fn new(home: &Path) -> HomeGuard {
        let old_userprofile = std::env::var_os("USERPROFILE");
        let old_home = std::env::var_os("HOME");
        std::env::set_var("USERPROFILE", home);
        std::env::set_var("HOME", home);
        HomeGuard {
            userprofile: old_userprofile,
            home: old_home,
        }
    }
}

impl Drop for HomeGuard {
    fn drop(&mut self) {
        match &self.userprofile {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }
        match &self.home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
    }
}
