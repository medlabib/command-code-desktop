//! Small filesystem helpers shared by the extension modules.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

/// User home directory, resolved from the environment so tests can isolate it.
///
/// Windows prefers `USERPROFILE` and falls back to `HOME`; other platforms use
/// `HOME`.
pub(crate) fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|p| !p.is_empty()) {
            return Some(PathBuf::from(profile));
        }
        std::env::var_os("HOME")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    }
}

/// Read at most `max_bytes` of a text file, decoding invalid UTF-8 lossily.
///
/// Returns `None` when the file cannot be opened or read. The bound keeps
/// untrusted extension files from consuming unbounded memory.
pub(crate) fn read_text_bounded(path: &Path, max_bytes: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut limited = file.take(max_bytes);
    let mut bytes = Vec::new();
    limited.read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Entries of a directory, ignoring unreadable entries, sorted for
/// deterministic discovery order.
pub(crate) fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut entries: Vec<PathBuf> = read_dir
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    entries.sort();
    entries
}

/// Render a path as an absolute path string without canonicalizing it (so the
/// separator style and any symlinked location chosen by the caller survive).
pub(crate) fn absolute_path(path: &Path) -> String {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => path.to_path_buf(),
        }
    };
    absolute.to_string_lossy().into_owned()
}
