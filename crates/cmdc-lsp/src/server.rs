//! Default language-server discovery.
//!
//! `rust-analyzer` is looked up on `PATH` and then in the usual Cargo bin
//! directories, because the GUI is often launched without `~/.cargo/bin` on
//! `PATH`. TypeScript and Python servers are only reported when they are on
//! `PATH`; callers that need a project-local binary can pass their own command
//! to [`crate::LspClient::start`].

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Pick the default language server for `file`, returning the command and its
/// arguments, or `None` when no suitable server is known/installed.
///
/// * `.rs` → `rust-analyzer`. When it is found on `PATH` the command is the
///   bare name `rust-analyzer`; otherwise `$CARGO_HOME/bin`,
///   `$USERPROFILE/.cargo/bin` and `$HOME/.cargo/bin` are searched and the
///   absolute path of the first hit is returned, so the server can still be
///   started when the GUI's `PATH` does not include the Cargo bin directory.
/// * `.ts`, `.tsx`, `.js`, `.jsx` → `typescript-language-server --stdio` if it
///   is on `PATH`.
/// * `.py` → `pyright-langserver --stdio` if it is on `PATH`.
/// * anything else → `None`.
///
/// `root` is accepted for API symmetry/future project-local discovery; current
/// lookup is process-environment based only.
pub fn default_server(root: &Path, file: &str) -> Option<(String, Vec<String>)> {
    let _ = root;
    let path_var = std::env::var_os("PATH");
    default_server_with_path(file, path_var.as_deref())
}

fn default_server_with_path(file: &str, path_var: Option<&OsStr>) -> Option<(String, Vec<String>)> {
    let extension = Path::new(file)
        .extension()
        .and_then(OsStr::to_str)?
        .to_ascii_lowercase();
    match extension.as_str() {
        "rs" => {
            if find_on_path("rust-analyzer", path_var).is_some() {
                Some(("rust-analyzer".to_string(), Vec::new()))
            } else {
                find_rust_analyzer_in_cargo_bin_dirs()
                    .map(|path| (path.to_string_lossy().into_owned(), Vec::new()))
            }
        }
        "ts" | "tsx" | "js" | "jsx" => {
            find_on_path("typescript-language-server", path_var).map(|_| {
                (
                    "typescript-language-server".to_string(),
                    vec!["--stdio".to_string()],
                )
            })
        }
        "py" => find_on_path("pyright-langserver", path_var).map(|_| {
            (
                "pyright-langserver".to_string(),
                vec!["--stdio".to_string()],
            )
        }),
        _ => None,
    }
}

/// Fallback lookup for rust-analyzer when it is not on `PATH`.
fn find_rust_analyzer_in_cargo_bin_dirs() -> Option<PathBuf> {
    let mut directories: Vec<PathBuf> = Vec::new();
    if let Some(cargo_home) = std::env::var_os("CARGO_HOME") {
        directories.push(PathBuf::from(cargo_home).join("bin"));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        directories.push(PathBuf::from(profile).join(".cargo").join("bin"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        directories.push(PathBuf::from(home).join(".cargo").join("bin"));
    }
    directories
        .into_iter()
        .find_map(|directory| find_in_directory(&directory, "rust-analyzer"))
}

/// Look for `name` in every directory of `path_var`.
fn find_on_path(name: &str, path_var: Option<&OsStr>) -> Option<PathBuf> {
    let path_var = path_var?;
    std::env::split_paths(path_var).find_map(|directory| find_in_directory(&directory, name))
}

fn find_in_directory(directory: &Path, name: &str) -> Option<PathBuf> {
    if directory.as_os_str().is_empty() {
        return None;
    }
    let found = candidate_file_names(name)
        .into_iter()
        .map(|candidate| directory.join(candidate))
        .find(|candidate| is_executable_file(candidate))?;
    // Make the command absolute for spawnability, but do NOT resolve symlinks:
    // rustup's cargo-bin entries are symlinks to `rustup.exe` and only behave as
    // `rust-analyzer` when invoked under their own name. Strip the Windows `\\?\`
    // verbatim prefix so the path is readable and accepted by `Command`.
    let absolute = if found.is_absolute() {
        found
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(&found),
            Err(_) => found,
        }
    };
    Some(crate::uri::clean_path(absolute))
}

/// Executable names to try for `name`. On Windows this covers the `.exe`
/// binaries and the `.cmd`/`.bat` shims that npm installs for Node-based
/// language servers.
fn candidate_file_names(name: &str) -> Vec<String> {
    if cfg!(windows) && Path::new(name).extension().is_none() {
        vec![
            format!("{name}.exe"),
            format!("{name}.cmd"),
            format!("{name}.bat"),
            name.to_string(),
        ]
    } else {
        vec![name.to_string()]
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// Create a throw-away directory under `<workspace>/target/test-tmp/`.
    fn scratch_dir(tag: &str) -> PathBuf {
        let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
        let directory = workspace
            .join("target")
            .join("test-tmp")
            .join(format!("cmdc-lsp-unit-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).expect("create scratch dir");
        directory
    }

    fn fake_executable(directory: &Path, name: &str) {
        let path = directory.join(name);
        fs::write(&path, b"#!/bin/sh\nexit 0\n").expect("write fake executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("mark executable");
        }
    }

    fn fake_server_name(base: &str) -> String {
        if cfg!(windows) {
            format!("{base}.exe")
        } else {
            base.to_string()
        }
    }

    #[test]
    fn rust_files_prefer_a_rust_analyzer_on_path() {
        let dir = scratch_dir("path-rs");
        fake_executable(&dir, &fake_server_name("rust-analyzer"));
        let path_var = std::ffi::OsString::from(dir.as_os_str());
        let (command, args) = default_server_with_path("src/main.rs", Some(&path_var))
            .expect("rust-analyzer on fake PATH");
        assert_eq!(
            command, "rust-analyzer",
            "on PATH the bare command name is returned"
        );
        assert!(args.is_empty());
        // Extension matching is case-insensitive.
        assert!(default_server_with_path("SRC/MAIN.RS", Some(&path_var)).is_some());
    }

    #[test]
    fn typescript_and_python_servers_are_found_on_path() {
        let dir = scratch_dir("path-ts");
        fake_executable(
            &dir,
            &if cfg!(windows) {
                "typescript-language-server.cmd".to_string()
            } else {
                "typescript-language-server".to_string()
            },
        );
        let path_var = std::ffi::OsString::from(dir.as_os_str());
        for file in ["a.ts", "a.tsx", "a.js", "a.jsx"] {
            let (command, args) = default_server_with_path(file, Some(&path_var))
                .expect("typescript-language-server on fake PATH");
            assert_eq!(command, "typescript-language-server");
            assert_eq!(args, vec!["--stdio".to_string()]);
        }
        assert!(
            default_server_with_path("a.py", Some(&path_var)).is_none(),
            "pyright is not installed in the fake dir"
        );
    }

    #[test]
    fn python_server_is_found_on_path() {
        let dir = scratch_dir("path-py");
        fake_executable(
            &dir,
            &if cfg!(windows) {
                "pyright-langserver.cmd".to_string()
            } else {
                "pyright-langserver".to_string()
            },
        );
        let path_var = std::ffi::OsString::from(dir.as_os_str());
        let (command, args) = default_server_with_path("pkg/mod.py", Some(&path_var))
            .expect("pyright-langserver on fake PATH");
        assert_eq!(command, "pyright-langserver");
        assert_eq!(args, vec!["--stdio".to_string()]);
    }

    #[test]
    fn unknown_extensions_and_missing_paths_return_none() {
        let dir = scratch_dir("path-none");
        let path_var = std::ffi::OsString::from(dir.as_os_str());
        assert!(default_server_with_path("README.md", Some(&path_var)).is_none());
        assert!(default_server_with_path("Cargo.toml", Some(&path_var)).is_none());
        assert!(default_server_with_path("no_extension", Some(&path_var)).is_none());
        assert!(default_server_with_path("a.ts", Some(&path_var)).is_none());
        assert!(default_server_with_path("a.ts", None).is_none());
    }

    #[test]
    fn rust_falls_back_to_cargo_bin_when_not_on_path() {
        // An empty PATH forces the Cargo-bin fallback. The test only checks the
        // shape when rust-analyzer is actually installed there.
        let empty = std::ffi::OsString::new();
        if let Some((command, args)) = default_server_with_path("src/main.rs", Some(&empty)) {
            assert!(args.is_empty());
            assert_ne!(command, "rust-analyzer", "fallback must not rely on PATH");
            let file_name = Path::new(&command)
                .file_name()
                .and_then(OsStr::to_str)
                .unwrap_or("");
            assert!(
                file_name.starts_with("rust-analyzer"),
                "unexpected command {command}"
            );
            assert!(
                Path::new(&command).is_absolute(),
                "fallback command should be absolute: {command}"
            );
            assert!(
                Path::new(&command).exists(),
                "fallback returned a missing path: {command}"
            );
        }
    }

    #[test]
    fn rust_file_uses_the_installed_rust_analyzer_when_present() {
        // On a machine without rust-analyzer this is None; this machine has it,
        // so the test checks the shape whenever it is found.
        if let Some((command, args)) = default_server(Path::new("."), "src/main.rs") {
            assert!(args.is_empty());
            if command == "rust-analyzer" {
                // Bare name: rust-analyzer must indeed be resolvable on PATH.
                let path_var = std::env::var_os("PATH");
                assert!(
                    find_on_path("rust-analyzer", path_var.as_deref()).is_some(),
                    "bare command returned but rust-analyzer is not on PATH"
                );
            } else {
                // Fallback to the Cargo bin directories: must be a real absolute
                // path to a rust-analyzer binary.
                let file_name = Path::new(&command)
                    .file_name()
                    .and_then(OsStr::to_str)
                    .unwrap_or("");
                assert!(
                    file_name.starts_with("rust-analyzer"),
                    "unexpected command {command}"
                );
                assert!(
                    Path::new(&command).is_absolute(),
                    "fallback command should be absolute: {command}"
                );
                assert!(
                    Path::new(&command).exists(),
                    "default_server returned a missing path: {command}"
                );
            }
        }
    }
}
