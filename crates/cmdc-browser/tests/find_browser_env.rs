//! Tests for `CCD_BROWSER_PATH` in a dedicated test binary/process, so
//! mutating the environment here cannot race tests that read it elsewhere.

use cmdc_browser::find_browser;
use std::path::PathBuf;

#[test]
fn ccd_browser_path_overrides_auto_detection() {
    let original = std::env::var_os("CCD_BROWSER_PATH");
    let auto_detected = find_browser();

    // A missing override is ignored and auto-detection is used instead.
    std::env::set_var(
        "CCD_BROWSER_PATH",
        PathBuf::from("cmdc-browser-test-missing-executable"),
    );
    assert_eq!(
        find_browser(),
        auto_detected,
        "a missing CCD_BROWSER_PATH should fall back to auto-detection"
    );

    // An existing override wins, even if it is not a real browser.
    let override_path = std::env::current_exe().expect("current test executable");
    std::env::set_var("CCD_BROWSER_PATH", &override_path);
    assert_eq!(
        find_browser(),
        Some(override_path),
        "an existing CCD_BROWSER_PATH should take precedence"
    );

    match original {
        Some(value) => std::env::set_var("CCD_BROWSER_PATH", value),
        None => std::env::remove_var("CCD_BROWSER_PATH"),
    }
}
