//! Command Code Desktop — native Rust GUI entry point.
//!
//! Usage:
//!   command-code-desktop [--workspace <path>] [--model <id>] [--mode plan|agent|yolo]
//!   command-code-desktop --theme <id> --view cockpit|explorer|agents|memory|artifacts|settings
//!   command-code-desktop --screenshot <png> [--demo] [--theme <id>] [--view <name>|review]
//!   command-code-desktop --selftest      (headless end-to-end self test, no network)
//!   command-code-desktop --version

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod selftest;
mod theme;

use app::LaunchOptions;
use std::path::PathBuf;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let mut args = std::env::args().skip(1);
    let mut workspace: Option<PathBuf> = None;
    let mut model: Option<String> = None;
    let mut mode: Option<String> = None;
    let mut theme: Option<String> = None;
    let mut view: Option<String> = None;
    let mut screenshot: Option<PathBuf> = None;
    let mut demo = false;
    let mut selftest_flag = false;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--version" | "-V" => {
                println!("command-code-desktop {}", VERSION);
                return;
            }
            "--selftest" => selftest_flag = true,
            "--live" => {
                let code = selftest::run_live_selftest();
                std::process::exit(code);
            }
            "--demo" => demo = true,
            "--workspace" | "-w" => {
                if let Some(p) = args.next() {
                    workspace = Some(PathBuf::from(p));
                }
            }
            "--model" | "-m" => model = args.next(),
            "--mode" => mode = args.next(),
            "--theme" => theme = args.next(),
            "--view" => view = args.next(),
            "--screenshot" => {
                if let Some(p) = args.next() {
                    screenshot = Some(PathBuf::from(p));
                }
            }
            "--help" | "-h" => {
                println!("Command Code Desktop {}", VERSION);
                println!("Usage: command-code-desktop [--workspace <path>] [--model <id>] [--mode plan|agent|yolo]");
                println!("       command-code-desktop --theme <id> --view cockpit|explorer|agents|memory|artifacts|settings");
                println!("       command-code-desktop --screenshot <png> [--demo] [--theme <id>] [--view <name>|review]");
                println!("       command-code-desktop --selftest");
                return;
            }
            other => {
                if !other.starts_with('-') && workspace.is_none() {
                    workspace = Some(PathBuf::from(other));
                }
            }
        }
    }
    if selftest_flag {
        let code = selftest::run_selftest();
        std::process::exit(code);
    }
    let root = if screenshot.is_some() && demo {
        app::seed_demo_workspace()
    } else {
        workspace
            .map(|p| p.display().to_string())
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .map(|p| p.display().to_string())
            })
            .unwrap_or_else(|| ".".to_string())
    };
    let opts = LaunchOptions {
        root,
        model,
        mode,
        theme,
        view,
        screenshot,
        demo,
    };
    if let Err(e) = app::run_gui(opts) {
        eprintln!("failed to start GUI: {}", e);
        std::process::exit(1);
    }
}
