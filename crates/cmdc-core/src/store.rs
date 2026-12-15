//! Small persistence helpers shared by the JSON stores: capped reads, atomic
//! writes (tmp + rename), workspace `.cmd-ui` directory and home discovery.

use crate::jsutil::rand_hex;
use std::fs;
use std::path::{Path, PathBuf};

pub fn cmd_ui_dir(root: &str) -> PathBuf {
    Path::new(root).join(".cmd-ui")
}

/// Read a UTF-8 text file only when it is a file no larger than `cap_bytes`.
pub fn read_capped(path: &Path, cap_bytes: u64) -> Option<String> {
    let md = fs::metadata(path).ok()?;
    if !md.is_file() || md.len() > cap_bytes {
        return None;
    }
    fs::read_to_string(path).ok()
}

/// Atomic whole-file write: write a sibling temp file, then rename over the
/// destination so a crash leaves the previous file intact.
pub fn atomic_write(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}-{}",
        name,
        std::process::id(),
        rand_hex(2)
    ));
    fs::write(&tmp, content)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn home_dir() -> PathBuf {
    if let Ok(p) = std::env::var("USERPROFILE") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Ok(p) = std::env::var("HOME") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    PathBuf::from(".")
}
