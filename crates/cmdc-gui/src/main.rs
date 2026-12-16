//! Command Code Desktop — native Rust GUI entry point.
//!
//! Usage:
//!   command-code-desktop [--workspace <path>] [--model <id>] [--mode plan|agent|yolo]
//!   command-code-desktop --theme <id> --view cockpit|explorer|agents|memory|artifacts|settings
//!   command-code-desktop --screenshot <png> [--demo] [--theme <id>] [--view <name>|review]
//!   command-code-desktop --remote <port> [--headless]   (local Remote Control HTTP API)
//!   command-code-desktop --selftest      (headless end-to-end self test, no network)
//!   command-code-desktop --live          (real provider smoke test; uses stored credentials)
//!   command-code-desktop --version

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod remote;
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
    let mut remote_port: Option<u16> = None;
    let mut headless = false;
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
            "--headless" => headless = true,
            "--remote" => {
                if let Some(p) = args.next() {
                    remote_port = p.parse().ok();
                }
            }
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
                println!("       command-code-desktop --remote <port> [--headless]");
                println!("       command-code-desktop --selftest | --live");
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
            .clone()
            .map(|p| p.display().to_string())
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .map(|p| p.display().to_string())
            })
            .unwrap_or_else(|| ".".to_string())
    };
    if let Some(port) = remote_port {
        let m = model
            .clone()
            .unwrap_or_else(|| cmdc_agent::DEFAULT_MODEL.to_string());
        match remote::start(port, root.clone(), m) {
            Ok(h) => {
                println!(
                    "Remote Control: http://127.0.0.1:{}  token={}  (plan-only; see .cmd-ui/remote.json)",
                    h.port, h.token
                );
                // Keep the server thread and handle alive; headless parks forever.
                std::mem::forget(h);
                if headless {
                    loop {
                        std::thread::park();
                    }
                }
            }
            Err(e) => {
                eprintln!("remote control failed to start: {}", e);
                if headless {
                    std::process::exit(1);
                }
            }
        }
    }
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
